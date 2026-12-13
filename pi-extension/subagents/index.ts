import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { READONLY_TOOL_ALLOWLIST, READONLY_ENV, createVerifyScratch, cleanupVerifyScratch } from "./workflow/readonly.ts";
import { randomUUID } from "node:crypto";
import { inspectNamedSubagent } from "./lifecycle.ts";
import { createWorkflowSubagentService, type SubagentPluginSurface } from "./wiring.ts";
import { registerWorkflowExtension } from "./workflow/index.ts";
import type { WorkflowRunView } from "./workflow/types.ts";
import {
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  updateRegisteredExecution,
  resolveNameInRegistry,
  seedSubagentSessionFile,
  summarizeSession,
  writeSubagentLoadout,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import { RpcWorker, visible, type Row, type Line, type Outcome } from './rpc.ts';
import { workflowExecution } from './workflow/execution.ts';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;
const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Which agent to spawn (e.g. 'worker', 'scout', 'researcher'). This loads the agent's " +
      "fixed profile — its model, tool loadout, and system prompt. Must be one of the available agents.",
  }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  name: Type.Optional(
    Type.String({
      description:
        "Optional cosmetic label for the worker. Defaults to the agent name. " +
        "Has no effect on which agent runs — use `agent` for that.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
});

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

function slugifyName(name: string | null | undefined, fallback = "subagent"): string {
  return (
    (name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || fallback
  );
}

interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  /**
   * External profiles are filtered from discovery; never fall back to Pi.
   */
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagents_list",
  "subagent_inspect",
  "subagent_interrupt",
] as const;

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ── Runtime tool-extension registration ─────────────────────────────────────
// `getToolExtensionPath` otherwise only knows a closed set of tool names. Other
// pi extensions that bundle a tool for subagents (e.g. a project-local
// extension exposing a bespoke tool) register its name → extension-file path
// here at load/session_start time so a child process can be launched with
// `--no-extensions` + an explicit `-e <path>` for it. Mirrors the legacy
// `subagents` extension's `registerToolExtension` hook.
const EXTRA_TOOL_EXTENSIONS: Map<string, string> =
  (globalThis as any)[Symbol.for('pi-interactive-subagents/tool-extensions')] ??= new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
  }
  if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
  }
  const existing = EXTRA_TOOL_EXTENSIONS.get(name);
  if (existing === extensionPath) return; // idempotent / reload-safe
  if (existing !== undefined) {
    throw new Error(
      `Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
    );
  }
  EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
// `workflow` is added at session start (see the extension factory) once the
// subagent service exists; until then only registration is available.
(globalThis as any).__pi_interactive_subagents ??= {
  registerToolExtension,
} as Record<string, unknown>;

/**
 * Map a custom (non-built-in) tool name to the pi-extension file that
 * registers it. Used to build the child's `--extension` whitelist after
 * `--no-extensions` disables global discovery. Returns undefined for built-in
 * tools and for unknown names (which simply won't be granted).
 */
function getToolExtensionPath(tool: string): string | undefined {
  if (BUILTIN_TOOLS.has(tool)) return undefined;
  // The four spawning tools are registered by THIS extension.
  if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
    return fileURLToPath(import.meta.url);
  }
  const extBase = join(getAgentConfigDir(), "extensions");
  const map: Record<string, string> = {
    web_search: join(extBase, "web-search", "index.ts"),
    web_fetch: join(extBase, "web-fetch", "index.ts"),
    video_extract: join(extBase, "video-extract", "index.ts"),
    youtube_search: join(extBase, "youtube-search", "index.ts"),
    google_image_search: join(extBase, "google-image-search", "index.ts"),
    safe_bash: join(SUBAGENTS_DIR, "tools", "safe-bash.ts"),
    verify_command: join(SUBAGENTS_DIR, "workflow", "readonly.ts"),
  };
  // Prefer the built-in path, but fall back to a runtime-registered extension
  // when that path no longer exists on disk (e.g. a built-in tool extension
  // was disabled/removed but a project-local extension re-registered it).
  const builtin = map[tool];
  if (builtin && existsSync(builtin)) return builtin;
  return EXTRA_TOOL_EXTENSIONS.get(tool);
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (!raw) return null;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const parsed = parseAgentDefinition(
        readFileSync(join(dir, file), "utf8"),
        file.replace(/\.md$/, ""),
      );
      if (!parsed) continue;
      agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()].filter(agent => !agent.cli);
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function loadAgentDefaults(name: string) {
  return discoverAgentDefinitions().find(agent => agent.name === name) ?? null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

export class SubagentLaunchCancelledError extends Error {
  constructor() {
    super("subagent launch cancelled");
    this.name = "SubagentLaunchCancelledError";
  }
}
export function throwIfLaunchCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SubagentLaunchCancelledError();
  if (shuttingDown) throw new SubagentLaunchCancelledError();
}
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage" | "error"
  >,
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.error === "interrupted") return `Sub-agent "${name}" interrupted (${formatElapsed(result.elapsed)}).\n\n${result.summary}\n\nResume deliberately after cleanup with subagent_message({ name: "${name}", message: "…", resume: true })`;

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/**
 * Result from running a single subagent.
 */
export interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

function publishSubagentResult(pi: ExtensionAPI, result: SubagentResult, agent?: string): void {
  if (!latestCtx || shuttingDown) return;
  pi.sendMessage({
    customType: "subagent_result",
    content: resolveResultPresentation(result, result.name),
    display: true,
    details: {
      name: result.name, task: result.task, exitCode: result.exitCode,
      elapsed: result.elapsed, sessionFile: result.sessionFile,
      ...(result.error ? { error: result.error, state: result.error === "interrupted" ? "interrupted" : "failed" } : {}),
      ...(agent ? { agent } : {}),
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(result.stats ? { stats: result.stats } : {}),
    },
  }, { triggerTurn: true, deliverAs: "steer" });
}
let latestCtx: ExtensionContext | null = null;
let latestPi: ExtensionAPI | null = null;

/**
 * The parent session's model and thinking level, as the fallback for a child
 * whose call and definition both leave them unset. Refreshed on every session
 * start and model select, so a mid-session model switch reaches new children.
 */
const sessionDefaults: { model?: string; thinking?: string } = {};

function resolveAgentModel(callModel?: string, definitionModel?: string, inheritParent = true): string | undefined {
  return callModel ?? definitionModel ?? (inheritParent ? sessionDefaults.model : undefined);
}

/** `provider/model:level` — the `:level` suffix pi accepts on a model id. */
const MODEL_EFFORT_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;

/** Record the session's resolved model/thinking for children that inherit. */
function captureSessionDefaults(pi: ExtensionAPI, model?: { provider?: string; id: string }): void {
  sessionDefaults.model = model?.id
    ? (model.provider ? `${model.provider}/${model.id}` : model.id)
    : undefined;
  try {
    sessionDefaults.thinking = pi.getThinkingLevel();
  } catch {
    // Same: leave it unset.
  }
}
let workflowViews: () => WorkflowRunView[] = () => [];
/**
 * Add an extra tool to a child's allowlist.
 *
 * Workflow children request `structured_output` (their schema-driven result
 * tool) through `extraExtensions`. Without this, a restricted child loads the
 * extension but `--tools` hides it and the agent can never answer with data.
 * A null allowlist means "no restriction", which already grants the tool.
 */
function withExtraTool(extraExtensions: string[] | undefined, allowlist: string | null): string | null {
  if (!allowlist || !extraExtensions?.length) return allowlist;
  const allow = new Set(allowlist.split(",").map((tool) => tool.trim()).filter(Boolean));
  allow.add("structured_output");
  return [...allow].join(",");
}

function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // Tool inheritance and delegation grants are independent. Omitted tools
  // keep normal Pi discovery even when the agent may spawn named children.
  if (requested.length === 0) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. Env vars (PI_SUBAGENT_AGENT /
 * PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR) and cwd are the caller's
 * responsibility since they differ slightly between launch and resume.
 */
function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): string | undefined {
  if (loadout.readOnly) {
    // Re-enforce on every launch, including Focus/Resume, rather than trusting
    // a mutable definition or a permissive historical tool list.
    const safe = new Set(READONLY_TOOL_ALLOWLIST.split(","));
    safe.add("structured_output");
    const stored = (loadout.toolAllowlist ?? READONLY_TOOL_ALLOWLIST).split(",");
    loadout = { ...loadout, toolAllowlist: stored.map(tool => tool.trim()).filter(tool => safe.has(tool)).join(","), spawnable: null };
    if (!loadout.toolAllowlist) loadout.toolAllowlist = READONLY_TOOL_ALLOWLIST;

  }
  if (loadout.model) {
    // A model that already carries a `:level` suffix keeps it: a caller that
    // passed `provider/model:high` meant that level, and appending the
    // definition's own level would produce `provider/model:high:medium`.
    const suffix = loadout.thinking && !MODEL_EFFORT_SUFFIX.test(loadout.model) ? `:${loadout.thinking}` : "";
    parts.push("--model", `${loadout.model}${suffix}`);
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = randomUUID();
    const spSafeName = slugifyName(opts.name);
    const spPath = join(opts.artifactDir, `context/${spSafeName}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, spPath);
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools. A null allowlist keeps normal
  // Pi discovery, including configured extensions and MCP servers.
  if (loadout.toolAllowlist) {
    parts.push("--no-extensions", "--no-mcp");
    const tools = new Set(loadout.toolAllowlist.split(",").map(tool => tool.trim()).filter(Boolean));
    tools.add("codemode");
    parts.push("--tools", [...tools].join(","));

    const extPaths = new Set<string>();
    for (const tool of loadout.toolAllowlist.split(",")) {
      const extPath = getToolExtensionPath(tool);
      if (extPath && existsSync(extPath)) extPaths.add(extPath);
    }
    for (const extPath of extPaths) {
      parts.push("-e", extPath);
    }
  } else {
    // Add control tools without replacing Pi's configured tools/extensions/MCP.
    const additions = ["codemode", ...SUBAGENT_CONTROL_TOOLS];
    if (loadout.spawnable?.length) {
      additions.push(...SPAWNING_TOOLS);
      parts.push("-e", fileURLToPath(import.meta.url));
    }
    parts.push("--tools", additions.map(tool => `+${tool}`).join(","));
  }
  parts.push("-e", "builtin:codemode");
  if (loadout.excludedTools?.length) parts.push("--exclude-tools", loadout.excludedTools.join(","));
  if (loadout.readOnly) return createVerifyScratch();
}

function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
  for (const reserved of reservedNames) taken.add(reserved);
  if (registryNames) for (const n of registryNames) taken.add(n);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function reserveRunningName(base: string, registryNames: Set<string>, exact = false): string {
  const name = uniqueRunningName(base, registryNames);
  if (exact && name !== base) throw new Error(`Subagent name is already in use: ${base}`);
  reservedNames.add(name);
  return name;
}

function resolveRunningByName(name: string):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedName = name.trim();
  if (!requestedName) {
    return { error: "Provide the exact display name of a running subagent." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    const names = Array.from(runningSubagents.values()).map((r) => r.name);
    const hint = names.length
      ? ` Currently running: ${[...new Set(names)].join(", ")}.`
      : " No subagents are currently running.";
    return { error: `No running subagent named "${requestedName}".${hint}` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}


export type SubagentMessageResult = { ok: true } | { error: string };
export interface RunningSubagent {
  id: string;
  name: string;
  sessionFile: string;
  sessionId: string;
  startTime: number;
  row: Row;
  rpc: RpcWorker;
  ready: Promise<void>;
  priorBytes: number;
  prior?: Promise<Line[]>;
  completion: Promise<SubagentResult>;
  abortController?: AbortController;
  verifyScratchDir?: string;
}
const runningSubagents = new Map<string, RunningSubagent>();
const reservedNames = new Set<string>();
const rows = new Map<string, Row>();
const listeners = new Set<() => void>();
let shuttingDown = false;
let pendingDelivery = 0;
function changed() {
  for (const fn of listeners) { try { fn(); } catch { /* isolate presentation failures */ } }
}

function artifact() {
  const manager = latestCtx?.sessionManager;
  if (!manager || shuttingDown) throw new Error('No active parent session');
  return getArtifactDir(manager.getSessionDir(), manager.getSessionId());
}

function loadHistory() {
  rows.clear();
  for (const [name, entry] of Object.entries(readNameRegistry(artifact()))) {
    const e = entry?.execution;
    if (!entry?.sessionFile || typeof e?.id !== 'string' || !e.id) continue;
    const finished = Number.isFinite(e.finishedAt);
    const readOnly = !finished || !e.rpc || e.backend !== 'pi' || Boolean(e.workflow);
    const state = !finished ? 'failed' : e.interrupt || e.stop || e.state === 'interrupted' ? 'interrupted'
      : e.state === 'failed' ? 'failed' : 'done';
    rows.set(name, { name, id: e.id, task: e.task ?? '', startedAt: e.startedAt, model: e.model, workflow: e.workflow,
      state, readOnly,
      detail: !finished ? 'No completion evidence (read-only)' : e.detail ?? (!e.rpc ? 'Legacy record (read-only)' : undefined) });
  }
}

function target(id: string) {
  const row = [...rows.values()].find(row => row.id === id);
  const saved = row && resolveNameInRegistry(artifact(), row.name);
  if (!row || !saved || saved.execution?.id !== id || !saved.sessionId || getSessionId(saved.sessionFile) !== saved.sessionId) {
    throw new Error('Stale or missing worker identity');
  }
  const live = runningSubagents.get(id);
  if (live && (live.sessionFile !== saved.sessionFile || live.sessionId !== saved.sessionId || live.row !== row)) throw new Error('Stale worker');
  return { row, saved, live };
}

async function history(id: string): Promise<Line[]> {
  const { saved, live, row } = target(id);
  const lines: Line[] = [];
  if (saved.execution?.backend !== 'pi') {
    if (/^[a-zA-Z0-9-]+$/.test(id)) {
      try {
        const old = JSON.parse(readFileSync(join(artifact(), 'cli-runs', id, 'result.json'), 'utf8'));
        if (typeof old.summary === 'string') lines.push({ kind: old.exitCode ? 'error' : 'assistant', text: old.summary });
      } catch { /* historical metadata only */ }
    }
    return lines;
  }
  if (live) {
    live.prior ??= readMessages(saved.sessionFile, live.priorBytes);
    const prior = await live.prior;
    return [...prior.map(line => ({ ...line })), ...live.rpc.history()];
  }
  const historyLines = await readMessages(saved.sessionFile);
  if (row.state === 'failed' && row.detail && historyLines.at(-1)?.text !== row.detail) historyLines.push({ kind: 'error', text: row.detail });
  return historyLines;
}

async function readMessages(file: string, end?: number): Promise<Line[]> {
  const lines: Line[] = [];
  if (end === 0) return lines;
  const reader = createInterface({ input: createReadStream(file, end ? { end: end - 1 } : {}), crlfDelay: Infinity });
  for await (const raw of reader) {
    try {
      const entry = JSON.parse(raw);
      if (entry.type === 'message') lines.push(...visible(entry.message));
      if (entry.type === 'custom_message') lines.push(...visible({ ...entry, role: 'custom' }));
    } catch { /* tolerate a partial tail */ }
  }
  return lines;
}

function childEnvironment(loadout: SubagentLoadout, id: string, name: string, file: string, extra?: Record<string,string>) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TMUX($|_)|PI_(SUBAGENT_|SESSION_|MEMORY_|WORKSPACE_|MODEL$|PROVIDER$|REASONING_LEVEL$))/.test(key)) delete env[key];
  }
  Object.assign(env, extra, { PI_SUBAGENT_ID: id, PI_SUBAGENT_SESSION: file, PI_SUBAGENT_NAME: name,
    PI_SUBAGENT_AGENT: loadout.agent, PI_SUBAGENT_RPC: '1', PI_CODING_AGENT_DIR: loadout.agentDir ?? getAgentConfigDir() });
  if (loadout.spawnable?.length && !loadout.readOnly) env.PI_SUBAGENT_ALLOWED = loadout.spawnable.join(',');
  return env;
}

function ask(row: Row, sessionId: string, agent: string, question: string) {
  if (shuttingDown || !latestPi) throw new Error('Parent unavailable');
  const name = row.name;
  latestPi.sendMessage({ customType: 'subagent_question', display: true,
    content: 'Sub-agent ' + JSON.stringify(name) + ' asks:\n\n' + question + '\n\nReply with subagent_message({name: ' + JSON.stringify(name) + ', message: "…"}). It stays open until you reply.',
    details: { name, agent, sessionId, question, id: row.id },
  }, { triggerTurn: true, deliverAs: 'steer' });
}

type LaunchOptions = NonNullable<Parameters<SubagentPluginSurface['launch']>[2]>;
type LaunchContext = Parameters<SubagentPluginSurface['launch']>[1];
function start(file: string, dir: string, name: string, task: string, prompt: string, loadout: SubagentLoadout, options: LaunchOptions): RunningSubagent {
  throwIfLaunchCancelled(options.signal);
  const sessionId = getSessionId(file);
  const priorBytes = statSync(file).size;
  if (!sessionId || !loadout.agent) throw new Error('Invalid worker session');
  const id = randomUUID();
  const row: Row = { name, task, id, startedAt: Date.now(), model: loadout.model ?? undefined, state: 'starting', workflow: options.workflow };
  const args = ['--session', file, '-e', join(SUBAGENTS_DIR, 'subagent-done.ts')];
  const env = childEnvironment(loadout, id, name, file, options.extraEnv);
  const verifyScratchDir = applySandboxToParts(args, loadout, { artifactDir: dir, name });
  if (verifyScratchDir) env[READONLY_ENV.scratch] = verifyScratchDir;
  for (const path of options.extraExtensions ?? []) args.push('-e', path);
  let rpc: RpcWorker;
  try {
    registerName(dir, name, { sessionFile: file, sessionId, execution: { id, backend: 'pi', rpc: true,
      task, startedAt: row.startedAt, model: row.model, workflow: row.workflow } });
    if (resolveNameInRegistry(dir, name)?.execution?.id !== id) throw new Error('Cannot persist worker identity');
    rpc = new RpcWorker(row, args, loadout.cwd!, env, { change: changed, ask: text => ask(row, sessionId, loadout.agent!, text) });
  } catch (error) {
    cleanupVerifyScratch(verifyScratchDir);
    throw error;
  }
  const abort = () => rpc.interrupt();
  options.signal?.addEventListener('abort', abort, { once: true });
  const ready = rpc.start(file, sessionId, prompt).finally(() => options.signal?.removeEventListener('abort', abort));
  void ready.catch(error => rpc.fail(error.message));
  const completion = rpc.completion.then((outcome: Outcome) => {
    const state = outcome.interrupted ? 'interrupted' : outcome.error ? 'failed' : 'done';
    row.state = state;
    row.readOnly = Boolean(row.workflow);
    row.detail = outcome.error;
    try {
      updateRegisteredExecution(dir, name, file, id, execution => {
        execution.finishedAt = Date.now();
        execution.state = state;
        execution.model = row.model;
        execution.detail = row.detail;
        if (execution.interrupt) execution.interrupt.settledAt = Date.now();
      });
    } catch { row.detail = 'Could not persist worker completion'; row.readOnly = true; }
    cleanupVerifyScratch(verifyScratchDir);
    runningSubagents.delete(id);
    let stats: SessionStats | undefined;
    try { stats = summarizeSession(file).stats; } catch { /* usage is optional */ }
    changed();
    return { name, task, sessionFile: file, sessionId, stats, elapsed: Math.floor((Date.now() - row.startedAt)/1000),
      exitCode: outcome.error ? 1 : 0, summary: outcome.summary, error: outcome.error,
      errorMessage: outcome.interrupted ? undefined : outcome.error };
  });
  const running = { id, name, row, rpc, ready, priorBytes, completion, sessionFile: file, sessionId, startTime: row.startedAt, verifyScratchDir };
  rows.set(name, row);
  runningSubagents.set(id, running);
  if (!options.workflow) {
    pendingDelivery++;
    void completion.then(result => {
      try { if (latestPi) publishSubagentResult(latestPi, result, loadout.agent!); }
      catch { row.detail = 'Result delivery failed; see history'; }
      finally { pendingDelivery--; changed(); }
    });
  }
  changed();
  return running;
}

async function launchSubagent(params: Static<typeof SubagentParams> & { name: string }, ctx: LaunchContext, options: LaunchOptions = {}) {
  throwIfLaunchCancelled(options.signal);
  const def = loadAgentDefaults(params.agent);
  if (!def || process.env.PI_SUBAGENT_AGENT === params.agent && process.env.PI_SUBAGENT_RPC) throw new Error('Agent not permitted: ' + params.agent);
  const policy = options.workflow ? workflowExecution(def, { readOnly: options.readOnly }) : undefined;
  if (options.readOnly && (!policy || options.extraExtensions?.some(path => resolve(path) !== join(SUBAGENTS_DIR, 'workflow', 'structured-output.ts')))) {
    throw new Error('Invalid read-only extensions');
  }
  const parent = ctx.sessionManager.getSessionFile();
  if (!parent) throw new Error('Start Pi with a persistent session to use workers');
  const dir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
  const { effectiveCwd, effectiveAgentDir } = resolveSubagentPaths(params, def);
  const cwd = effectiveCwd || ctx.cwd;
  const file = join(getDefaultSessionDirFor(cwd, effectiveAgentDir), new Date().toISOString().replace(/[:.]/g, '-') + '_' + randomUUID() + '.jsonl');
  const mode = policy?.sessionMode ?? def.sessionMode ?? 'standalone';
  seedSubagentSessionFile({ mode, parentSessionFile: parent, childSessionFile: file, childCwd: cwd });
  const identity = policy?.identity ?? def.body;
  const systemPromptMode = policy?.systemPromptMode ?? def.systemPromptMode;
  const spawnable = policy ? policy.spawnable : def.subagentAgents ?? null;
  const tools = policy ? policy.toolAllowlist : buildSubagentToolAllowlist(def.tools, { grantSpawning: Boolean(spawnable?.length) });
  const loadout: SubagentLoadout = {
    agent: params.agent, toolAllowlist: withExtraTool(options.extraExtensions, tools),
    excludedTools: ['workflow'], readOnly: policy?.readOnly,
    model: resolveAgentModel(params.model, def.model) ?? null,
    thinking: options.thinking ?? def.thinking ?? sessionDefaults.thinking ?? null,
    identity: systemPromptMode ? identity ?? null : null, systemPromptMode: systemPromptMode ?? null,
    spawnable, autoExit: true, cwd, agentDir: effectiveAgentDir,
  };
  writeSubagentLoadout(file, loadout);
  if (!readSubagentLoadout(file)) throw new Error('Cannot persist worker permissions');
  const prompt = [!systemPromptMode && identity, def.skills && 'Use these skills: ' + def.skills, params.task,
    policy ? 'Your final answer is the requested return value, not a report.' : 'Complete the task autonomously. Return the result in your final answer.'].filter(Boolean).join('\n\n');
  return start(file, dir, params.name, params.task, prompt, loadout, options);
}

async function steerSubagent(running: RunningSubagent, message: string, deliverAs?: 'steer' | 'followUp'): Promise<SubagentMessageResult> {
  try {
    await running.ready;
    if (target(running.id).live !== running) throw new Error('Stale launch');
    await running.rpc.send(message, deliverAs);
    return { ok: true };
  } catch (error: any) { return { error: error.message }; }
}

async function send(id: string, message: string, resume = false, deliverAs?: 'steer' | 'followUp', signal?: AbortSignal) {
  throwIfLaunchCancelled(signal);
  if (!message.trim()) throw new Error('Message required');
  const { row, saved, live } = target(id);
  if (live) {
    const result = await steerSubagent(live, message, deliverAs);
    if ('error' in result) throw new Error(result.error);
    return { status: 'steered', id, name: row.name };
  }
  const e = saved.execution!;
  if (row.readOnly || !e.rpc || e.backend !== 'pi' || !e.finishedAt || existsSync(saved.sessionFile + '.cli.json')) throw new Error('Historical or unconfirmed launch is read-only');
  if ((e.interrupt || e.state === 'interrupted') && !resume) throw new Error('Explicitly interrupted; deliberate resume requires resume: true');
  const loadout = readSubagentLoadout(saved.sessionFile);
  if (!loadout?.agent || !loadout.cwd || !loadout.agentDir || (loadout.toolAllowlist !== null && !loadout.toolAllowlist?.trim()) ||
      (SUBAGENT_ALLOWLIST && !SUBAGENT_ALLOWLIST.has(loadout.agent))) throw new Error('Missing or invalid worker permissions');
  const running = start(saved.sessionFile, artifact(), row.name, message, message, loadout, { signal });
  return { status: 'started', id: running.id, name: row.name, sessionFile: saved.sessionFile };
}

function interrupt(id: string) {
  const { live, row } = target(id);
  if (!live || row.state === 'finishing') throw new Error('Worker is no longer accepting input');
  updateRegisteredExecution(artifact(), live.name, live.sessionFile, id, execution => { execution.interrupt = { requestedAt: Date.now() }; });
  live.rpc.interrupt();
}

function feedForSession() {
  return {
    version: 1,
    snapshot: () => ({ rows: structuredClone([...rows.values()]), pending: pendingDelivery + reservedNames.size + workflowViews().length }),
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    history,
    async send(id: string, text: string, resume?: boolean) { await send(id, text, resume); },
    async interrupt(id: string) { interrupt(id); },
    async respond(id: string, requestId: string, value: string | boolean | null) {
      const { live } = target(id);
      if (!live) throw new Error('Worker closed');
      await live.rpc.respond(requestId, value);
    },
  };
}


export const __test__ = { reservedNames, runningSubagents, reserveRunningName, uniqueRunningName, loadAgentDefaults,
  resolveAgentModel, applySandboxToParts, cleanupVerifyScratch, getToolExtensionPath, buildSubagentToolAllowlist,
  discoverAgentDefinitions, resolveRunningByName, formatTokens, formatContextUsage, formatUsageSegments, contextWindowFor, resolveResultPresentation, childEnvironment };

export default function subagentsExtension(pi: ExtensionAPI) {
  const nested = process.env.PI_SUBAGENT_RPC === '1';
  if (nested && !SUBAGENT_ALLOWLIST) return;
  // An unrestricted worker may discover an adapter that also imports this
  // extension. jiti can instantiate it twice, but a launch owns one tool set.
  if (nested) {
    const key = Symbol.for('pi-interactive-subagents/registered-launch');
    const owner = globalThis as any;
    const launch = process.env.PI_SUBAGENT_ID;
    if (!launch || owner[key] === launch) return;
    owner[key] = launch;
    pi.on('session_shutdown', () => { if (owner[key] === launch) delete owner[key]; });
  }
  const feed = feedForSession();
  let off: (() => void) | undefined;
  pi.on('session_shutdown', () => { shuttingDown = true; });
  pi.on('model_select', event => captureSessionDefaults(pi, event.model));
  pi.on('session_start', (_event, ctx) => {
    latestPi = pi;
    latestCtx = ctx;
    shuttingDown = false;
    captureSessionDefaults(pi, ctx.model);
    if (ctx.sessionManager) loadHistory();
    if (!nested) {
      off?.();
      off = pi.events?.on('workspace:connect', (p: any) => p.accept(feed));
      pi.events?.emit('workspace:ready', feed);
    }
    changed();
  });
  if (nested) {
    // The extension hook precedes the outward RPC settlement event. A delegated
    // result re-enters this same session and produces a fresh settlement.
    pi.on('agent_settled', (_e, ctx) => {
      ctx.ui.setStatus('subagent:children', runningSubagents.size || pendingDelivery ? 'waiting' : undefined);
    });
    const forwarded = new Set<string>();
    feed.subscribe(() => {
      for (const row of rows.values()) {
        const q = row.question;
        if (!q || forwarded.has(q.id) || !latestCtx) continue;
        forwarded.add(q.id);
        const ui = latestCtx.ui;
        const title = row.name + ': ' + q.title;
        const answer = q.method === 'select' ? ui.select(title, q.options ?? []) : q.method === 'input' ? ui.input(title, q.message)
          : q.method === 'confirm' ? ui.confirm(title, q.message ?? '') : ui.editor(title, q.message);
        void answer.then(value => feed.respond(row.id, q.id, value ?? null)).catch(() => {});
      }
    });
  }
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Launch an independent Pi worker. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. Use subagent_inspect once only to reconcile uncertain delivery or a saved reference; normal results arrive automatically. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Launch an independent Pi worker. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. Use subagent_inspect once only to reconcile uncertain delivery or a saved reference; normal results arrive automatically. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = nested && process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }
        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
        const explicitName = params.name?.trim();
        const reservedName = reserveRunningName(explicitName || params.agent, registryNames, Boolean(explicitName));
        params.name = reservedName;

        let running;
        try {
          running = await launchSubagent({ ...params, name: reservedName }, ctx, { signal });
        } finally {
          if (reservedName) reservedNames.delete(reservedName);
        }

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const first = result.content[0];
        const text = first?.type === "text" ? first.text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  pi.registerTool({
    name: "subagent_inspect",
    label: "Inspect Subagent",
    description: "Read one snapshot by exact persistent name without launching, steering or resuming. " +
      "Use once to reconcile uncertain delivery or saved references. Normal progress/results arrive automatically; do not poll. " +
      "Historical activity is not proof of a live process; unknown and stale evidence are explicit.",
    parameters: Type.Object({ name: Type.String({ description: "Exact persistent subagent name in this parent session." }) }),
    async execute(_id, params, _signal, _update, ctx) {
      const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
      const name = params.name.trim();
      const snapshot = inspectNamedSubagent(artifactDir, name, [...runningSubagents.values()].find(r => r.name === name));
      return { content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }], details: snapshot };
    },
  });

  pi.registerTool({
    name: "subagent_interrupt",
    label: "Interrupt Subagent",
    description: "Interrupt an owned worker and preserve its session. Returns interrupt_requested; the final result arrives automatically. Deliberate resume requires resume:true.",
    parameters: Type.Object({
      name: Type.String({ description: "Exact persistent subagent name in this parent session." }),
      id: Type.Optional(Type.String({ description: "Expected launch id from inspect; reject if the name now refers to another launch." })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      throwIfLaunchCancelled(signal);
      const name = params.name.trim();
      const row = rows.get(name);
      if (!row || (params.id && params.id !== row.id)) throw new Error('Unknown or stale worker');
      interrupt(row.id);
      const result = { state: 'interrupt_requested', name, id: row.id };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "For Pi children, deliverAs is steer (default, during current work) or followUp (after current work). " +
        "Explicitly interrupted launches refuse ordinary messages; resume:true deliberately resumes after the old launch finishes. " +
        "`name` and `message` are both required. " +
        "Steering a running subagent returns immediately with a local acknowledgement and does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` and `message` are required. Steering returns immediately; resuming delivers its result later as a steer message. " +
        "Do not poll or fabricate results.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
        deliverAs: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
          description: "Pi only: steer supplements current work; followUp queues a new turn after it. Default: steer.",
        })),
        resume: Type.Optional(Type.Boolean({ description: "Explicitly resume an intentionally interrupted session after the old launch finishes. Omit for ordinary steering/finished-session resume." })),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;

        if (details?.status === "steered" || details?.status === "queued") {
          return new Text(
            theme.fg("success", "✓") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — message queued"),
            0,
            0,
          );
        }

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback / error
        const first = result.content[0];
        const text = first?.type === "text" ? first.text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        throwIfLaunchCancelled(signal);
        const row = rows.get(requestedName);
        if (!row) throw new Error('No subagent named ' + requestedName + ' in this session');
        const details = await send(row.id, params.message, params.resume, params.deliverAs, signal);
        return { content: [{ type: 'text', text: details.status === 'started' ? 'Resumed ' + row.name + '; result arrives automatically.' : 'Message queued for ' + row.name }], details };
      },
  });

  if (!nested) pi.registerCommand('subagent', {
    description: 'Open Agents, or launch /subagent worker <task>',
    handler: async (args, ctx) => {
      if (!args.trim()) return pi.events.emit('workspace:agents', {});
      const [agent, task] = args.trim().split(/\s(.*)/s);
      if (!task?.trim()) return ctx.ui.notify('Usage: /subagent worker <task>', 'error');
      const name = reserveRunningName(agent, new Set(Object.keys(readNameRegistry(artifact()))));
      try {
        await launchSubagent({ name, agent, task: task.trim() }, ctx);
        pi.events.emit('workspace:agents', { name });
      } catch (error: any) { ctx.ui.notify(error.message, 'error'); }
      finally { reservedNames.delete(name); changed(); }
    },
  });

  if (!nested) try {
    const surface: SubagentPluginSurface = {
      launch: launchSubagent,
      watch: async (running, signal) => {
        signal.addEventListener('abort', () => running.rpc.interrupt(), { once: true });
        return running.completion;
      },
      stop: async running => { running.rpc.interrupt(); await running.completion; },
      steer: steerSubagent,
      resolveRunning: resolveRunningByName,
      runningSubagents,
      reservedNames,
      readNameRegistry,
      getArtifactDir,
      discoverAgents: () => discoverAgentDefinitions().map((agent) => agent.name),
      isAgentAllowed: name => Boolean(loadAgentDefaults(name)),
      sessionDefaults: () => ({ ...sessionDefaults }),
      sessionSnapshot: () => ({
        sessionFile: latestCtx?.sessionManager.getSessionFile() ?? "",
        sessionId: latestCtx?.sessionManager.getSessionId() ?? "",
        sessionDir: latestCtx?.sessionManager.getSessionDir() ?? "",
      }),
      agentDir: getAgentConfigDir,
      cwd: () => latestCtx?.cwd ?? process.cwd(),
      focus: async name => { pi.events.emit('workspace:agents', { name }); return { ok: true }; },
    };
    const workflowService = createWorkflowSubagentService(surface);
    (globalThis as any).__pi_interactive_subagents.workflow = workflowService;
    registerWorkflowExtension(pi, {
      service: workflowService,
      widget: {
        bind: views => { workflowViews = views; },
        refresh: changed,
        launching: delta => { pendingDelivery += delta; changed(); },
      },
    });
  } catch (error: any) {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(
        `Workflow runtime unavailable: ${error?.message ?? String(error)}`,
        "warning",
      );
    });
  }


  pi.on('session_shutdown', async () => {
    off?.();
    listeners.clear();
    await Promise.all([...runningSubagents.values()].map(r => { r.rpc.interrupt(); return r.completion; }));
    latestCtx = null;
    latestPi = null;
    rows.clear();
    workflowViews = () => [];
  });
  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const failed = exitCode !== 0 || !!errorMessage;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason = details.error === "interrupted" ? "interrupted"
            : errorMessage ? "failed (provider/agent error)" : `failed (exit ${exitCode})`;
          header = `${titleSegment}${theme.fg("error", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else {
          const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.model);
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${details.sessionFile}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— asks a question")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.question ?? "");
          contentLines.push("");
          contentLines.push(
            theme.fg("dim", `Reply: subagent_message({ name: "${name}", message: "…" })`),
          );
        } else {
          const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

}

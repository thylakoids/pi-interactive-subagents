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
  appendFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { READONLY_TOOL_ALLOWLIST, READONLY_ENV, createVerifyScratch, cleanupVerifyScratch } from "./workflow/readonly.ts";
import {
  isMuxAvailable,
  muxSetupHint,
  createSurface,
  sendLongCommand,
  pollForExit,
  closeSurface,
  closeSurfaceTreeAsync,
  shellEscape,
  currentTree,
  startSurfaceProcess,
  pasteMessage,
  type MessageDelivery,
  focusSurface,
  surfaceExists,
  captureSurfaceOwnership,
  knownSurfaceOwnership,
  inspectSurfacePresence,
  inspectOwnedSurface,
  sendEscape,
  type SurfaceOwnership,
} from "./tmux.ts";
import { waitForSurfaceOwner, disposeSurfaceOwner, surfaceOwnerDirectory } from "./surface-owner.ts";

import { randomUUID } from "node:crypto";
import { createPiInbox, isPiLaunchInterrupted, piInbox, queuePiMessage, interruptPiInbox, type PiDelivery } from "./control.ts";
import { inspectNamedSubagent } from "./lifecycle.ts";
import { openSubagentPicker } from "./subagent-picker.ts";
import { withCliRunLockAsync, readCliExitResult, writeCliInputs } from "./cli-hook.mjs";
import { createWorkflowSubagentService, type SubagentPluginSurface } from "./wiring.ts";
import { registerWorkflowExtension } from "./workflow/index.ts";
import { workflowExecution, CLI_WORKFLOW_EXECUTION_CONTRACT } from "./workflow/execution.ts";
import { workflowSummary } from "./workflow/ui.ts";
import type { WorkflowRunView } from "./workflow/types.ts";
import { assertExternalOptions, isExternalCliKind, prepareExternalLaunch, prepareExternalPrompt, readExternalSession, writeExternalSession, type ExternalCliSession, type ExternalCliKind } from "./external-cli.ts";

import {
  countSessionEntryLines,
  getLeafId,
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
import {
  type StatusSnapshot,
  type SubagentStatusState,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Official Pi awaits session_shutdown before reloading extensions.
let moduleAbort = new AbortController();

function getModuleAbortSignal(): AbortSignal {
  return moduleAbort.signal;
}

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
        "Optional cosmetic label for the subagent's pane and widget row. Defaults to the agent name. " +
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

/**
 * Slugify a display name for use in artifact and script filenames.
 * Earlier code duplicated this chain in ~8 places.
 */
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
   * External CLI to run this agent with instead of pi. Unknown strings are
   * rejected at launch (see resolveCliKind), never silently ignored.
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
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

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
(globalThis as any).__pi_interactive_subagents = {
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
  const all = [...agents.values()];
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

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Resolve an agent's `cli` frontmatter to a known CLI kind.
 *
 * Returns null for pi agents. Throws for unknown values so a typo
 * (`cli: codexx`) fails loudly instead of silently running a pi child.
 */
function resolveCliKind(agentDefs: AgentDefaults | null, agentName?: string): ExternalCliKind | null {
  const raw = agentDefs?.cli;
  if (!raw) return null;
  if (isExternalCliKind(raw)) return raw;
  throw new Error(
    `Agent "${agentName ?? "unknown"}" sets unknown cli: "${raw}" — ` +
    `supported values are "claude" and "codex".`,
  );
}

/**
 * Whether a named definition runs as a pi child or as an external coding CLI.
 * A CLI agent brings its own toolset and has no pi tool layer, so it cannot
 * satisfy a schema — callers that need to know ask before spawning.
 */
function agentKindOf(name: string): "pi" | "cli" | undefined {
  const defs = loadAgentDefaults(name);
  if (!defs) return undefined;
  return defs.cli ? "cli" : "pi";
}

/**
 * `fork` means "seed the child with the caller's pi conversation". A CLI agent
 * (claude/codex) cannot read a pi session, so the mode would silently degrade
 * into a context-free run. Fail fast instead of pretending it worked.
 */
function assertCliSessionModeSupported(
  cliKind: ExternalCliKind | null,
  sessionMode: SubagentSessionMode,
  agentName?: string,
): void {
  if (sessionMode === "fork" && cliKind) {
    throw new Error(
      `Agent "${agentName ?? "unknown"}" sets cli: ${cliKind} and cannot use ` +
      `session-mode: fork — the external CLI does not read pi session context. ` +
      `Use session-mode: standalone (or lineage-only) instead.`,
    );
  }
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (worker) and stall pings are noise.
 */
function resolveEffectiveInteractive(
  _params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
  override?: boolean,
): boolean {
  if (override != null) return override;
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  const configDir = getAgentConfigDir();
  const paths = [
    join(process.cwd(), ".pi", "agents", `${agentName}.md`),
    join(configDir, "agents", `${agentName}.md`),
    join(getBundledAgentsDir(), `${agentName}.md`),
  ];

  for (const p of paths) {
    if (!existsSync(p)) continue;
    const parsed = parseAgentDefinition(readFileSync(p, "utf8"), agentName);
    if (parsed) return parsed;
  }

  return null;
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

/** ANSI colors for widget status icons (raw, since the widget bypasses theme). */
const ICON_GREEN = "\x1b[38;2;126;186;103m";
const ICON_YELLOW = "\x1b[38;2;214;181;94m";
const ICON_RED = "\x1b[38;2;224;108;117m";
const ICON_DIM = "\x1b[38;2;128;128;128m";

/** Map a live status kind to a colored single-char icon for the widget. */
function widgetIcon(kind: StatusSnapshot["kind"]): string {
  switch (kind) {
    case "active":
    case "running":
      return `${ICON_YELLOW}⟳${RST}`;
    case "stalled":
      return `${ICON_RED}⟳${RST}`;
    case "waiting":
    case "starting":
    default:
      return `${ICON_DIM}○${RST}`;
  }
}

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready
 * (for example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

/** A launch the caller cancelled before its child started. */
export class SubagentLaunchCancelledError extends Error {
  constructor() {
    super("subagent launch cancelled");
    this.name = "SubagentLaunchCancelledError";
  }
}

/**
 * Refuse a launch whose caller already cancelled it.
 *
 * Called before a pane exists, after the shell-ready wait and before the child's
 * command is sent: a cancelled launch must never open a surface, and one that
 * opened it before the cancel landed must close it instead of starting a child
 * nobody will ever wait for.
 */
export function throwIfLaunchCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SubagentLaunchCancelledError();
  if (parentLaunchInterrupted()) throw new Error("This subagent was explicitly interrupted.");
}

function parentLaunchInterrupted(): boolean {
  return Boolean(process.env.PI_SUBAGENT_SESSION && process.env.PI_SUBAGENT_ID
    && isPiLaunchInterrupted(process.env.PI_SUBAGENT_SESSION, process.env.PI_SUBAGENT_ID));
}

/**
 * Wait for a freshly created pane's shell, unless the caller cancels first.
 *
 * Resolves after `ms`; rejects with {@link SubagentLaunchCancelledError} as soon
 * as the signal aborts, so a cancelled launch neither waits out the delay nor
 * sends its command.
 */
export function waitForShellReady(ms: number, signal?: AbortSignal): Promise<void> {
  // Reject rather than throw: this function hands back a promise, and callers
  // (including tests) expect the cancellation to arrive through it.
  if (signal?.aborted) return Promise.reject(new SubagentLaunchCancelledError());
  // Not unref'd: whoever awaits this promise must keep the process alive until
  // it settles, exactly like any other awaited delay.
  if (!signal) return new Promise((resolve) => { setTimeout(resolve, ms); });
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new SubagentLaunchCancelledError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux. ${muxSetupHint()}`,
      },
    ],
    details: { error: "tmux not available" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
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

  if (result.error === "interrupted") return `Sub-agent "${name}" interrupted (${formatElapsed(result.elapsed)}).\n\n${result.summary}\n\nResume deliberately after pane cleanup with subagent_message({ name: "${name}", message: "…", resume: true })`;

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
  if (!latestCtx || parentLaunchInterrupted()) return;
  updateWidget();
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

function publishSubagentError(pi: ExtensionAPI, name: string, error: any, task?: string): void {
  if (!latestCtx || parentLaunchInterrupted()) return;
  updateWidget();
  pi.sendMessage({
    customType: "subagent_result", display: true,
    content: task === undefined ? `Resume error: ${error?.message ?? String(error)}`
      : `Sub-agent "${name}" error: ${error?.message ?? String(error)}`,
    details: { name, ...(task === undefined ? {} : { task }), error: error?.message },
  }, { triggerTurn: true, deliverAs: "steer" });
}

function appendUserMessage(sessionFile: string, text: string): void {
  appendFileSync(sessionFile, JSON.stringify({
    type: "message", id: randomUUID(), parentId: getLeafId(sessionFile),
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text }] },
  }) + "\n");
}

/**
 * State for a launched (but not yet completed) subagent.
 */
export interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  verifyScratchDir?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  /** External CLI backing this run; absent for pi children. */
  cli?: ExternalCliKind;
  /** Structured result written by the native completion hook or launch shell. */
  sentinelFile?: string;
  /** Resume summaries exclude old messages; usage still covers the whole session. */
  summaryAfterLine?: number;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  artifactDir?: string;
  surfaceOwnership?: SurfaceOwnership;
  interruptRequested?: boolean;
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();

function trackRunningSubagent(running: RunningSubagent, artifactDir: string): void {
  running.artifactDir = artifactDir;
  // Capture the pane incarnation so interrupt cannot target a reused pane.
  running.surfaceOwnership ??= knownSurfaceOwnership(running.surface);
  if (!running.surfaceOwnership) {
    try { running.surfaceOwnership = captureSurfaceOwnership(running.surface); }
    catch { /* No verified identity: cleanup can only observe disappearance. */ }
  }
  registerName(artifactDir, running.name, {
    sessionFile: running.sessionFile, sessionId: getSessionId(running.sessionFile),
    execution: { id: running.id, backend: running.cli ?? "pi", startedAt: running.startTime,
      surface: running.surface, ...(running.surfaceOwnership ? { surfaceOwnership: running.surfaceOwnership } : {}),
      ...(running.activityFile ? { activityFile: running.activityFile } : {}) },
  });
  runningSubagents.set(running.id, running);
}

function launchInterrupted(running: RunningSubagent): boolean {
  return Boolean(running.interruptRequested || isPiLaunchInterrupted(running.sessionFile, running.id));
}

function captureRegisteredSessionId(running: RunningSubagent): void {
  if (!running.artifactDir) return;
  const entry = resolveNameInRegistry(running.artifactDir, running.name);
  if (entry?.execution?.id !== running.id || entry.sessionFile !== running.sessionFile || entry.sessionId) return;
  const sessionId = getSessionId(running.sessionFile);
  if (sessionId) registerName(running.artifactDir, running.name, { ...entry, sessionId });
}

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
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

/** One clock for status transitions and widget refreshes. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;
let workflowViews: () => WorkflowRunView[] = () => [];
let workflowShortcut = "Ctrl+Alt+W";


function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

function renderSubagentWidgetLines(
  agents: RunningSubagent[], width: number,
  views: WorkflowRunView[] = workflowViews(), shortcut = workflowShortcut,
): string[] {
  const count = agents.length;
  const title = "Subagents";
  const info = `${count} running`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of agents) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const agentTag = agent.agent && agent.agent !== "workflow-subagent" ? ` (${agent.agent})` : "";
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const icon = widgetIcon(snapshot.kind);
    const left = ` ${icon} ${elapsed}  ${agent.name}${agentTag} `;
    const right = statusConfig.enabled
      ? formatWidgetRightLabel(snapshot)
      : agent.cli
        ? " running… "
        : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  const workflows = views.filter(view => view.status === "running");
  for (const view of workflows) {
    for (const line of workflowSummary(view, Math.max(1, width - 4))) {
      lines.push(borderLine(` ${line.replace(/^([▰▱]+)/, `${ICON_DIM}$1${RST}`)}`, "", width));
    }
  }
  if (workflows.length) lines.push(borderLine(` ${shortcut} details`, "", width));
  lines.push(borderBottom(width));
  return lines;
}

function updateWidget() {
  const views = latestCtx?.hasUI ? workflowViews() : [];
  if (!latestCtx?.hasUI || (runningSubagents.size === 0 && !views.some(view => view.status === "running"))) {
    if (latestCtx?.hasUI) latestCtx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval && runningSubagents.size === 0) {
      clearInterval(widgetInterval);
      widgetInterval = null;
    }
    return false;
  }

  latestCtx.ui.setWidget("subagent-status", () => {
    let cachedWidth = -1, cachedSecond = -1;
    let lines: string[] = [];
    return {
      invalidate() { cachedWidth = -1; },
      render(width: number) {
        const second = Math.floor(Date.now() / 1000);
        if (width !== cachedWidth || second !== cachedSecond) {
          lines = renderSubagentWidgetLines([...runningSubagents.values()], width, views);
          cachedWidth = width; cachedSecond = second;
        }
        return lines;
      },
    };
  }, { placement: "aboveEditor" });
  return true;
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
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
    parts.push("--model", shellEscape(`${loadout.model}${suffix}`));
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = slugifyName(opts.name);
    const spPath = join(opts.artifactDir, `context/${spSafeName}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, shellEscape(spPath));
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools. A null allowlist keeps normal
  // Pi discovery, including configured extensions and MCP servers.
  if (loadout.toolAllowlist) {
    parts.push("--no-extensions");
    const tools = new Set(loadout.toolAllowlist.split(",").map(tool => tool.trim()).filter(Boolean));
    tools.add("codemode");
    parts.push("--tools", shellEscape([...tools].join(",")));

    const extPaths = new Set<string>();
    for (const tool of loadout.toolAllowlist.split(",")) {
      const extPath = getToolExtensionPath(tool);
      if (extPath && existsSync(extPath)) extPaths.add(extPath);
    }
    for (const extPath of extPaths) {
      parts.push("-e", shellEscape(extPath));
    }
  } else {
    // Add control tools without replacing Pi's configured tools/extensions/MCP.
    const additions = ["codemode", ...SUBAGENT_CONTROL_TOOLS];
    if (loadout.spawnable?.length) {
      additions.push(...SPAWNING_TOOLS);
      parts.push("-e", shellEscape(fileURLToPath(import.meta.url)));
    }
    parts.push("--tools", additions.map(tool => `+${tool}`).join(","));
  }
  parts.push("-e", "builtin:codemode");
  if (loadout.excludedTools?.length) parts.push("--exclude-tools", shellEscape(loadout.excludedTools.join(",")));
  if (loadout.readOnly) {
    const scratch = createVerifyScratch(surfaceOwnerDirectory());
    parts.unshift("env", `${READONLY_ENV.scratch}=${shellEscape(scratch)}`);
    return scratch;
  }
}

function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  // Standalone Pi writes its header at startup. Capture it during ordinary
  // lifecycle supervision, so a later read-only inspect need not repair state.
  captureRegisteredSessionId(running);
  // CLI-backed runs (claude/codex) have no pi activity snapshot to read.
  if (running.cli) return;
  if (launchInterrupted(running)) {
    running.statusState = forceStatusAfterInterrupt(running.statusState, observedAt);
    return;
  }

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok === true
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok === true) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

/**
 * Names claimed by spawns that are mid-launch but not yet registered in
 * `runningSubagents`. Parallel `subagent` tool calls run their synchronous
 * prefix (name defaulting) before any of them finishes `launchSubagent` and
 * registers, so without this they'd all see an empty map and pick the same
 * name. Reserved synchronously when a default name is chosen and released once
 * the subagent registers (or its launch fails).
 */
const reservedNames = new Set<string>();

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session. Considers (a) currently-running subagents, (b) names
 * reserved by parallel in-flight spawns, and (c) every name already recorded in
 * the spawner's persistent registry — so a defaulted name never collides with a
 * finished subagent either. This lets `subagent_message({ name })` address any
 * subagent of this session unambiguously, running or finished.
 *
 * `registryNames` is the set of names already taken in the registry (empty when
 * there is no session file / artifact dir yet).
 */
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

/** Native failures expose transport evidence; Pi keeps its existing inbox result. */
export type SubagentMessageResult = { ok: true } | {
  error: string;
  delivery?: MessageDelivery;
  /** False for ambiguous submissions or input tracking that could not be restored. */
  retrySafe?: boolean;
};

/** Pi uses its control inbox; native CLIs retain their explicit paste protocol. */
async function steerSubagent(
  running: RunningSubagent,
  message: string,
  signal?: AbortSignal,
  deliverAs: PiDelivery = "steer",
): Promise<SubagentMessageResult> {
  if (launchInterrupted(running)) return { error: "This launch was explicitly interrupted. Use subagent_message with resume: true only after pane cleanup." };
  if (running.cli) {
    let delivery: MessageDelivery = "not_sent";
    let registered = false;
    const fail = (reason: string): SubagentMessageResult => {
      const retrySafe = delivery === "not_sent" && !registered;
      const advice = delivery === "sent"
        ? "Submitted to the terminal, but recording or lock cleanup failed. Do not automatically resend; CLI processing is not confirmed."
        : delivery === "unknown"
        ? "The message may have reached the terminal. Do not automatically resend; inspect the subagent first."
        : registered
        ? "Not sent, but pending-input tracking could not be restored. Do not automatically retry; inspect the subagent first."
        : "Not sent; this attempt cannot cause duplicate delivery if retried.";
      return { error: `Failed to message "${running.name}": ${reason} ${advice}`, delivery, retrySafe };
    };
    if (deliverAs === "followUp") return fail("Native CLI backends do not support followUp delivery; send a steer or resume after completion.");
    try {
      return await withCliRunLockAsync(running.sentinelFile!, () => {
        if (existsSync(running.sentinelFile!)) {
          return fail(`Subagent "${running.name}" has just completed; retry subagent_message to resume it.`);
        }
        const inputs = JSON.parse(readFileSync(`${running.sentinelFile}.inputs.json`, "utf8"));
        if (!Array.isArray(inputs) || !inputs.every(input => typeof input === "string")) {
          throw new Error("Invalid native CLI pending-input ledger; expected an array of strings.");
        }
        const prompt = prepareExternalPrompt(running.cli!, message);
        // Persist first, under the hook's lock: a submitted prompt must never be
        // invisible to completion. Atomic replacement preserves the old ledger on EIO.
        writeCliInputs(running.sentinelFile!, [...inputs, prompt]);
        registered = true;
        try {
          pasteMessage(running.surface, prompt, state => { delivery = state; });
        } catch (error) {
          // Only retract a reservation when pane input was never attempted.
          // Ambiguous input stays pending until a native hook confirms it or the CLI exits.
          if (delivery === "not_sent") {
            writeCliInputs(running.sentinelFile!, inputs);
            registered = false;
          }
          throw error;
        }
        appendUserMessage(running.sessionFile, message);
        return { ok: true as const };
      }, signal);
    } catch (error: any) {
      return fail(error?.message ?? String(error));
    }
  }

  try {
    queuePiMessage(running.sessionFile, running.id, { message, deliverAs }, signal);
    return { ok: true };
  } catch (error: any) {
    return { error: `Failed to deliver message to subagent "${running.name}": its Pi inbox is closed or unavailable. Retry after completion to resume it. ${error?.message ?? String(error)}` };
  }
}

async function handleSubagentSteer(
  params: { name?: string; message?: string; signal?: AbortSignal; deliverAs?: PiDelivery },
) {
  const message = params.message;
  if (!message?.trim()) {
    const err = "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }
  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return { content: [{ type: "text" as const, text: resolved.error }], details: { error: resolved.error } };
  }
  const running = resolved.running;
  if (launchInterrupted(running)) {
    const error = "This launch was explicitly interrupted; messages cannot restart it. Inspect termination before deliberately resuming.";
    return { content: [{ type: "text" as const, text: error }], details: { error } };
  }
  if (existsSync(`${running.sessionFile}.workflow-aborted`)) {
    const error = "This workflow step was aborted. Resume the workflow or explicitly Focus the session before continuing it.";
    return { content: [{ type: "text" as const, text: error }], details: { error } };
  }
  observeRunningSubagent(running, Date.now());
  const steer = await steerSubagent(running, message, params.signal, params.deliverAs);
  if ("error" in steer) {
    return { content: [{ type: "text" as const, text: steer.error }],
      details: { ...steer, id: running.id, name: running.name } };
  }
  running.statusState = forceStatusAfterInterrupt(running.statusState, Date.now());
  updateWidget();
  return {
    content: [{ type: "text" as const,
      text: `Message queued for running subagent "${running.name}" (${params.deliverAs ?? "steer"}). The result still arrives automatically.` }],
    details: { id: running.id, name: running.name, status: params.deliverAs === "followUp" ? "queued" : "steered" },
  };
}

function refreshStatus(pi: ExtensionAPI) {
  if (!statusConfig.enabled) return;
  const transitionLines: string[] = [];
  const now = Date.now();
  for (const running of runningSubagents.values()) {
    const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
    running.statusState = nextState;
    // Interactive children update the widget without waking the parent.
    if (transition && !running.interactive) {
      transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
    }
  }
  if (!transitionLines.length) return;
  const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
  pi.sendMessage({ customType: "subagent_status",
    content: formatStatusAggregate(transitionLines, statusConfig.lineLimit), display: true,
    details: { lines: capped.visibleLines, overflow: capped.overflow },
  }, { triggerTurn: true, deliverAs: "steer" });
}

function startStatusRefresh(_pi: ExtensionAPI) {
  if (statusConfig.enabled && runningSubagents.size) startRefreshClock();
}

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
function resolveResumeLaunchBehavior(): { autoExit: boolean; interactive: boolean } {
  return { autoExit: true, interactive: false };
}

export const __test__ = {
  borderLine,
  getShellReadyDelayMs,
  renderSubagentWidgetLines,
  loadAgentDefaults,
  resolveAgentModel,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  applySandboxToParts,
  cleanupVerifyScratch,
  buildPiPromptArgs,
  formatWidgetRightLabel,
  observeRunningSubagent,
  updateWidget,
  startWidgetRefresh,
  deliverPendingQuestion,
  getToolExtensionPath,
  resolveRunningByName,
  uniqueRunningName,
  reserveRunningName,
  reservedNames,
  watchSubagent,
  steerSubagent,
  handleSubagentSteer,
  interruptNamedSubagent,
  trackRunningSubagent,
  cleanupRunningSubagent,
  resolveResultPresentation,
  resolveResumeLaunchBehavior,
  assertCliSessionModeSupported,
  runningSubagents,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  contextWindowFor,
  formatUsageSegments,
  widgetIcon,
  // external CLI profiles
  resolveCliKind,
  slugifyName,
};

function startRefreshClock() {
  widgetInterval ??= setInterval(() => {
    if (latestPi) refreshStatus(latestPi);
    updateWidget();
  }, 1000);
}

function startWidgetRefresh() {
  if (!widgetInterval && updateWidget()) startRefreshClock();
}

/**
 * Finish a subagent launch: capture pi's exit status, clear the pane's tree
 * mark (a new pi started in this pane must not inherit the old tree), then
 * print the sentinel the watcher polls for.
 */
function finishCommand(command: string): string {
  return `${command}; status=$?; tmux set-option -p -t "$TMUX_PANE" -u @pi_subagent 2>/dev/null; tmux set-option -p -t "$TMUX_PANE" -u @pi_subagent_parent 2>/dev/null; echo '__SUBAGENT_DONE_'$status'__'`;
}

const openingSessions = new Set<string>();

/** Open the original session without a prompt or an auto-exit workflow contract. */
async function focusSubagentSession(name: string, savedSession?: string): Promise<{ ok: true } | { error: string }> {
  let surface: string | undefined;
  let sessionPath: string | undefined;
  let ownsOpening = false;
  let verifyScratchDir: string | undefined;
  let inboxPath: string | undefined;
  try {
    const current = [...runningSubagents.values()].find(r =>
      r.name === name || (savedSession && resolve(r.sessionFile) === resolve(savedSession)));
    if (current) {
      if (launchInterrupted(current)) throw new Error("The interrupted launch is still closing; pane cleanup is required before Focus.");
      if (!surfaceExists(current.surface)) throw new Error("The previous session is still closing. Try again shortly.");
      focusSurface(current.surface);
      return { ok: true };
    }
    if (!latestCtx) throw new Error("No active parent session.");
    const artifactDir = getArtifactDir(latestCtx.sessionManager.getSessionDir(), latestCtx.sessionManager.getSessionId());
    const entry = resolveNameInRegistry(artifactDir, name);
    const resumeError = savedLaunchResumeError(entry);
    if (resumeError) throw new Error(resumeError);
    sessionPath = savedSession ?? entry?.sessionFile;
    if (!sessionPath || !existsSync(sessionPath)) throw new Error("The original session file is unavailable.");
    if (entry?.sessionId && getSessionId(sessionPath) !== entry.sessionId) throw new Error("The saved session identity changed.");
    sessionPath = resolve(sessionPath);
    rmSync(`${sessionPath}.ask`, { force: true });
    try { unlinkSync(`${sessionPath}.workflow-aborted`); } catch {}
    if (openingSessions.has(sessionPath)) throw new Error("This session is already opening.");
    openingSessions.add(sessionPath);
    ownsOpening = true;
    const external = readExternalSession(sessionPath);
    if (external) {
      if (!external.nativeId) throw new Error("The original native CLI session ID is unavailable.");
      surface = createSurface(name);
      await waitForSurfaceOwner();
      const running = launchExternalSubagent({
        id: randomUUID().slice(0, 8), name, task: "", prompt: "", sessionFile: sessionPath,
        artifactDir, surface, startTime: Date.now(), session: { ...external, autoExit: false },
        resume: true, interactive: true, noPrompt: true,
      });
      const controller = new AbortController();
      running.abortController = controller;
      void watchSubagent(running, controller.signal).finally(() => updateWidget());
      startWidgetRefresh();
      focusSurface(surface);
      return { ok: true };
    }
    const loadout = readSubagentLoadout(sessionPath);
    if (!loadout) throw new Error("The original sandbox snapshot is unavailable.");
    rmSync(`${sessionPath}.exit`, { force: true });
    surface = createSurface(name);
    await waitForSurfaceOwner();
    const id = randomUUID().slice(0, 8);
    const activityFile = getSubagentActivityFile(artifactDir, id);
    mkdirSync(dirname(activityFile), { recursive: true });
    inboxPath = createPiInbox(sessionPath, id);
    const parts = ["pi", "--session", shellEscape(sessionPath), "-e", shellEscape(join(SUBAGENTS_DIR, "subagent-done.ts"))];
    verifyScratchDir = applySandboxToParts(parts, loadout, { artifactDir, name });
    // Explicitly clear inherited workflow contracts; viewing must stay interactive.
    const env = ["env", "-u", "PI_SUBAGENT_AUTO_EXIT", "-u", "PI_SUBAGENT_SCHEMA_FILE", "-u", "PI_SUBAGENT_RESULT_FILE", "-u", "PI_SUBAGENT_AGENT",
      `PI_SUBAGENT_NAME=${shellEscape(name)}`, `PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`,
      `PI_SUBAGENT_ID=${shellEscape(id)}`, `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`];
    const agentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR;
    if (agentDir) env.push(`PI_CODING_AGENT_DIR=${shellEscape(agentDir)}`);
    env.push(`PI_SUBAGENT_ALLOWED=${shellEscape((loadout.spawnable ?? []).join(","))}`);
    if (loadout.agent) env.push(`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`);
    const tree = currentTree();
    if (tree) env.push(`PI_SUBAGENT_TREE=${shellEscape(tree)}`);
    const command = finishCommand(`${loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : ""}${env.join(" ")} ${parts.join(" ")}`);
    const scriptPath = join(artifactDir, "subagent-scripts", `${id}-focus.sh`);
    mkdirSync(dirname(scriptPath), { recursive: true });
    writeFileSync(scriptPath, `#!/bin/bash\n${command}\n`, { mode: 0o700 });
    // respawn-pane starts the script directly, avoiding shell-startup input races.
    startSurfaceProcess(surface, scriptPath);
    const startTime = Date.now();
    const running: RunningSubagent = {
      id, name, task: "", agent: loadout.agent ?? undefined, surface, startTime, sessionFile: sessionPath,
      launchScriptFile: scriptPath, activityFile, interactive: true, verifyScratchDir,
      statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
    };
    trackRunningSubagent(running, artifactDir);
    const controller = new AbortController();
    running.abortController = controller;
    void watchSubagent(running, controller.signal).finally(() => updateWidget());
    startWidgetRefresh();
    focusSurface(surface);
    return { ok: true };
  } catch (error: any) {
    if (surface && ![...runningSubagents.values()].some(r => r.surface === surface)) {
      try { closeSurface(surface); } catch {}
      cleanupVerifyScratch(verifyScratchDir);
      if (inboxPath) rmSync(inboxPath, { recursive: true, force: true });
    }
    return { error: `Cannot focus ${name}: ${error?.message ?? String(error)}` };
  } finally {
    if (ownsOpening && sessionPath) openingSessions.delete(sessionPath);
  }
}

/**
 * Launch a subagent: creates the multiplexer pane, builds the command, and
 * sends it. Returns a RunningSubagent — does NOT poll.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
  params: Static<typeof SubagentParams> & { name: string },
  ctx: { sessionManager: { getSessionFile(): string | null | undefined; getSessionId(): string; getSessionDir(): string }; cwd: string },
  options?: {
    surface?: string;
    /** Extra `-e` extension files for this child (e.g. workflow structured output). */
    extraExtensions?: string[];
    /** Extra environment assignments exported to the child process. */
    extraEnv?: Record<string, string>;
    /** Reasoning effort for this child, applied to its resolved model. */
    thinking?: string;
    /** The child's final message is a value a program reads, not a report. */
    outputIsData?: boolean;
    /** Force a terminating child: nobody is watching this pane. */
    nonInteractive?: boolean;
    /** Enforce single-step workflow permissions and output semantics. */
    workflow?: boolean;
    readOnly?: boolean;
    /**
     * Cancels this launch. Checked before the pane exists, after the shell-ready
     * wait, and before the command is sent; a cancelled launch closes the
     * surface it opened and never starts the child.
     */
    signal?: AbortSignal;
  },
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? loadAgentDefaults(params.agent) : null;
  const cliKind = resolveCliKind(agentDefs, params.agent);
  assertCliSessionModeSupported(cliKind, resolveEffectiveSessionMode(params, agentDefs), params.agent);
  // Explicit call and user definition overrides win; otherwise inherit the
  // current parent session, including model switches made after startup.
  // Native CLIs use their own defaults, not Pi provider/model identifiers.
  const effectiveModel = resolveAgentModel(params.model, agentDefs?.model, !cliKind);
  const policy = options?.workflow ? workflowExecution(agentDefs, { readOnly: options.readOnly }) : undefined;
  if (options?.readOnly) {
    if (!policy || cliKind) throw new Error("readOnly requires workflow execution with a Pi agent.");
    const structured = join(SUBAGENTS_DIR, "workflow", "structured-output.ts");
    if (options.extraExtensions?.some(path => resolve(path) !== structured)) {
      throw new Error("readOnly cannot load arbitrary extra extensions.");
    }
  }
  const effectiveTools = agentDefs?.tools;
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = options?.thinking ?? agentDefs?.thinking ?? (cliKind ? undefined : sessionDefaults.thinking);
  if (cliKind) assertExternalOptions(cliKind, { ...agentDefs, thinking: effectiveThinking, extraExtensions: options?.extraExtensions });
  const effectiveInteractive = resolveEffectiveInteractive(
    params,
    agentDefs,
    policy ? policy.interactive : options?.nonInteractive ? false : undefined,
  );
  // A caller with nobody watching the pane (a workflow) needs the child to end
  // on its own; a definition that does not auto-exit would otherwise wait for a
  // human who is never coming.
  const effectiveAutoExit = policy?.autoExit ?? (options?.nonInteractive ? true : (agentDefs?.autoExit ?? false));

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  const launchBehavior = resolveLaunchBehavior(params, policy ? { ...agentDefs, sessionMode: policy.sessionMode } : agentDefs);

  // A launch that is already cancelled must not open a pane at all.
  throwIfLaunchCancelled(options?.signal);

  // Use pre-created surface (parallel mode) or create a new one.
  // For new surfaces, pause briefly so the shell is ready before sending the command.
  const surfacePreCreated = !!options?.surface;
  const surface = options?.surface ?? createSurface(params.name);
  let verifyScratchDir: string | undefined;
  try {
    await waitForSurfaceOwner();
    if (!surfacePreCreated) {
      // Abortable: a cancelled launch closes its pane instead of waiting out
      // the shell delay and then starting a child nobody waits for.
      await waitForShellReady(getShellReadyDelayMs(), options?.signal);
    }

    if (launchBehavior.seededSessionMode) {
      seedSubagentSessionFile({
        mode: launchBehavior.seededSessionMode,
        parentSessionFile: sessionFile,
        childSessionFile: subagentSessionFile,
        childCwd: targetCwdForSession,
      });
    }

    const activityFile = getSubagentActivityFile(artifactDir, id);
    mkdirSync(dirname(activityFile), { recursive: true });
    const { inheritsConversationContext } = launchBehavior;

    // Build the task message
    // Only full-context fork mode inherits prior conversation state.
    // Blank-session modes need the wrapper instructions and artifact-backed handoff.
    const modeHint = effectiveAutoExit
      ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
      : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
    // A workflow call consumes the final message as a *value*, so asking for a
    // summary is asking for the wrong thing: the caller wants the data, not a
    // report about the work. Callers that read the result as data say so.
    const summaryInstruction = policy || options?.outputIsData
      ? "Your FINAL assistant message IS the return value: give the requested result itself, " +
        "as raw data. No preamble, no restating the task, no offer of further help."
      : effectiveAutoExit
        ? "Your FINAL assistant message should summarize what you accomplished."
        : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
    // An agent with a non-empty subagent_agents list is granted the spawning
    // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
    const grantSpawning = policy ? !!policy.spawnable?.length : !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
    const identity = cliKind && options?.workflow
      ? [agentDefs?.body, CLI_WORKFLOW_EXECUTION_CONTRACT].filter(Boolean).join("\n\n")
      : policy?.identity ?? agentDefs?.body ?? null;
    const systemPromptMode = policy?.systemPromptMode ?? agentDefs?.systemPromptMode;
    const identityInSystemPrompt = systemPromptMode && identity;
    const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
    const fullTask = inheritsConversationContext
      ? params.task
      : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;
    if (cliKind) {
      throwIfLaunchCancelled(options?.signal);
      if (!launchBehavior.seededSessionMode) {
        seedSubagentSessionFile({ mode: "lineage-only", parentSessionFile: sessionFile,
          childSessionFile: subagentSessionFile, childCwd: targetCwdForSession });
      }
      const externalSession: ExternalCliSession = {
        version: 1, kind: cliKind,
        nativeId: cliKind === "claude" ? randomUUID() : null,
        cwd: targetCwdForSession, model: effectiveModel ?? null,
        thinking: effectiveThinking ?? null, identity,
        systemPromptMode: systemPromptMode ?? null,
        autoExit: effectiveAutoExit,
      };
      writeExternalSession(subagentSessionFile, externalSession);
      return launchExternalSubagent({ id, name: params.name, task: params.task,
        prompt: fullTask, agent: params.agent, sessionFile: subagentSessionFile,
        artifactDir, surface, startTime, session: externalSession,
        resume: false, interactive: effectiveInteractive });
    }

    // ── Pi CLI path ──

    // Build pi command
    const parts: string[] = ["pi"];
    parts.push("--session", shellEscape(subagentSessionFile));

    const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
    parts.push("-e", shellEscape(subagentDonePath));

    // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
    // else the propagated global dir. Captured once so the launch env and the
    // resume snapshot agree.
    const resolvedAgentDir =
      localAgentDir && existsSync(localAgentDir)
        ? localAgentDir
        : process.env.PI_CODING_AGENT_DIR ?? null;

    // Only explicit tool restrictions disable normal Pi discovery. A spawning
    // grant controls child targets independently of inherited tools and MCP.
    const toolAllowlist = policy ? policy.toolAllowlist : buildSubagentToolAllowlist(effectiveTools, { grantSpawning });

    // Snapshot the fully-resolved sandbox beside the session file so a later
    // `subagent_message({ name })` resume can replay the exact same
    // restriction instead of relaunching pi with all global extensions + tools.
    // Workflow children add structured_output to the loadout itself, so a later
    // resume keeps the same tools.
    const loadout: SubagentLoadout = {
      agent: params.agent ?? null,
      ...(policy?.readOnly ? { readOnly: true } : {}),
      toolAllowlist: withExtraTool(options?.extraExtensions, toolAllowlist),
      ...(policy ? { excludedTools: ["workflow"] } : {}),
      model: effectiveModel ?? null,
      thinking: effectiveThinking ?? null,
      systemPromptMode: systemPromptMode ?? null,
      identity: identityInSystemPrompt ? identity : null,
      spawnable: policy ? policy.spawnable : agentDefs?.subagentAgents ?? null,
      autoExit: effectiveAutoExit,
      cwd: effectiveCwd ?? null,
      agentDir: resolvedAgentDir,
    };
    writeSubagentLoadout(subagentSessionFile, loadout);

    // Apply model, identity, and the default-deny tool/extension restriction via
    // the shared helper (same code path resume uses — they can't drift).
    verifyScratchDir = applySandboxToParts(parts, loadout, { artifactDir, name: params.name });

    // Extra extensions (e.g. workflow structured output) ride alongside the
    // sandbox's own whitelist; `-e` is additive even after --no-extensions.
    // A child that asks for an extra extension needs its tool in the allowlist
    // too, or the extension loads but the model cannot call it.
    for (const extensionPath of options?.extraExtensions ?? []) {
      parts.push("-e", shellEscape(extensionPath));
    }

    // Build env prefix: subagent identity + config dir propagation + spawn allowlist
    const envParts: string[] = [];

    if (resolvedAgentDir) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resolvedAgentDir)}`);
    }

    // The tree is process-scoped, not inferred from the pane's mark: a mark can
    // survive the subagent and be inherited by a new pi started in its pane.
    const tree = currentTree();
    if (tree) {
      envParts.push(`PI_SUBAGENT_TREE=${shellEscape(tree)}`);
    }

    if (grantSpawning && agentDefs?.subagentAgents) {
      envParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(agentDefs.subagentAgents.join(","))}`);
    }
    envParts.push(`PI_SUBAGENT_NAME=${shellEscape(params.name)}`);
    if (params.agent) {
      envParts.push(`PI_SUBAGENT_AGENT=${shellEscape(params.agent)}`);
    }
    if (effectiveAutoExit) {
      envParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
    }
    envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
    envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
    envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
    createPiInbox(subagentSessionFile, id);
    for (const [key, value] of Object.entries(options?.extraEnv ?? {})) {
      envParts.push(`${key}=${shellEscape(value)}`);
    }
    const envPrefix = envParts.join(" ") + " ";

    // Pass task and skill prompts to the sub-agent.
    // Only full-context fork mode gets a direct task argument because it already
    // inherits the parent conversation. Blank-session modes use artifact-backed
    // handoff so the wrapper instructions arrive as the initial user message.
    let taskArg: string;
    if (launchBehavior.taskDelivery === "direct") {
      taskArg = fullTask;
    } else {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const safeName = slugifyName(params.name);
      const artifactName = `context/${safeName}-${timestamp}.md`;
      const artifactPath = join(artifactDir, artifactName);
      mkdirSync(dirname(artifactPath), { recursive: true });
      writeFileSync(artifactPath, fullTask, "utf8");
      taskArg = `@${artifactPath}`;
    }

    for (const promptArg of buildPiPromptArgs({
      effectiveSkills,
      taskDelivery: launchBehavior.taskDelivery,
      taskArg,
    })) {
      parts.push(shellEscape(promptArg));
    }

    // Resolve cwd — param overrides agent default, supports absolute and relative paths.
    // This was already computed above so session placement, PI_CODING_AGENT_DIR, and cd agree.
    const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";

    const piCommand = cdPrefix + envPrefix + parts.join(" ");
    const command = finishCommand(piCommand);
    const launchScriptName = `${slugifyName(params.name)}-${id}.sh`;
    const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
    // The last point where a cancel can still keep the child from starting.
    throwIfLaunchCancelled(options?.signal);
    sendLongCommand(surface, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: [
        `# Subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Session: ${subagentSessionFile}`,
        `# Surface: ${surface}`,
      ].join("\n"),
    });

    const running: RunningSubagent = {
      id,
      name: params.name,
      task: params.task,
      agent: params.agent,
      surface,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile,
      verifyScratchDir,
      activityFile,
      interactive: effectiveInteractive,
      statusState: createStatusState({
        source: "pi",
        startTimeMs: startTime,
      }),
    };

    trackRunningSubagent(running, artifactDir);
    return running;
  } catch (error) {
    cleanupVerifyScratch(verifyScratchDir);
    rmSync(piInbox(subagentSessionFile, id), { recursive: true, force: true });
    // Only a surface this launch created may be torn down: a pre-created one
    // (parallel mode) belongs to the caller, which decides what happens next.
    if (!surfacePreCreated) {
      try { closeSurface(surface); } catch {}
    }
    throw error;
  }
}

function launchExternalSubagent(params: {
  id: string; name: string; task: string; prompt: string; agent?: string;
  sessionFile: string; artifactDir: string; surface: string; startTime: number;
  session: ExternalCliSession; resume: boolean; interactive: boolean;
  noPrompt?: boolean;
}): RunningSubagent {
  const runDir = join(params.artifactDir, "cli-runs", params.id);
  mkdirSync(runDir, { recursive: true });
  const taskFile = join(runDir, "task.md");
  const sentinelFile = join(runDir, "result.json");
  const launchScriptFile = join(runDir, "launch.sh");
  const prompt = params.noPrompt ? "" : prepareExternalPrompt(params.session.kind, params.prompt);
  writeFileSync(taskFile, prompt, { mode: 0o600 });
  writeFileSync(`${sentinelFile}.inputs.json`, JSON.stringify(params.noPrompt ? [] : [prompt]), { mode: 0o600 });
  if (!params.noPrompt) appendUserMessage(params.sessionFile, params.task);
  const command = prepareExternalLaunch({ session: params.session,
    sessionFile: params.sessionFile, resultFile: sentinelFile, taskFile,
    hookFile: join(SUBAGENTS_DIR, "cli-hook.mjs"),
    settingsFile: join(runDir, "claude-settings.json"), resume: params.resume, noPrompt: params.noPrompt });
  writeFileSync(launchScriptFile, "#!/bin/bash\n" + command + "\n", { mode: 0o700 });
  startSurfaceProcess(params.surface, launchScriptFile);
  const running: RunningSubagent = {
    id: params.id, name: params.name, task: params.task, agent: params.agent,
    surface: params.surface, startTime: params.startTime,
    sessionFile: params.sessionFile, launchScriptFile, sentinelFile,
    cli: params.session.kind,
    interactive: params.interactive,
    statusState: createStatusState({ source: params.session.kind, startTimeMs: params.startTime }),
  };
  trackRunningSubagent(running, params.artifactDir);
  return running;
}

/**
 * Detect an `ask_question` signal from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask` file and its own watcher, so parallel questions from
 * multiple subagents are delivered independently. The file is deleted after
 * delivery so it fires once per question (a subagent may ask again later).
 */
function deliverPendingQuestion(running: RunningSubagent): void {
  if (launchInterrupted(running) || parentLaunchInterrupted()) return;
  const askFile = `${running.sessionFile}.ask`;
  let payload: any = null;
  try {
    if (!existsSync(askFile)) return;
    payload = JSON.parse(readFileSync(askFile, "utf-8"));
  } catch {
    // A partial write is retried on the next watcher tick.
  }
  if (!payload?.question || !latestPi || existsSync(`${running.sessionFile}.workflow-aborted`)) return;
  if (payload.launchId && payload.launchId !== running.id) return;

  const name = running.name; // unique per session (deduped at spawn) — targets the reply
  const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const replyHint = `\n\nReply with subagent_message({ name: "${name}", message: "…" }) — the same name works whether it is still running or has since exited. It stays open until you reply.`;

  try {
    latestPi.sendMessage(
      {
        customType: "subagent_question",
        content: `Sub-agent "${name}" asks (${formatElapsed(elapsed)}):\n\n${payload.question}${replyHint}`,
        display: true,
        details: {
          name,
          agent: running.agent,
          question: payload.question,
          ...(sessionId ? { sessionId } : {}),
        },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  } catch { return; } // Retry on the next watcher tick if delivery is unavailable.
  try { unlinkSync(askFile); } catch {}
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
async function collectSubagentResult(
  running: RunningSubagent,
  signal: AbortSignal,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  try {
    const result = await pollForExit(surface, AbortSignal.any([signal, getModuleAbortSignal()]), {
      interval: 1000,
      sessionFile,
      sentinelFile: running.sentinelFile,
      cli: Boolean(running.cli),
      onTick() {
        observeRunningSubagent(running);
        deliverPendingQuestion(running);
      },
    });

    if (launchInterrupted(running) || result.reason === "interrupted") return { name, task, summary: "Subagent interrupted; session preserved for deliberate resume.", exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000), error: "interrupted", sessionFile };

    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    if (running.cli) {
      let payload: { summary?: string; exitCode?: number; nativeId?: string } = {};
      try {
        payload = existsSync(running.sentinelFile!)
          ? JSON.parse(readFileSync(running.sentinelFile!, "utf8"))
          : readCliExitResult(running.sentinelFile!, result.exitCode, result.errorMessage);
      } catch (error: any) {
        payload = { exitCode: 1, summary: `Cannot read native CLI result: ${error.message}` };
      }
      const exitCode = payload.exitCode ?? result.exitCode;
      const summary = payload.summary || result.errorMessage || `CLI exited with code ${exitCode} without a final response.`;
      return { name, task, summary, exitCode, elapsed, sessionFile,
        sessionId: getSessionId(sessionFile) ?? undefined };
    }

    // Pi subagent result extraction
    const fallback = result.errorMessage
      ? `Subagent error: ${result.errorMessage}`
      : result.exitCode !== 0
        ? `Sub-agent exited with code ${result.exitCode}`
        : running.summaryAfterLine === undefined ? "Sub-agent exited without output" : "Resumed session exited without new output";
    const parsed = existsSync(sessionFile) ? summarizeSession(sessionFile, running.summaryAfterLine) : null;
    const response = parsed?.summary ?? fallback;
    const summary = result.reason === "closed"
      ? `${response}\n\n${result.errorMessage}`
      : response;

    const stats = parsed?.stats;
    const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;

    return {
      name,
      task,
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage && result.reason !== "closed" ? { errorMessage: result.errorMessage } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    if (signal.aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        exitCode: 1,
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: launchInterrupted(running) ? "interrupted" : "cancelled",
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
    };
  }
}

async function watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult> {
  const result = await collectSubagentResult(running, signal);
  let cleanup = await cleanupRunningSubagent(running);
  while (!cleanup.closed && !signal.aborted && !moduleAbort.signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    cleanup = await cleanupRunningSubagent(running);
  }
  // Cleanup is the last await. An interrupt accepted while closing wins over
  // a normal result collected earlier; retirement prevents later acceptance.
  if (launchInterrupted(running)) return { name: running.name, task: running.task,
    summary: "Subagent interrupted; session preserved for deliberate resume.",
    exitCode: 1, elapsed: Math.floor((Date.now() - running.startTime) / 1000),
    error: "interrupted", sessionFile: running.sessionFile };
  return result;
}
type CloseEvidence = { closed: boolean; reason: string; controlCleaned?: boolean };
const closingSurfaces = new Map<string, Promise<CloseEvidence>>();

function closeOwnedSurface(running: RunningSubagent): Promise<CloseEvidence> {
  const key = `${running.id}:${running.surface}`;
  let closing = closingSurfaces.get(key);
  if (!closing) {
    closing = (async () => {
      if (!running.surfaceOwnership) {
        // A later live query must not adopt a respawned pane. Without an anchor,
        // observe disappearance only; never close an unverified incarnation.
        const presence = inspectSurfacePresence(running.surface);
        return { closed: presence === "absent", reason: presence === "absent"
          ? "The unverified launch pane is absent; no pane was targeted."
          : "No pane ownership identity is available; awaiting pane disappearance." };
      }
      const before = inspectOwnedSurface(running.surface, running.surfaceOwnership);
      if (before.state === "absent") {
        // Delegated panes can outlive a manually closed root. The normal tree
        // cleanup still finds them by their parent marks, without process proof.
        await closeSurfaceTreeAsync(running.surface, running.surfaceOwnership);
        return { closed: true, reason: "The recorded pane is absent; delegated panes cleaned." };
      }
      if (before.replaced === true) return { closed: true, reason: "The recorded pane incarnation is no longer present." };
      if (before.state !== "owned") return { closed: false, reason: before.reason ?? "Pane state is unavailable." };
      await closeSurfaceTreeAsync(running.surface, running.surfaceOwnership);
      const after = inspectOwnedSurface(running.surface, running.surfaceOwnership);
      return { closed: after.state === "absent" || after.replaced === true,
        reason: after.state === "owned" ? "The launch pane is still present." : after.reason ?? "Launch pane closed; session preserved." };
    })().catch(error => ({ closed: false, reason: error?.message ?? String(error) }))
      .finally(() => closingSurfaces.delete(key));
    closingSurfaces.set(key, closing);
  }
  return closing;
}

async function cleanupRunningSubagent(running: RunningSubagent): Promise<CloseEvidence> {
  if (runningSubagents.get(running.id) !== running) return { closed: true, reason: "Launch already retired from this runtime." };
  const evidence = await closeOwnedSurface(running);
  let controlError: unknown;
  try { if (!running.cli) rmSync(piInbox(running.sessionFile, running.id), { recursive: true, force: true }); } catch (error) { controlError = error; }
  try { if (running.interruptRequested) rmSync(`${running.sessionFile}.ask`, { force: true }); } catch (error) { controlError ??= error; }
  cleanupVerifyScratch(running.verifyScratchDir);
  if (evidence.closed) runningSubagents.delete(running.id);
  if (running.artifactDir) {
    captureRegisteredSessionId(running);
    try {
      updateRegisteredExecution(running.artifactDir, running.name, running.sessionFile, running.id, execution => {
        if (execution.interrupt) {
          if (evidence.closed) execution.interrupt.settledAt = Date.now();
          execution.interrupt.reason = evidence.reason;
        } else if (evidence.closed && !moduleAbort.signal.aborted) execution.finishedAt = Date.now();
      });
    } catch { /* A stale watcher must not overwrite a later launch. */ }
  }
  updateWidget();
  return { ...evidence, controlCleaned: !controlError,
    reason: controlError ? `${evidence.reason}; control cleanup failed: ${String(controlError)}` : evidence.reason };
}

/** Check actual pane availability, not historical descendant-termination proofs. */
function savedLaunchResumeError(entry: ReturnType<typeof resolveNameInRegistry>): string | null {
  const execution = entry?.execution;
  if (!execution || execution.finishedAt || execution.interrupt?.settledAt) return null;
  if (execution.surface && execution.surfaceOwnership) {
    const observed = inspectOwnedSurface(execution.surface, execution.surfaceOwnership);
    if (observed.state === "absent" || observed.replaced === true) return null;
    return "The previous launch pane is still present or unavailable; wait for pane cleanup before resuming.";
  }
  // Legacy stop snapshots have no pane identity. Final launch-scoped activity
  // establishes closure without requiring the old descendant proof.
  if (execution.stop) {
    const activity = execution.activityFile ? readSubagentActivityFile(execution.activityFile, execution.id) : null;
    if (execution.stop.confirmedAt || activity?.ok && activity.activity.phase === "done") return null;
    return "The legacy launch has no pane identity or final activity evidence; inspect its original pane before resuming.";
  }
  return null;
}

async function interruptNamedSubagent(artifactDir: string, name: string, expectedId?: string) {
  const entry = resolveNameInRegistry(artifactDir, name);
  const execution = entry?.execution;
  const response = (reason: string, requested = false) => ({
    ...inspectNamedSubagent(artifactDir, name, [...runningSubagents.values()].find(r => r.name === name)),
    requested, reason,
  });
  if (!entry || !execution) return response("No launch identity is recorded; no pane was targeted.");
  const saved = inspectNamedSubagent(artifactDir, name);
  if (typeof execution.id !== "string" || saved.id !== execution.id || saved.backend !== execution.backend) return response("Saved execution evidence is malformed; no pane was targeted.");
  if (expectedId && execution.id !== expectedId) return response("Launch identity changed; no pane was targeted.");
  if (!entry.sessionId || getSessionId(entry.sessionFile) !== entry.sessionId) return response("Session identity is missing or changed; no pane was targeted.");
  if (execution.backend !== "pi") return response("Interrupt is unsupported for native CLI backends; Escape semantics have not been verified.");
  if (openingSessions.has(resolve(entry.sessionFile))) return response("This session is opening; no interrupt was requested.");
  const running = [...runningSubagents.values()].find(r => r.name === name);
  if (!running) return response(execution.interrupt ? "Interrupt already recorded; session preserved." : "This runtime does not own a running launch; no pane was targeted.", Boolean(execution.interrupt));
  if (running.id !== execution.id || running.sessionFile !== entry.sessionFile || running.cli) return response("Live and saved launch identities disagree; no pane was targeted.");
  if (!running.surfaceOwnership) return response("No pane ownership identity is available; no Escape was sent.");
  const observed = inspectOwnedSurface(running.surface, running.surfaceOwnership);
  if (observed.state !== "owned" && !running.interruptRequested) return response(observed.reason ?? "The recorded pane is absent; no Escape was sent.");
  updateRegisteredExecution(artifactDir, name, entry.sessionFile, execution.id, current => { current.interrupt ??= { requestedAt: Date.now() }; });
  running.interruptRequested = true;
  running.statusState = forceStatusAfterInterrupt(running.statusState, Date.now());
  let error: unknown;
  try { interruptPiInbox(entry.sessionFile, execution.id); } catch (caught) { error = caught; }
  try { rmSync(`${entry.sessionFile}.ask`, { force: true }); } catch (caught) { error ??= caught; }
  try { if (observed.state === "owned") sendEscape(running.surface, running.surfaceOwnership); } catch (caught) { error ??= caught; }
  // Terminal for this launch. An interruption cannot count as successful work.
  try { writeFileSync(`${entry.sessionFile}.exit`, JSON.stringify({ type: "interrupted", launchId: running.id })); } catch (caught) { error ??= caught; }
  if (error) await cleanupRunningSubagent(running);
  updateWidget();
  return response(error ? `Interrupt requested with a control error: ${String(error)}` : "Interrupt requested via Escape; watcher will close the launch pane and preserve the session.", true);
}

export default function subagentsExtension(pi: ExtensionAPI) {
  latestPi = pi;
  // A child that neither its call nor its definition gives a model to inherits
  // the session's; keep that fresh across a mid-session model switch.
  captureSessionDefaults(pi);
  pi.on("model_select", (event) => captureSessionDefaults(pi, event.model));
  // Capture the UI context for widget updates
  pi.on("session_start", (_event, ctx) => {
    latestPi = pi;
    latestCtx = ctx;
    captureSessionDefaults(pi, ctx.model);
    if (moduleAbort.signal.aborted) moduleAbort = new AbortController();
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", (_event, _ctx) => {
    latestPi = null;
    latestCtx = null;
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
    }
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. Use subagent_inspect once only to reconcile uncertain delivery or a saved reference; normal results arrive automatically. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. Use subagent_inspect once only to reconcile uncertain delivery or a saved reference; normal results arrive automatically. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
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

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. The lone exception is a
        // top-level `fork: true` clone, which has no role and inherits the
        // caller's own already-trusted toolset. Without this guard a missing or
        // unknown `agent` silently launches an unrestricted, full-toolset child.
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

        // Validate prerequisites (need mux + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isMuxAvailable()) {
          return muxUnavailableResult();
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

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
        const explicitName = params.name?.trim();
        const reservedName = reserveRunningName(explicitName || params.agent, registryNames, Boolean(explicitName));
        params.name = reservedName;

        // Launch the subagent (creates pane, sends command). Release the name
        // reservation once it registers in runningSubagents (or launch fails) —
        // from then on uniqueRunningName tracks it via the running map.
        let running;
        try {
          running = await launchSubagent({ ...params, name: reservedName }, ctx, { signal });
        } finally {
          if (reservedName) reservedNames.delete(reservedName);
        }

        // Persist name → session so subagent_message({ name }) can resume this
        // subagent after it finishes (and after a pi restart). Done at launch,
        // not completion, so the handle exists even if the parent dies mid-run.
        registerName(parentArtifactDir, running.name, {
          sessionFile: running.sessionFile,
          sessionId: getSessionId(running.sessionFile),
        });

        // Create a separate AbortController for the watcher
        // (the tool's signal completes when we return)
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        // Start widget refresh and status supervision when the first agent launches
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Fire-and-forget: start watching in background
        watchSubagent(running, watcherAbort.signal)
          .then((result) => {
            publishSubagentResult(pi, result, running.agent);
          })
          .catch((err) => { if (!launchInterrupted(running)) publishSubagentError(pi, running.name, err, running.task); });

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
            launchScriptFile: running.launchScriptFile,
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
    description: "Interrupt an owned Pi child by name via Escape, then close its launch pane and preserve its session. " +
      "Returns interrupt_requested; final interrupted results arrive automatically after watcher cleanup. Stale identities never target another pane. " +
      "Native CLI interrupt is unsupported. Deliberate resume uses subagent_message({name, message, resume:true}) after the old pane closes.",
    parameters: Type.Object({
      name: Type.String({ description: "Exact persistent subagent name in this parent session." }),
      id: Type.Optional(Type.String({ description: "Expected launch id from inspect; reject if the name now refers to another launch." })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      throwIfLaunchCancelled(signal);
      const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
      const result = await interruptNamedSubagent(artifactDir, params.name.trim(), params.id);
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
        "For Pi children, deliverAs is steer (default, during current work) or followUp (after current work). Native CLI backends reject followUp. " +
        "Explicitly interrupted launches refuse ordinary messages; resume:true deliberately resumes after the old pane closes. " +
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
        resume: Type.Optional(Type.Boolean({ description: "Explicitly resume an intentionally interrupted session after the old pane closes. Omit for ordinary steering/finished-session resume." })),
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
        if (!requestedName) {
          const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if (!params.message.trim()) {
          const error = "`message` must contain non-whitespace text.";
          return { content: [{ type: "text" as const, text: error }], details: { error } };
        }

        if (!isMuxAvailable()) {
          return muxUnavailableResult();
        }

        // ── Steer a running subagent ──
        // A name that matches a currently-running subagent always steers it.
        const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
        if (runningMatch) {
          return handleSubagentSteer({ name: requestedName, message: params.message, signal, deliverAs: params.deliverAs });
        }

        // ── Resume a finished session by name ──
        const message = params.message;
        const name = requestedName; // identity preservation: the resumed run reclaims its name
        const { autoExit, interactive } = resolveResumeLaunchBehavior();
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        // Resolve the name to its session file via this session's registry.
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );
        const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
        if (!entry) {
          const known = Object.keys(readNameRegistry(parentArtifactDir));
          const err =
            `No subagent named "${requestedName}" in this session. ` +
            (known.length > 0
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet.");
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if ((entry.execution?.interrupt || entry.execution?.stop) && !params.resume) {
          const error = "This subagent was explicitly interrupted. A late reply cannot resume it. Use resume: true for a deliberate new task.";
          return { content: [{ type: "text" as const, text: error }], details: { error } };
        }
        const resumeError = savedLaunchResumeError(entry);
        if (resumeError) return { content: [{ type: "text" as const, text: resumeError }], details: { error: resumeError } };

        const sessionPath = entry.sessionFile;
        if (!sessionPath || !existsSync(sessionPath)) {
          const err =
            `Subagent "${requestedName}" is registered but its session file is gone ` +
            `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if (entry.sessionId && getSessionId(sessionPath) !== entry.sessionId) {
          const error = "The saved session identity changed; no process was launched.";
          return { content: [{ type: "text" as const, text: error }], details: { error } };
        }

        if (existsSync(`${sessionPath}.workflow-aborted`)) {
          const error = "This workflow step was aborted. Resume the workflow or explicitly Focus the session before continuing it.";
          return { content: [{ type: "text" as const, text: error }], details: { error } };
        }

        // Guard: never resume a session that is still running — two processes
        // mutating the same .jsonl corrupts it. Steer it by name instead.
        for (const r of runningSubagents.values()) {
          if (resolve(r.sessionFile) === resolve(sessionPath)) {
            const err = `Subagent "${requestedName}" is still running as "${r.name}". Your message will steer it; resending as a steer.`;
            return handleSubagentSteer({ name: r.name, message: params.message, signal, deliverAs: params.deliverAs });
          }
        }

        // Old questions are session-scoped files. A new launch must not deliver
        // a saved question from the stopped incarnation, including legacy data.
        rmSync(`${sessionPath}.ask`, { force: true });

        const external = readExternalSession(sessionPath);
        if (external) {
          if (params.deliverAs === "followUp") {
            const error = "Native CLI backends do not support followUp delivery; resume without deliverAs or use steer.";
            return { content: [{ type: "text" as const, text: error }], details: { error } };
          }
          if (!external.nativeId) {
            const error = `Subagent "${name}" has no native CLI session ID; start a fresh subagent.`;
            return { content: [{ type: "text" as const, text: error }], details: { error } };
          }
          throwIfLaunchCancelled(signal);
          const openingPath = resolve(sessionPath);
          if (openingSessions.has(openingPath)) {
            const error = `Session "${name}" is already opening; retry subagent_message after it starts.`;
            return { content: [{ type: "text" as const, text: error }], details: { error } };
          }
          openingSessions.add(openingPath);
          let surface: string | undefined;
          let running: RunningSubagent;
          try {
            surface = createSurface(name);
            await waitForSurfaceOwner();
            throwIfLaunchCancelled(signal);
            running = launchExternalSubagent({ id, name, task: message, prompt: message,
              sessionFile: sessionPath, artifactDir: parentArtifactDir, surface, startTime,
              session: { ...external, autoExit }, resume: true, interactive });
          } catch (error) {
            if (surface) { try { closeSurface(surface); } catch {} }
            throw error;
          } finally {
            openingSessions.delete(openingPath);
          }
          const watcherAbort = new AbortController();
          running.abortController = watcherAbort;
          startWidgetRefresh();
          startStatusRefresh(pi);
          watchSubagent(running, watcherAbort.signal)
            .then(result => { publishSubagentResult(pi, result); })
            .catch(error => { if (!launchInterrupted(running)) publishSubagentError(pi, name, error); });
          return { content: [{ type: "text" as const, text: `Session "${name}" resumed.` }],
            details: { id, name, sessionFile: sessionPath, sessionId: getSessionId(sessionPath),
              launchScriptFile: running.launchScriptFile, status: "started" } };
        }

        // Reconstruct the sandbox from the snapshot written at spawn time.
        // Without it we cannot safely resume: relaunching bare would load every
        // global extension + the full toolset. Refuse rather than escalate.
        const loadout = readSubagentLoadout(sessionPath);
        if (!loadout) {
          const err =
            `Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
            `(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
            `Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
            `Re-run the task as a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

        // Record entry count before resuming so we can extract new messages.
        // Count lines cheaply (no per-line JSON.parse) so resuming a large
        // transcript doesn't block the UI.
        const entryCountBefore = countSessionEntryLines(sessionPath);

        throwIfLaunchCancelled(signal);
        const openingPath = resolve(sessionPath);
        if (openingSessions.has(openingPath)) {
          const error = `Session "${name}" is already opening; inspect after it starts.`;
          return { content: [{ type: "text" as const, text: error }], details: { error } };
        }
        openingSessions.add(openingPath);
        let surface: string;
        let verifyScratchDir: string | undefined;
        try {
          surface = createSurface(name);
          await waitForSurfaceOwner();
          await waitForShellReady(getShellReadyDelayMs(), signal);

          // Build pi resume command
          const parts = ["pi", "--session", shellEscape(sessionPath)];

          // Load subagent-done extension so the agent can self-terminate if needed
          const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
          parts.push("-e", shellEscape(subagentDonePath));

          const sessionId = ctx.sessionManager.getSessionId();
          const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
          const activityFile = getSubagentActivityFile(artifactDir, id);
          mkdirSync(dirname(activityFile), { recursive: true });
          createPiInbox(sessionPath, id);

          // Replay the model, identity, and default-deny tool/extension sandbox.
          verifyScratchDir = applySandboxToParts(parts, loadout, { artifactDir, name });

          let resumeMsgFile: string | undefined;
          if (params.message) {
            const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            resumeMsgFile = join(
              artifactDir,
              "subagent-resume",
              `${slugifyName(name, "resume")}-${msgTimestamp}.md`,
            );
            mkdirSync(dirname(resumeMsgFile), { recursive: true });
            writeFileSync(resumeMsgFile, message, "utf8");
            parts.push(shellEscape(`@${resumeMsgFile}`));
          }

          // Build env prefix — replay the snapshot's config dir + spawn whitelist
          // so the resumed process resolves the same agents/extensions and keeps
          // the same nested-spawn restriction it originally ran with.
          const resumeEnvParts: string[] = [];
          const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
          if (resumeAgentDir) {
            resumeEnvParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resumeAgentDir)}`);
          }
          const resumeTree = currentTree();
          if (resumeTree) {
            resumeEnvParts.push(`PI_SUBAGENT_TREE=${shellEscape(resumeTree)}`);
          }
          if (loadout.spawnable && loadout.spawnable.length > 0) {
            resumeEnvParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`);
          }
          if (loadout.agent) {
            resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`);
          }
          resumeEnvParts.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
          resumeEnvParts.push(`PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
          if (autoExit) {
            resumeEnvParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
          }
          const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

          // Resume in the subagent's original cwd so its tools (safe_bash, edits)
          // operate where they did before.
          const resumeCdPrefix = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";

          const command = finishCommand(`${resumeCdPrefix}${resumeEnvPrefix}${parts.join(" ")}`);
          rmSync(`${sessionPath}.exit`, { force: true });
          const launchScriptFile = join(
            artifactDir,
            "subagent-scripts",
            `${slugifyName(name, "resume")}-resume-${Date.now()}.sh`,
          );
          throwIfLaunchCancelled(signal);
          sendLongCommand(surface, command, {
            scriptPath: launchScriptFile,
            scriptPreamble: [
              `# Subagent resume script for ${name}`,
              `# Generated: ${new Date().toISOString()}`,
              `# Session: ${sessionPath}`,
              `# Surface: ${surface}`,
              ...(resumeMsgFile ? [`# Resume message file: ${resumeMsgFile}`] : []),
            ].join("\n"),
          });

          // Register as a running subagent for widget tracking
          const running: RunningSubagent = {
            id,
            name,
            task: message,
            surface,
            startTime,
            sessionFile: sessionPath,
            launchScriptFile,
            verifyScratchDir,
            activityFile,
            interactive,
            summaryAfterLine: entryCountBefore,
            statusState: createStatusState({
              source: "pi",
              startTimeMs: startTime,
            }),
          };
          trackRunningSubagent(running, parentArtifactDir);
          startWidgetRefresh();
          startStatusRefresh(pi);

          // Fire-and-forget watcher
          const watcherAbort = new AbortController();
          running.abortController = watcherAbort;

          watchSubagent(running, watcherAbort.signal)
            .then((result) => {
              publishSubagentResult(pi,
                { ...result, sessionFile: sessionPath, sessionId: resumedSessionId },
                loadout.agent ?? undefined);
            })
            .catch((err) => { if (!launchInterrupted(running)) publishSubagentError(pi, name, err); });

          return {
            content: [{ type: "text", text: `Session "${name}" resumed.` }],
            details: {
              id,
              name,
              sessionId: resumedSessionId,
              sessionFile: sessionPath,
              launchScriptFile,
              status: "started",
            },
          };
        } catch (error) {
          cleanupVerifyScratch(verifyScratchDir);
          rmSync(piInbox(sessionPath, id), { recursive: true, force: true });
          if (surface!) { try { closeSurface(surface); } catch {} }
          runningSubagents.delete(id);
          throw error;
        } finally {
          openingSessions.delete(openingPath);
        }
      },
    });

  // Bare /subagent focuses an existing child; arguments retain direct spawning.
  pi.registerCommand("subagent", {
    description: "Focus a subagent, or spawn with /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        await openSubagentPicker(ctx,
          getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId()),
          [...runningSubagents.values()], focusSubagentSession);
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── Workflow runtime ──
  // The workflow tool reuses this module's spawn/watch/steer path through a
  // thin service object, so a workflow agent is an ordinary interactive
  // subagent in every observable way (pane, registry, status, permissions).
  try {
    const surface: SubagentPluginSurface = {
      launch: launchSubagent,
      watch: watchSubagent,
      steer: steerSubagent,
      resolveRunning: resolveRunningByName,
      runningSubagents,
      reservedNames,
      closeSurface: async surface => {
        const running = [...runningSubagents.values()].find(r => r.surface === surface);
        if (running) await closeOwnedSurface(running);
      },
      registerName,
      readNameRegistry,
      getArtifactDir,
      updateWidget,
      startWidgetRefresh,
      discoverAgents: () => discoverAgentDefinitions().map((agent) => agent.name),
      isAgentAllowed: (name) => {
        const permitted = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((agent) => agent.name);
        return permitted.includes(name);
      },
      agentKind: agentKindOf,
      sessionDefaults: () => ({ ...sessionDefaults }),
      sessionSnapshot: () => ({
        sessionFile: latestCtx?.sessionManager.getSessionFile() ?? "",
        sessionId: latestCtx?.sessionManager.getSessionId() ?? "",
        sessionDir: latestCtx?.sessionManager.getSessionDir() ?? "",
      }),
      agentDir: getAgentConfigDir,
      cwd: () => latestCtx?.cwd ?? process.cwd(),
      focus: focusSubagentSession,
    };
    const workflowService = createWorkflowSubagentService(surface);
    (globalThis as any).__pi_interactive_subagents.workflow = workflowService;
    registerWorkflowExtension(pi, {
      service: workflowService,
      widget: {
        bind: (views, shortcut) => {
          workflowViews = views;
          workflowShortcut = shortcut.split("+").map(part => part === "ctrl" ? "Ctrl" : part === "alt" ? "Alt" : part.toUpperCase()).join("+");
        },
        refresh: () => { updateWidget(); startWidgetRefresh(); },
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

  // Workflow shutdown runs first so its calls are durably aborted before the
  // shared registry disappears. Then close any remaining manual children.
  pi.on("session_shutdown", async () => {
    moduleAbort.abort();
    const cleanups = [...runningSubagents.values()].map(agent => {
      agent.abortController?.abort();
      return cleanupRunningSubagent(agent);
    });
    await Promise.all([...cleanups, ...closingSurfaces.values()]);
    disposeSurfaceOwner();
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
// test

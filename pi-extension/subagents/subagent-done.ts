/** Worker-only question gate. Status travels in order with RPC settlement. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

export default function worker(pi: ExtensionAPI) {
  let awaitingAnswer = false;
  let questionCallId: string | undefined;
  const blockedWhileWaiting = new Set<string>();

  pi.on("input", (event, ctx) => {
    if (awaitingAnswer) ctx.ui.setStatus("subagent:ask", undefined);
    const blocked = awaitingAnswer ? [...blockedWhileWaiting] : [];
    blockedWhileWaiting.clear();
    // A submitted message is the orchestrator's (or a human's) reply — the
    // pending ask_question has been answered, however it was delivered. Clear
    // here, not only on agent_start, because a reply steered in *mid-run* is
    // absorbed into the current run (pi's `steer` behavior injects it before
    // the next LLM call): no new agent_start fires, so without this the flag
    // would stay set and settlement would park the session as `waiting` even
    // though the answer already arrived and was consumed. (The `input` event
    // fires for mid-run steers because prompt() emits it before queueing.)
    awaitingAnswer = false;
    questionCallId = undefined;
    if (blocked.length > 0) {
      return {
        action: "transform" as const,
        text: event.text + `\n\n[Runtime note: while waiting for this reply, calls to ${JSON.stringify(blocked)} were blocked and NOT executed. ` +
          "No background task was started by those attempts and no result is pending for them. " +
          "If those operations are still needed under the reply above, issue them again now.]",
        images: event.images,
      };
    }
  });

  pi.on("tool_call", (event) => {
    if (awaitingAnswer) {
      blockedWhileWaiting.add(event.toolName);
      return { block: true, reason: `${event.toolName} was NOT executed or queued. No background task was started and no result is pending for this attempt. ` +
        "Waiting for the parent orchestrator to reply to ask_question. Stop and wait; after the reply, issue this operation again if still needed." };
    }
    // Tool batches may run concurrently. Reserve the wait before ask_question
    // executes, so a sibling call cannot slip through the same batch's gate.
    if (event.toolName === "ask_question") {
      awaitingAnswer = true;
      questionCallId = event.toolCallId;
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "ask_question" && event.toolCallId === questionCallId && event.isError) {
      ctx.ui.setStatus("subagent:ask", undefined);
      awaitingAnswer = false;
      questionCallId = undefined;
      blockedWhileWaiting.clear();
    }
  });
  pi.registerTool({
    name: "ask_question",
    label: "ask_question",
    description:
      "Ask the orchestrator (the parent agent that spawned you) a single question and pause until they reply. " +
      "Use this when requirements are ambiguous, a decision would materially affect your work, you're blocked, " +
      "or you need information or confirmation only the orchestrator has. Prefer asking over guessing. " +
      "Your session stays open while you wait — the answer arrives as your next message, then you continue. " +
      "Ask exactly one question per call; make separate calls for unrelated questions.",
    promptSnippet:
      "Use this tool to ask the orchestrator one clarifying, missing-requirement, preference, or decision question before continuing — instead of guessing.",
    promptGuidelines: [
      "Ask exactly one question per tool call.",
      "If you need answers to multiple things, make separate ask_question calls instead of bundling them.",
      "Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
      "Use it when multiple valid paths exist and the right one depends on the orchestrator's intent.",
      "Give enough context in the question that the orchestrator can answer without re-reading your whole task.",
      "After asking, stop and wait — the reply will arrive as your next message.",
    ],
    parameters: Type.Object({
      question: Type.String({
        description:
          "The single freeform question to ask the orchestrator. Include enough context to answer it directly.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (!sessionFile) {
        throw new Error(
          "ask_question is only available in subagent contexts. " +
            "PI_SUBAGENT_SESSION environment variable is not set.",
        );
      }

      if (!params.question.trim()) throw new Error("A question is required");
      awaitingAnswer = true;
      questionCallId = _toolCallId;
      _ctx.ui.setStatus("subagent:ask", params.question);

      return {
        content: [
          {
            type: "text",
            text:
              "Question sent to the orchestrator. Stop here and wait — do not continue working or " +
              "assume an answer. Their reply will arrive as your next message.",
          },
        ],
        details: { question: params.question },
      };
    },

    renderCall(args, theme) {
      const text =
        theme.fg("toolTitle", theme.bold("ask_question ")) +
        theme.fg("muted", String((args as any).question ?? ""));
      return new Text(text, 0, 0);
    },
  });

}

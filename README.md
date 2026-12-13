# Pi Interactive Subagents

Run independent Pi workers from a persistent Pi session. Each launch uses one
pi --mode rpc subprocess. No terminal or multiplexer is needed. Install
Pi 1.10.0 or compatible on PATH, then install this package and the matching
pi-session-panel package for the Agents sidebar. Start a fresh main session
after updating both packages; do not replace a running worker tree in place.

## Usage

- /subagent worker <task> launches the bundled general-purpose worker directly.
- /subagent opens Agents. Selecting a row or reading history never starts a model.
- /workflow opens the existing workflow tree. See [workflow](docs/workflow.md).

The subagent tool returns a launch acknowledgement. The result comes back to
the parent automatically as a steer; no polling or waiting commands are needed.
Use subagents_list to discover allowed Pi profiles. Use subagent_inspect once
for an uncertain handle. subagent_message steers by name, or queues a follow-up
with deliverAs: "followUp". On a finished ordinary worker it reopens the same
JSONL and saved permissions under a new launch ID. subagent_interrupt accepts
an optional expected ID. A deliberately interrupted worker needs resume: true.
Workflow steps return to the scheduler only. Completed steps are read-only;
resume a failed or interrupted workflow via its run ID.

Worker ask_question requests wake the direct parent. User dialogs (select,
confirm, input and editor) are routed to Agents, not auto-approved. Keep the
matching UI installed when working with interactive extensions. Custom TUI
components are not available over Pi RPC.

## Configuration and ownership

The bundled [worker](agents/worker.md) inherits the parent model and reasoning
level. A call override wins over a profile pin. Global agents and project
.pi/agents may override bundled profiles. Only trusted projects and extensions
should run: a normal worker uses Pi's own extensions and MCP configuration, not
an OS sandbox. Explicit tool lists disable automatic extensions and MCP and load
only the required tool extensions. Delegation requires a declared subagent_agents
list; workers cannot launch nested workflows. Read-only workflow steps have a
separate, fail-closed verification sandbox.

Names are scoped by the parent session registry in its artifacts directory.
Worker JSONL files and their .loadout.json sidecars survive normal completion.
The execution package owns the RPC subprocess, registry and result delivery.
The panel connects via workspace:connect / workspace:ready (feed version 1)
and owns layout, subscriptions and controls. Old terminal launches, native CLI
records and unconfirmed launches remain read-only. There is no native CLI
backend. Models served through Pi providers still work.

Shutdown aborts owned workers and closes stdin. EOF normally retires workers
if the parent dies, but a hard crash does not guarantee cleanup of detached
tool processes, scratch directories or undelivered results. Never infer live
ownership from a saved PID or retry a side effect blindly.

See [tests](docs/workflow-testing.md) for local validation.

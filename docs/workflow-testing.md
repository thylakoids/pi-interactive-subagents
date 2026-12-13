# Testing workers and workflows

Use Node 22.19+ and a compatible Pi CLI on PATH (tested with 1.10.0).
The CLI is separate from the TypeScript development dependencies.

    npm ci
    npm run typecheck
    npm test
    npm run test:integration

The unit suite covers registry identity, permission replay, wait gates, workflow
cancellation, journal recovery, schema validation, budgets, sandboxing, worktrees,
script execution and panel state. The integration suite runs real Pi RPC workers
with a temporary home, a loopback-only mock provider and no provider credentials.
It exercises streaming, steering, follow-up, resume, stale IDs, cancellation,
parent questions, extension UI, provider failure and a structured read-only
workflow step. Never substitute a paid provider for these tests.

Optional checks:

- npm run test:package-install exercises npm packaging and requires network access.
- node test/mutations/workflow.mjs injects workflow faults into a temporary copy.
- node test/benchmarks/runtime.mjs and node test/benchmarks/workflow-cache.mjs
  measure session parsing, panel work and replay. Treat timings as machine-specific.
- test/linux/run --suite unit (or rpc, mutations, all) builds a disposable native
  Linux image. It uses a non-root user, Python 3, procps and bubblewrap. The Docker
  runner relaxes container security options for nested sandbox creation and
  verifies write denial through the production verification tool before testing.
  Use a trusted checkout only. Production verification never falls back to an
  unrestricted shell. The macOS backend uses sandbox-exec.

For workspace acceptance, test both extension loading orders. Keep Main streaming
while two workers run, answer an approval, then hide and reopen Agents. Confirm
that focus and drafts survive, successful results arrive once, interrupted launches
require explicit resume, and a stale dialog cannot act on its replacement. Also
exercise reload, hard termination, a blocked child and failed structured output.
Do not infer process cleanup or successful model work from an exit code alone.

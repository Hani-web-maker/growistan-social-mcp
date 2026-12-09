# Tool design

Code: `src/mcp/server.ts`. Full reference: [../TOOLS.md](../TOOLS.md).

- Inputs are zod schemas (strict objects); results are compact JSON text; errors are tool
  results with `isError: true` and `{error, message, fix, details}` so Claude can self-correct.
- Every state-changing tool accepts `idempotency_key`; `create_post` is idempotent inside its own
  transaction under a per-brand advisory lock.
- Times are shown as `2026-12-08 10:00 Asia/Karachi (UTC+05:00)` alongside ISO UTC.
- Annotations: read-only / destructive / idempotent hints per tool.
- No tool returns tokens, and there is no tool to disengage the kill switch, approve, or resume
  a human pause: those are human-only.
- Resources: `rules://platforms`, `brand://{slug}/kit`. Prompts: `daily_posting_run`, `plan_week`.

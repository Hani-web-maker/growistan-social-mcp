# Tool design

Code: `src/mcp/server.ts`. Full reference: [../TOOLS.md](../TOOLS.md).

- Inputs are zod schemas (strict objects); results are compact JSON text; errors are tool
  results with `isError: true` and `{error, message, fix, details}` so Claude can self-correct.
- Every state-changing tool accepts `idempotency_key` (the wrapper adds it to each non-read-only
  schema). The key row, all database writes the tool makes (through any connection in the
  call; `tx()` becomes a savepoint) and the stored response commit in one transaction
  (`inOneTransaction` in `src/db/scope.ts`), so a crash at any point leaves all or nothing and
  a retry runs exactly once. Object-storage writes are keyed by content hash, so re-running them
  is harmless. `create_post` is idempotent inside its own transaction under a per-brand advisory lock.
- Times are shown as `2026-12-08 10:00 Asia/Karachi (UTC+05:00)` alongside ISO UTC.
- Annotations: read-only / destructive / idempotent hints per tool.
- No tool returns tokens, and there is no tool to disengage the kill switch, approve, or resume
  a human pause: those are human-only.
- Resources: `rules://platforms`, `brand://{slug}/kit`. Prompts: `daily_posting_run`, `plan_week`.

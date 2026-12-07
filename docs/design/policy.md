# Policy engine

Code: `src/policy/engine.ts` (pure functions, 100% coverage enforced), `schema.ts`.

- Autonomy: `drafts_only` < `approve_first` (default) < `full_auto`; `regulated: true` forces approval.
- Checks per post: global kill switch, brand pause, banned words, required disclaimers,
  daily cap per platform, minimum gap, near-duplicate caption/media within N days (Jaccard ≥ 0.9).
- Outcome: `publish | pending_approval | draft | blocked` with violations, each with a fix.
- `diffPolicy` classifies changes as loosening/tightening field by field; only loosening needs
  a human approval link; stale approvals (policy changed since) are superseded, not applied.

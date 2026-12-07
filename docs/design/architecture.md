# Architecture

```
Claude (custom connector) ──HTTPS──▶ Caddy ──▶ app  (Express: OAuth AS, /mcp, approval/connect pages)
                                           │        │ writes posts + post_targets, NOTIFY gsm_due
                                           │        ▼
                                           │     Postgres 17 ◀── worker (LISTEN gsm_due + 5 s poll)
                                           │        ▲                 │ publishes via adapters
                                           │     Redis (rate limits)  ▼
                                           └──▶ Garage web ◀─ S3 API ─ app/worker   Meta / LinkedIn / Drive APIs
                                              media.growistan.com
```

- **app** (`src/main.ts`): stateless; every `/mcp` POST builds an `McpServer` for the
  authenticated caller and a stateless `StreamableHTTPServerTransport`
  (https://modelcontextprotocol.io/specification/2025-06-18/basic/transports).
- **worker** (`src/worker-main.ts`): independent process. Publishing does not depend on Claude,
  the web process, or the user's laptop; it needs only Postgres and the platform APIs.
- **Storage**: S3 API. Garage on the VPS today; Cloudflare R2 is an env-only change
  (`S3_ENDPOINT`, keys, `MEDIA_PUBLIC_BASE_URL`).

## Deviations from the brief (deliberate, documented)

| Brief                  | Built                                                                                  | Why                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BullMQ on Redis        | Postgres table `post_targets` as the queue (`FOR UPDATE SKIP LOCKED`, leases, fencing) | The job state and the post state live in one transactional store, so "exactly once" can be reasoned about with one database and one backup. Redis keeps the rate limiter.                                      |
| MinIO                  | Garage v2.1                                                                            | MinIO stopped publishing community images/binaries in 2025; Garage is a maintained, small, S3-compatible store with a static-website endpoint. Verified locally: buckets, key, website serving by Host header. |
| Per-brand Postgres RLS | Brand-scoped queries everywhere + tests                                                | RLS is defence in depth; tracked as a Phase 1 hardening issue.                                                                                                                                                 |

## Request path for the done-criterion

1. Claude calls `import_media {source: {type: drive_folder, path: "Social/Photos", pick: latest}}`:
   Drive API v3 resolves the path, lists newest-first, downloads, stores the original privately.
2. Claude calls `create_post` with captions per platform and `when: {type: at, local: "…T10:00"}`.
   Time is resolved in the brand zone (Asia/Karachi), validated against platform rules and the
   brand policy, and stored as one `post_targets` row per platform.
3. At 05:00 UTC the worker claims each due target, builds platform renditions (public URL for
   Instagram), publishes, saves checkpoints, stores the live URL.
4. `get_post` returns each target's status and URL.

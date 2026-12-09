# Publishing performance and load test

**Question:** can the server handle 50 brands on 8 platforms with 500 posts due in the same
minute, while several workers compete for the queue and a real day's faults occur, and still
publish every post exactly once?

**Answer:** yes. Every run published all 4,000 targets (500 posts × 8 platforms). None was
posted twice, none was dropped, and every stored remote id matched the one the platform
returned. Throughput grew linearly with the number of worker processes.

## How to run it

```bash
pnpm test:load
```

```bash
LOAD_WORKERS=8 pnpm test:load
```

- Code: `test/load/scenario.ts` (scenario) and `test/load/load.test.ts` (full size).
- Results: each run writes `test/load/last-run-<workers>w.json`. The runs below are committed.
- CI: a smaller run of the same scenario sits in the integration suite,
  `test/integration/load-small.test.ts`. It uses 5 brands × 8 platforms, 3 workers, the same
  faults at higher rates, and a dead worker. So "never twice" is checked on every push.

## What it exercises

**Production code.** Everything except the platform APIs is the code that runs in
production:

- the Postgres queue (`post_targets`);
- `worker_claim_due` (`FOR UPDATE SKIP LOCKED`);
- leases and `worker_claim_expired`;
- RLS with the `gsm_worker` role;
- the `Publisher` state machine, its retry delays and its reconcile path.

**Separate processes.** Each worker is a separate `Publisher`, with its own worker id and its
own connection pool (10 connections), just as each worker process has in production. Every
worker uses the default `WORKER_CONCURRENCY=4`.

**The setup:**

| Item      | Value                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| Brands    | 50, each with 8 connected accounts                                                                            |
| Platforms | facebook, instagram, linkedin, linkedin_org, gbp, youtube, tiktok, pinterest (every approval flag `approved`) |
| Posts     | 500 (10 per brand), all scheduled for 09:00:00                                                                |
| Targets   | 4,000, all due when the run starts                                                                            |

**Fake platforms.** Each fake platform keeps its own ledger of what it accepted. The checks
read that ledger: the platform's view, not our database's.

**Injected faults:**

| Fault               | How it happens                                                                                                                                                                                            | What must happen                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Slow API            | Every call takes 30–120 ms                                                                                                                                                                                | —                                                                                          |
| Transient error     | About 5% of first attempts get a 503 before anything is sent                                                                                                                                              | Retried after 2 minutes, published once                                                    |
| Lost response       | About 2% of first attempts: the post goes live, then the connection drops (`socket hang up`)                                                                                                              | Next attempt asks the platform first (reconcile), finds the post, **does not send again**  |
| Worker dies mid-run | Before the live workers start, a dead worker claims 40 targets. It had already sent 20 of them (the platform holds them, the checkpoint says "call sent"), then died. Its leases run out after 10 minutes | Live workers reconcile: the 20 sent are recorded as published, the 20 unsent are sent once |

A fake clock moves the queue past retry delays and lease expiry, so a run takes seconds
rather than half an hour. API latency and database work run in real time.

## Results

**Machine:** 4 vCPU, 15 GB RAM, PostgreSQL 16 on the same host, Node 22. Run on 2026-12-09.

| Workers × concurrency | First pass (all due targets attempted) | Total incl. retries | Targets/s | Time to platform, p50 / p95 / max | Platform calls | 503s | Lost responses | Reconciles |
| --------------------- | -------------------------------------- | ------------------- | --------- | --------------------------------- | -------------- | ---- | -------------- | ---------- |
| 1 × 4                 | 109.2 s                                | 117.5 s             | 34.0      | 54.4 / 103.5 / 109.2 s            | 4,192          | 212  | 79             | 119        |
| 2 × 4                 | 54.5 s                                 | 58.7 s              | 68.2      | 27.3 / 51.9 / 54.5 s              | 4,167          | 187  | 82             | 122        |
| **4 × 4**             | **27.2 s**                             | **29.3 s**          | **136.7** | **13.7 / 25.8 / 27.2 s**          | 4,173          | 193  | 66             | 106        |
| 8 × 4                 | 13.8 s                                 | 15.0 s              | 267.2     | 6.9 / 13.1 / 13.8 s               | 4,162          | 182  | 79             | 119        |

**What the columns mean:**

- **Platform calls.** 4,000, plus the retried 503s, minus the dead worker's 20 sent posts.
- **Reconciles.** The lost responses, plus the dead worker's 40 claimed targets.
- **Time to platform.** Wall time from "all due" until the fake platform accepted the post.
  It counts only posts sent in the first pass, so it excludes posts deliberately delayed by
  a retry or a lease.

**Checks in every run (all four):**

| Check                                                            | Result           |
| ---------------------------------------------------------------- | ---------------- |
| Targets `published`                                              | 4,000 / 4,000    |
| Targets the platform holds more than one post for (double posts) | 0                |
| Targets the platform holds no post for (dropped)                 | 0                |
| Stored `remote_id` different from the platform's id              | 0                |
| `remote_id` stored on two targets                                | 0                |
| Posts not `published`                                            | 0                |
| `post.publish` audit rows                                        | 4,000 (one each) |

## Reading the numbers

**Throughput formula.** Throughput is about `workers × WORKER_CONCURRENCY ÷ (API latency +
about 45 ms of database work per target)`.

- With one worker, 4 in flight at about 75 ms average latency would give 53/s. The measured
  rate was 34/s; the difference is the claim, the checkpoint writes, the audit row and the
  post status refresh.
- Doubling the workers doubled the throughput up to 8. Postgres was not the bottleneck at 8
  workers (80 pooled connections). The limit there is `max_connections` (100 by default),
  not CPU.

**Real APIs are slower than the fakes.**

- Images and text take 1–3 s.
- Videos take 30 s to several minutes: chunked upload, then the platform processes the
  video.
- With the production setup (1 worker × 4) and an average of 2 s per call, 4,000 targets
  take about 4,000 × 2 ÷ 4 ≈ 33 minutes. 500 single-platform posts take about 4 minutes.
  Both are far inside the 6-hour "missed" window. But a post due at 09:00 can go out at
  09:30 if all 4,000 are due at once.

**To go faster** (RUNBOOK: "Posts going out late"):

- Raise `WORKER_CONCURRENCY`. Keep it at most 8 per process with the default pool of 10.
- Or run more worker containers: `docker compose up -d --scale worker=N`. Leases and
  `SKIP LOCKED` make that safe; this test is the evidence.
- Each worker process uses up to 10 Postgres connections. Keep
  `workers × 10 + app pool + 10` under `max_connections`.
- Platform rate limits come before our limits. A 429 is retried after the platform's
  `Retry-After`, never resent blindly.

**Why there are never two posts.**

- `worker_claim_due` hands each due target to exactly one worker (`SKIP LOCKED`).
- Every write is conditional on `lease_owner`. A worker that lost its lease cannot record
  anything, and stops (`LeaseLost`).
- Before the irreversible call, the adapter stores a checkpoint. After a crash or a lost
  response, the next worker asks the platform (`reconcile`) instead of sending again. If the
  platform cannot say, the target goes to `needs_review` rather than risking a duplicate.
  Details: [design/scheduler.md](design/scheduler.md).

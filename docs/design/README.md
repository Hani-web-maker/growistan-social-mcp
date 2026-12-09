# Design notes

One note per component. Each cites the official docs it relies on; facts not yet confirmed
against live docs are marked `VERIFY` in code and listed in [../VERIFY.md](../VERIFY.md).

| Note                                   | Component                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [architecture.md](architecture.md)     | Processes, data flow, deviations from the original plan                                              |
| [security.md](security.md)             | Threat model and controls                                                                            |
| [mcp-auth.md](mcp-auth.md)             | OAuth 2.1 authorization server for Claude, `/mcp` transport                                          |
| [data-model.md](data-model.md)         | Tables, tenant isolation, audit log                                                                  |
| [scheduler.md](scheduler.md)           | Postgres queue, exactly-once publishing, retries, reconcile                                          |
| [policy.md](policy.md)                 | Autonomy levels, caps, approvals, kill switches                                                      |
| [rules.md](rules.md)                   | Platform rules engine and validation                                                                 |
| [media.md](media.md)                   | Import (URL/Drive/base64), SSRF guard, renditions, storage                                           |
| [video.md](video.md)                   | Video conversion, sandbox, rendition jobs, video uploads                                             |
| [studio.md](studio.md)                 | make_video, render_graphic, Drive folder import, music rules                                         |
| [metrics-delete.md](metrics-delete.md) | Metrics windows, deleting posts, token-expiry warnings                                               |
| [backups.md](backups.md)               | Encrypted backups, media sync, restore drill, secret scrub                                           |
| [verify-2026-12.md](verify-2026-12.md) | VERIFY facts checked against live docs: corrections, sources                                         |
| [access.md](access.md)                 | Platform API approval levels; going live by config only                                              |
| [adapters.md](adapters.md)             | Facebook, Instagram, LinkedIn adapters; error classes                                                |
| [platforms.md](platforms.md)           | LinkedIn Pages, Business Profile, YouTube, TikTok, Pinterest, Threads, X: connect, refresh, adapters |
| [tool-design.md](tool-design.md)       | MCP tool surface and conventions                                                                     |
| [team.md](team.md)                     | Team roles: owner, manager, viewer; sign-in; enforcement                                             |
| [manager.md](manager.md)               | Calendar, analytics, approval email, comment and review inbox                                        |
| [agency.md](agency.md)                 | Onboarding, monthly report PDF and its signed link, /ready, /metrics, daily ops email, load          |

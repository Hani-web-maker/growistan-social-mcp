# Milestone C platforms: connect, refresh, adapters

LinkedIn company pages, Google Business Profile, YouTube, TikTok, Pinterest, Threads and X
(behind `X_ENABLED`). Each platform follows the adapter contract in
[adapters.md](adapters.md). Each is gated by an approval flag ([access.md](access.md)), and
each has sourced rules in `src/rules/platforms.ts` ([rules.md](rules.md)). Facts were
checked against the official docs on 2026-12-08/09. Values the docs do not state are listed
in [../VERIFY.md](../VERIFY.md) with a reason.

## Connect: one generic OAuth flow

`src/connect/oauth.ts` defines `OAuthProvider`, and `src/connect/providers.ts` implements it
once per platform. The routes in `src/http/connect-routes.ts` drive every provider the same way:

1. `GET /connect/:token` (single-use link, 24 h). The server stores the brand, the link and,
   for PKCE providers, a fresh verifier in server-side state. It then redirects to the
   provider's authorize URL with `redirect_uri = <base>/connect/oauth/<platform>/callback`.
2. `GET /connect/oauth/:platform/callback`. The state is single use and must belong to this
   platform. The server exchanges the code, then lists the accounts the person can connect.
   - **No accounts:** a 400 page that says what to fix.
   - **One account:** it is connected at once.
   - **Several accounts** (pages, locations, boards): the tokens and the list are sealed with
     AES-256-GCM (AAD `oauth_select:<link id>`) into a second single-use state, and the person
     ticks which ones to connect. Tokens never reach the browser.
3. `POST /connect/oauth/select` connects the chosen accounts in one transaction. That
   transaction also consumes the link and writes `account.connect` to the audit log.

Every account chosen in one sign-in gets the same `meta.grant` (a random UUID), because those
accounts share one token pair.

| Platform     | Authorize / token                                                                                          | PKCE          | Accounts listed                                                     | Scopes                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| gbp          | Google (`GoogleClient`), offline                                                                           | yes           | every location of every account (`accounts.list`, `locations.list`) | `business.manage`                                                                        |
| youtube      | Google, offline                                                                                            | yes           | `channels?mine=true`                                                | `youtube.upload`, `youtube.force-ssl` (`videos.delete` does not accept `youtube.upload`) |
| tiktok       | `tiktok.com/v2/auth/authorize/` → `open.tiktokapis.com/v2/oauth/token/`                                    | no (web flow) | the user (`user/info`)                                              | `user.info.basic,video.publish,video.upload,video.list`                                  |
| linkedin_org | `linkedin.com/oauth/v2/*` (separate app: `LINKEDIN_ORG_CLIENT_*`)                                          | no            | pages where the person is ADMINISTRATOR or CONTENT_ADMINISTRATOR    | `rw_organization_admin w_organization_social r_organization_social`                      |
| pinterest    | `pinterest.com/oauth/` → `api.pinterest.com/v5/oauth/token` (Basic auth, `continuous_refresh=true`)        | no            | every board (paged by `bookmark`)                                   | `boards:read,pins:read,pins:write,user_accounts:read`                                    |
| threads      | `threads.com/oauth/authorize` → `graph.threads.com/oauth/access_token`, then `th_exchange_token` (60 days) | no            | the user (`/me`)                                                    | `threads_basic,threads_content_publish,threads_manage_insights,threads_delete`           |
| x            | `x.com/i/oauth2/authorize` → `api.x.com/2/oauth2/token` (Basic auth)                                       | yes (S256)    | the user (`/2/users/me`)                                            | `tweet.read tweet.write users.read offline.access media.write`                           |

## Tokens: refresh under a grant lock

`accessToken()` refreshes when the access token expires within the provider's
`refreshBeforeMs`. That is 5 minutes by default; Threads uses 7 days, because its 60-day
token can only be refreshed once it is at least 24 h old. The refresh runs in
`refreshShared()`:

- It locks every account row of the grant (`FOR UPDATE`, ordered by id). If another worker
  refreshed while this one waited, it uses that worker's token, so one refresh serves the
  whole grant. The integration test proves exactly one refresh for two concurrent workers.
- It seals the new access and refresh tokens per row: the AAD is the account id, so a
  ciphertext cannot be swapped between rows. Platforms that rotate the refresh token (TikTok,
  Pinterest, X) therefore keep every board or location working.
- A permanent refusal (`invalid_grant`, 400/401/403) marks every row of the grant
  `needs_reconnect` and throws `auth`. A transient failure (5xx, network) leaves the rows
  alone and is retried.

Daily maintenance (`worker/maintenance.ts`) calls `renewIfAging()` for self-refreshing
platforms. It refreshes when the access token is due, or when the refresh token is within
14 days of lapsing (Pinterest: continuous 60-day tokens; TikTok: 180 days). A quiet account
therefore never loses access, and a 2-hour X token is never reported as "expired".

LinkedIn company pages refresh only when LinkedIn issued a refresh token. Otherwise the page
is reconnected before day 60, like LinkedIn members.

## Adapters

Every adapter saves `publish_call_at` before the one call that makes a post public. It saves
the platform id right after that call, and settles a crash in between with `reconcile`.
A 2xx reply without an id is treated as unclear (`retryable` → reconcile), never stored as
`"undefined"` (`idOf`).

| Adapter           | Publish                                                                                                                                                                    | Reconcile after a crash                                                              | Delete                   | Metrics                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------ | -------------------------------------------------------------- |
| `linkedin-org.ts` | Posts API with the organization URN as author (inherits the member adapter: images, multi-image, video, first comment as the page)                                         | lists the page's posts (`q=author`), matches commentary and time                     | yes                      | `organizationalEntityShareStatistics` (shares / ugcPosts list) |
| `gbp.ts`          | `localPosts.create`: STANDARD update, one PHOTO, call-to-action button from `link` (`LEARN_MORE` default; `CALL` needs no link); `REJECTED` → invalid                      | lists the location's posts, matches summary and time                                 | yes (same location only) | none: the API has no per-post metrics                          |
| `youtube.ts`      | resumable upload (8 MiB chunks, multiple of 256 KiB); the session URL is checkpointed; status probe `bytes */N` resumes from the byte YouTube has; sessions > 24 h restart | probes the session: finished → published; incomplete → nothing is live               | yes                      | `videos?part=statistics`                                       |
| `tiktok.ts`       | `creator_info` (allowed privacy, max duration) → init FILE_UPLOAD → chunk PUTs (checkpointed per chunk) → status poll (`defer` 30 s, 2 h limit)                            | `publish_id` status; an incomplete upload never posts                                | no API (`not_supported`) | `video/query`                                                  |
| `pinterest.ts`    | images by URL (`image_url`, `multiple_image_urls` 2–5); video: register → streamed multipart upload → status poll → pin                                                    | lists the board's pins, matches description and time                                 | yes                      | pin analytics (production only)                                |
| `threads.ts`      | container (TEXT/IMAGE/VIDEO, or carousel children checkpointed one by one) → status FINISHED (`defer`) → `threads_publish`                                                 | lists the profile's recent posts                                                     | yes (`threads_delete`)   | insights                                                       |
| `x.ts`            | v2 media upload (initialize / append 4 MB segments / finalize / STATUS), checkpointed per item and segment → `POST /2/tweets`                                              | lists the user's recent posts; links compared without URLs (X shortens them to t.co) | yes                      | `public_metrics`                                               |

Per-target options reach the adapters through `PublishContent`:

- `privacy`: TikTok requires it, with no default, and it is checked against the creator's
  options. YouTube takes public, unlisted or private.
- `interactions`: TikTok, all off unless set.
- `call_to_action`: Business Profile.

Validation (`rules/validate.ts`) refuses an option sent to a platform that has none.

TikTok's content sharing guidelines are honoured as follows:

- privacy is chosen per post;
- interactions are off by default;
- the creator's maximum duration is checked before upload;
- nothing is added to the brand's video on the way;
- the approval page names the account, shows the settings, and shows the Music Usage
  Confirmation.

Until the audit, the adapter forces `SELF_ONLY`.

## Approval gates (config only)

`GATES` in `src/rules/access.ts`: `pending` → `awaiting_api_approval`, `development` → works
within the platform's limits for unreviewed apps (`access_notice`), `approved` → live. X is
`X_ENABLED=true|false`. `test/integration/go-live.test.ts` flips only the environment for
every gated platform.

| Platform         | Flag (default)                     | Until approved                                                                    |
| ---------------- | ---------------------------------- | --------------------------------------------------------------------------------- |
| LinkedIn Pages   | `LINKEDIN_CMA_ACCESS` (pending)    | Development tier: 500 calls per app and 100 per member a day                      |
| Business Profile | `GBP_API_ACCESS` (pending)         | Google allows 0 requests per minute until the project is approved (300 QPM after) |
| YouTube          | `YOUTUBE_API_AUDIT` (development)  | default quota: 100 uploads a day per project, 10,000 other units                  |
| TikTok           | `TIKTOK_AUDIT` (pending)           | private posts only, at most 5 creators a day                                      |
| Pinterest        | `PINTEREST_ACCESS` (pending)       | Trial access: the sandbox host, no analytics                                      |
| Threads          | `THREADS_APP_REVIEW` (development) | only Threads testers of the app                                                   |
| X                | `X_ENABLED` (false)                | off                                                                               |

## Sources

- TikTok: https://developers.tiktok.com/doc/content-posting-api-reference-direct-post ,
  https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide ,
  https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status ,
  https://developers.tiktok.com/doc/oauth-user-access-token-management ,
  https://developers.tiktok.com/doc/content-sharing-guidelines. The access token lasts 2 h;
  the refresh token lasts 180 days and is rotated. Chunks are 5–64 MB (final chunk up to
  128 MB), and files under 5 MB go whole. Init allows 6 requests a minute per token.
  The upload URL is valid for 1 h.
- YouTube: https://developers.google.com/youtube/v3/docs/videos/insert ,
  https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol ,
  https://developers.google.com/youtube/v3/docs/videos ("Videos uploaded from unverified API
  projects are not restricted to private viewing mode"),
  https://developers.google.com/youtube/v3/determine_quota_cost (100 uploads a day).
- Business Profile: https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts ,
  https://developers.google.com/my-business/content/posts-data ,
  https://developers.google.com/my-business/content/prereqs (0 QPM until approved; 300 QPM).
- Pinterest: OpenAPI description v5.32,
  https://github.com/pinterest/api-description/blob/main/v5/openapi.yaml. It gives
  PinCreate limits, the media register/upload/status flow, continuous 60-day refresh
  tokens, and the sandbox server; analytics are marked `x-sandbox: disabled`.
  developers.pinterest.com could not be fetched while building, so the spec is the source.
- Threads: https://developers.facebook.com/docs/threads/posts ,
  https://developers.facebook.com/docs/threads/overview (limits),
  https://developers.facebook.com/docs/threads/get-started/long-lived-tokens ,
  https://developers.facebook.com/docs/threads/troubleshooting (container status),
  https://developers.facebook.com/docs/threads/posts/delete-posts ,
  https://developers.facebook.com/docs/threads/insights.
- X: https://docs.x.com/x-api/posts/create-post ,
  https://docs.x.com/x-api/media/quickstart/media-upload-chunked ,
  https://docs.x.com/x-api/media/introduction ,
  https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/user-access-token.
- LinkedIn Pages: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-access-control-by-role ,
  https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/share-statistics ,
  https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access.

## Not done here, on purpose

- Business Profile events, offers and video: only STANDARD photo updates are posted.
- YouTube custom thumbnails need a verified channel, so they are not uploaded. Comments are
  not posted either (another scope).
- Replies, quote posts and threads of posts on X and Threads; reply moderation is part of the
  inbox in Milestone D.
- TikTok photo posts.

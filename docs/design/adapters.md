# Platform adapters

Interface: `publish`, `reconcile`, optional `delete`, `checkHealth` (`src/adapters/types.ts`).
Contract tests: `test/unit/adapters.test.ts`, `test/integration/demo-path.test.ts`.

- **Facebook Page** (Graph API, `META_GRAPH_VERSION`): text/link → `/{page}/feed`; one photo →
  `/{page}/photos` (multipart, `caption`); several → unpublished photo uploads (checkpointed) then
  `/feed` with `attached_media`. Permalink via `permalink_url`; first comment via `/comments`.
  https://developers.facebook.com/docs/pages-api/posts
- **Instagram** (Instagram API with Facebook Login): container (`image_url` from our public
  bucket) → poll `status_code` → quota check (`content_publishing_limit`) → `media_publish`;
  carousels via child containers. https://developers.facebook.com/docs/instagram-platform/content-publishing/
- **LinkedIn personal** (Posts API, `LinkedIn-Version` header, Rest.li 2.0): image
  `initializeUpload` → PUT → `/rest/posts` with little-text commentary; URN from `x-restli-id`.
  https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
- Error classification: Graph codes 190/102 auth; 10, 200–299 permission; 4/17/32/613 rate
  limit; 9007 defer; HTTP fallbacks. LinkedIn by HTTP status; a retired version reports the
  `LINKEDIN_API_VERSION` fix. Tokens always in the `Authorization` header, never in URLs.

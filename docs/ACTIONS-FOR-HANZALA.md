# Actions only the owner can do

Everything in this file needs a human with the right account, a card, an ID
document or a legal signature. The code for every item is already built and
tested against fixtures. When an item is done, the matching platform goes live
by **changing configuration only** (see "How a platform goes live" at the end).

Rules that never change:

- Never paste an **App Secret, client secret, API key or private key** into a
  chat, an email, a GitHub issue or a PR. Secrets go only into the server's
  `.env` (via `ssh`) or into GitHub → Settings → Secrets → Actions.
- Use the **agency's own** business accounts for every developer app. Client
  brands are connected later through the connect links; they never share passwords.
- If a review form asks for a screencast, record it on the **staging/test brand
  "Growistan Ventures"**, never on a client's account.

For the whole day in one ordered list (with the pre-steps you can start before the server
exists), use [GO-LIVE-DAY.md](GO-LIVE-DAY.md); this file stays the reference per platform.

Order: do section 0 first (it unblocks the server), then file every approval in
section 1 on the same day, because reviews run in parallel and take 1–4 weeks.

---

## 0. Server and accounts (unblocks deploy) — about 1 hour

- [ ] **Buy the VPS**: Hetzner Cloud → CX33, Ubuntu 24.04, location Falkenstein or
      Helsinki, add your SSH public key. Note the IPv4 address.
- [ ] **DNS** (at your domain registrar for growistan.com): create `A` records
      `social.growistan.com` → VPS IP and `media.growistan.com` → VPS IP. TTL 300.
- [ ] **Google Cloud OAuth client** (sign-in + Drive):
      https://console.cloud.google.com → new project `growistan-social` →
      APIs & Services → OAuth consent screen (External, app name "Growistan Social",
      support email `growistanventure@gmail.com`) → Credentials → Create OAuth client ID →
      Web application → Authorized redirect URIs:
      `https://social.growistan.com/auth/google/callback` and
      `https://social.growistan.com/connect/google/callback`.
      Enable **Google Drive API**. Put client ID/secret into `.env` on the server only.
- [ ] **SMTP** for approval links and ops emails: create an app password or a
      transactional mail account (e.g. Google Workspace SMTP relay, Postmark,
      Brevo). Put `SMTP_URL` and `MAIL_FROM` into `.env`.
- [ ] **Off-site backup bucket**: create an S3-compatible bucket at a second
      provider (Hetzner Object Storage in another region, Backblaze B2, or
      Cloudflare R2). Create a key limited to that bucket. Put
      `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`,
      `BACKUP_S3_SECRET_ACCESS_KEY` into `.env`, then `docker compose up -d backup`.
      `install.sh` generates `BACKUP_PASSPHRASE`: **copy it from `.env` into your password
      manager** (`grep ^BACKUP_PASSPHRASE= .env`); without it the backups cannot be restored.
      Afterwards run the drill once: `docker compose run --rm --entrypoint restore.sh backup drill`.
- [ ] **GitHub deploy secrets** (repo → Settings → Secrets and variables → Actions):
      `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` (a dedicated deploy key, not your
      personal key), `VPS_KNOWN_HOSTS` (output of `ssh-keyscan <VPS IP>`).
- [ ] **Protect `main`** (repo → Settings → Branches → Add rule for `main`):
      require a pull request, require status checks "Typecheck, lint, format,
      tests, coverage", "Secret scan (gitleaks)", "Docker build + full-stack
      smoke test", "Dependency audit (pnpm audit)", "CodeQL (JavaScript/TypeScript)";
      block force pushes. (Issue #25.)
- [ ] Run the installer on the VPS (see `docs/SETUP.md` §5) and connect Claude
      (see `docs/CONNECT-TO-CLAUDE.md`).

---

## 1. Platform approvals — file all of these on day one

Status today for every platform below: the adapter is complete, contract-tested
with recorded fixtures, and returns the typed status `awaiting_api_approval`
with a link to its GitHub issue until the approval is recorded in `.env`.

### 1.1 Meta App Review — Facebook Pages + Instagram (issue #1)

Without it only people with a role on the Meta app can connect. Client Pages
need **Advanced Access**.

Sources: https://developers.facebook.com/docs/resp-plat-initiatives/individual-processes/app-review ,
https://developers.facebook.com/docs/development/release/business-verification ,
https://developers.facebook.com/docs/permissions

- [ ] Finish the Development-mode app per `docs/setup/META-APP.md` and post one
      test photo end to end on "Growistan Ventures" (Meta requires at least one
      successful API call per permission before you can request it).
- [ ] **Business Verification**: business.facebook.com → Business settings →
      Security Center → Start verification. Have ready: registered business
      name, address, phone, a utility bill or bank statement or registration
      certificate (NTN / SECP certificate works in Pakistan), and a website on
      `growistan.com` that shows the same business name.
- [ ] App Dashboard → **Settings → Basic**: Privacy Policy URL
      `https://social.growistan.com/legal/privacy`, Terms URL
      `https://social.growistan.com/legal/terms`,
      User data deletion → "Data deletion instructions URL"
      `https://social.growistan.com/legal/data-deletion` (the server serves this
      page), app icon 1024×1024, category "Business and pages".
- [ ] App Dashboard → **App Review → Requests** → request Advanced Access for:
      `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`,
      `pages_manage_engagement`, `pages_read_user_content`, `read_insights`,
      `business_management`, `instagram_basic`, `instagram_content_publish`,
      `instagram_manage_comments`, `instagram_manage_insights`, `instagram_manage_contents` (deleting posts).
- [ ] For **each** permission write the use-case text (copy from
      `docs/setup/APP-REVIEW-TEXT.md` §Meta) and attach a **screencast**
      (record once, reuse): Claude → "connect Facebook" link → Meta login →
      choose Page → back to our success page → Claude schedules a post →
      the post appears on the Page → Claude lists comments and replies → Claude hides a spam comment →
      Claude shows insights. Show the permission dialog clearly. English
      captions on screen.
- [ ] Give the reviewer a **test user**: Meta asks for login credentials of a
      test Facebook account that is admin of a test Page; create a fresh
      account for this, never your personal one.
- [ ] Submit. Typical review: 2–10 business days. If rejected, the rejection
      lists the permission and reason; fix the video/text and resubmit.
- [ ] When approved: App Dashboard → switch the app to **Live** mode. Then on
      the server: `META_APP_REVIEW=approved` in `.env` and `./deploy/update.sh`.

### 1.2 Threads API (issue #28)

Threads has its own app ID and secret (separate from the Facebook app's).
Sources: https://developers.facebook.com/docs/threads/get-started ,
https://developers.facebook.com/docs/threads/get-started/get-access-tokens-and-permissions ,
https://developers.facebook.com/docs/threads/posts/delete-posts

- [ ] App Dashboard → **Create app** → use case **"Access the Threads API"** (Meta may
      offer adding it to the existing app; either works).
- [ ] Use case → Permissions: add `threads_basic`, `threads_content_publish`,
      `threads_manage_insights`, `threads_delete`, `threads_read_replies` and
      `threads_manage_replies`. These are the six the server asks for (the last two read,
      hide and answer replies for the comment inbox).
- [ ] Use case → Settings: **Redirect callback URL**
      `https://social.growistan.com/connect/oauth/threads/callback`; also fill the
      uninstall and delete callback URLs with `https://social.growistan.com/legal/data-deletion`.
- [ ] Copy the **Threads app ID** and **Threads app secret** (Use case → Settings) into
      `.env` as `THREADS_APP_ID` and `THREADS_APP_SECRET`. `./deploy/update.sh`.
- [ ] App roles → Roles → **Threads testers**: add the Growistan Threads profile and each
      client profile you want to try before review; accept the invite in the Threads app
      (Settings → Account → Website permissions → Invites). The default
      `THREADS_APP_REVIEW=development` lets testers connect and post.
- [ ] App Review for the six permissions with a screencast of the connect link, a post
      made through Claude, Claude listing and answering a reply, hiding one, and deleting the post. Business Verification from 1.1 is reused.
- [ ] When approved: `THREADS_APP_REVIEW=approved`.

### 1.3 Google Business Profile API (issue #3)

Google allows **0 requests per minute** until it approves the Cloud project; 300 QPM
means approved. Sources: https://developers.google.com/my-business/content/prereqs ,
https://developers.google.com/my-business/content/basic-setup

- [ ] Use the same Google Cloud project as section 0 (the server reuses
      `GOOGLE_CLIENT_ID/SECRET`).
- [ ] The business needs a **verified** Business Profile, active for 60+ days, with a
      website (Google's prerequisites page), and `growistanventure@gmail.com` as an Owner
      or Manager on it.
- [ ] Open the **GBP API contact form** https://support.google.com/business/contact/api_default
      → **"Application for Basic API Access"**: company Growistan Ventures, website, the
      Cloud **project number** (Console → Dashboard → Project info), the contact email that
      owns the project, use case "Agency tool that publishes updates (What's new posts) for
      locations our clients have made us Manager of".
- [ ] Wait for Google's answer. Check Console → APIs & Services → **My Business Account
      Management API → Quotas**: 300 QPM = approved.
- [ ] Enable in the project: **My Business Account Management API**, **My Business Business
      Information API**, **Google My Business API** (v4: local posts).
- [ ] OAuth client (section 0) → add redirect URI
      `https://social.growistan.com/connect/oauth/gbp/callback`; consent screen → add scope
      `https://www.googleapis.com/auth/business.manage`.
- [ ] When approved: `GBP_API_ACCESS=approved` (`development` lets you test the connect
      flow before approval; posting needs the quota).

### 1.4 YouTube Data API — quota and audit (issue #5)

Uploads have their own default quota: **100 uploads a day per project**; other calls share
10,000 units a day. The 2026 `videos` reference says videos uploaded from unverified API
projects are **not** restricted to private any more, so uploads are public (or what
`per_platform.youtube.privacy` says) from day one.
Sources: https://developers.google.com/youtube/v3/docs/videos ,
https://developers.google.com/youtube/v3/determine_quota_cost ,
https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits

- [ ] Same Google Cloud project: enable **YouTube Data API v3**. Consent screen → add scopes
      `https://www.googleapis.com/auth/youtube.upload` and
      `https://www.googleapis.com/auth/youtube.force-ssl` (reads the channel and statistics,
      and deletes videos).
- [ ] OAuth client → add redirect URI
      `https://social.growistan.com/connect/oauth/youtube/callback`.
- [ ] **OAuth app verification** (Console → OAuth consent screen → Publish app → Prepare for
      verification): the YouTube scopes are _sensitive_; Google asks for a demo video, the
      privacy policy and domain verification of `growistan.com` in Search Console. Until
      verified, only test users listed on the consent screen can connect.
- [ ] When more than 100 uploads a day are needed: **YouTube API Services audit and quota
      extension** form https://support.google.com/youtube/contact/yt_api_form, use case
      "tools that help users upload videos", with a screencast and the privacy policy.
- [ ] `YOUTUBE_API_AUDIT` is `development` by default (works within the default quota). Set
      `YOUTUBE_API_AUDIT=approved` once the audit passes.

### 1.5 TikTok — Login Kit + Content Posting API audit (issue #2)

Until the audit: every post is **private (SELF_ONLY)** and at most **5 accounts** can post
in 24 h (the server forces private while `TIKTOK_AUDIT` is not `approved`).
Sources: https://developers.tiktok.com/doc/content-posting-api-get-started ,
https://developers.tiktok.com/doc/content-posting-api-reference-direct-post ,
https://developers.tiktok.com/doc/content-sharing-guidelines

- [ ] https://developers.tiktok.com → Manage apps → **Connect an app** (organization
      Growistan Ventures).
- [ ] App details: icon, name "Growistan Social", category Business, description, Terms
      `https://social.growistan.com/legal/terms`, Privacy
      `https://social.growistan.com/legal/privacy`, platform **Web**, website
      `https://social.growistan.com`. (Videos are uploaded as files, so no URL-prefix
      verification is needed.)
- [ ] Products: **Login Kit** and **Content Posting API** with **Direct Post** on. Scopes:
      `user.info.basic`, `video.publish`, `video.upload`, `video.list`.
- [ ] Login Kit → redirect URI `https://social.growistan.com/connect/oauth/tiktok/callback`.
- [ ] Copy the **Client key** and **Client secret** into `.env` as `TIKTOK_CLIENT_KEY` and
      `TIKTOK_CLIENT_SECRET`, then `TIKTOK_AUDIT=development` and `./deploy/update.sh`.
- [ ] Submit for **app review**, then the **Content Posting API audit** (form linked from
      the product page). For the screencast, show what the server really does:
  - the brand chooses who can see each post (`per_platform.tiktok.privacy`; there is no
    default, and the server checks it against the options TikTok returns for that creator);
  - comments, duets and stitches stay off unless the brand turns them on;
  - the creator's maximum video length is checked before upload;
  - the approval page names the TikTok account, shows privacy and interactions, and shows
    the Music Usage Confirmation and "may take a few minutes" notice;
  - nothing is added to the brand's video by the server on the way to TikTok.
- [ ] When the audit passes: `TIKTOK_AUDIT=approved`.

### 1.6 LinkedIn Community Management API — company pages (issue #4)

Must be a **new** LinkedIn developer app with no other products. Development tier first
(500 calls per app and 100 per member a day), then Standard tier with a screencast.
Sources: https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review ,
https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access ,
https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-overview

- [ ] https://www.linkedin.com/developers/apps → **Create app** "Growistan Social Pages",
      LinkedIn Page = the Growistan Ventures company page, privacy policy URL, logo. Verify
      the app from the company page (a Page admin approves the verification link).
- [ ] Products → request **Community Management API** → Development tier form: legal company
      name, website on a verified domain, business email on that domain (not gmail), use case
      "Page management: publish posts and read post statistics for organizations that made
      us an admin".
- [ ] When Development tier is granted: Auth → redirect URL
      `https://social.growistan.com/connect/oauth/linkedin_org/callback`. The server asks for
      `rw_organization_admin`, `w_organization_social`, `r_organization_social`. Put the new
      client ID/secret in `.env` as `LINKEDIN_ORG_CLIENT_ID` / `LINKEDIN_ORG_CLIENT_SECRET`,
      `LINKEDIN_CMA_ACCESS=development`, `./deploy/update.sh`.
- [ ] Use it on the Growistan page for a few days.
- [ ] Products → Community Management API → **Standard tier access request** with a
      screencast of connect, choosing the page, text/image/video posts and statistics.
- [ ] When Standard is granted: `LINKEDIN_CMA_ACCESS=approved`.

### 1.7 Pinterest — Trial → Standard access (issue #29)

Trial access writes to Pinterest's **sandbox** (`api-sandbox.pinterest.com`): pins are not
on the public board and there are no analytics. Standard access posts for real.
Source: https://github.com/pinterest/api-description (v5 OpenAPI: sandbox server, scopes)

- [ ] Convert the Growistan Pinterest account to a **business account**.
- [ ] https://developers.pinterest.com/apps → **Connect app** → company, website, privacy
      policy, use case "schedule pins for business clients". Trial access follows review.
- [ ] Redirect URI `https://social.growistan.com/connect/oauth/pinterest/callback`. The
      server asks for `boards:read`, `pins:read`, `pins:write`, `user_accounts:read`.
- [ ] Copy the **App ID** and **App secret key** into `.env` as `PINTEREST_APP_ID` and
      `PINTEREST_APP_SECRET`, `PINTEREST_ACCESS=development`, `./deploy/update.sh`.
- [ ] Connect the Growistan account (pick boards) and post a test pin (it lands in the
      sandbox).
- [ ] App → **Upgrade to Standard** → video of the real integration: the connect link,
      picking a board, Claude creating the pin, and the API reply. No mock-ups.
- [ ] When Standard is granted: `PINTEREST_ACCESS=approved` (the server then uses
      `api.pinterest.com` and turns on analytics).

### 1.8 X (optional — off by default, issue #14)

Paid API. Only if a client pays for it. The server keeps X posts to 280 characters and videos
to 140 seconds, which every X account can post (longer needs a paid X subscription; see
docs/VERIFY.md).
Source: https://docs.x.com/x-api/getting-started/about-x-api

- [ ] developer.x.com → a paid plan that allows posting and media upload.
- [ ] Project + app → User authentication settings: OAuth 2.0, type **Web App**, callback
      `https://social.growistan.com/connect/oauth/x/callback`. The server asks for
      `tweet.read tweet.write users.read offline.access media.write`.
- [ ] `.env`: `X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_ENABLED=true`; `./deploy/update.sh`.

---

## 2. Legal pages (needed by every review above)

The server serves all three pages, so every review form can use these URLs:

- Privacy policy: `https://social.growistan.com/legal/privacy`
- Terms: `https://social.growistan.com/legal/terms`
- Data deletion instructions: `https://social.growistan.com/legal/data-deletion`

- [ ] Set `LEGAL_CONTACT_EMAIL` in `.env` to an address on `growistan.com` that you read
      (the pages tell people to write there to have their data deleted), and
      `LEGAL_ENTITY_NAME` if the registered name differs from "Growistan Ventures".
      `./deploy/update.sh`.
- [ ] Read the three pages once. They describe what the code does (what is stored, for how
      long, how deletion works); have them checked by a lawyer if a client asks. The text is
      in `src/http/legal-routes.ts`.
- [ ] When someone asks for deletion, run the RUNBOOK row "Delete data on request" within
      30 days and reply to them.

## 3. Studio: logos and music (per brand, about 10 minutes each)

- [ ] **Logo.** Put each brand's logo (a transparent PNG is best) in its Drive or at a public
      https link and ask Claude: "upload_brand_asset kind=logo for <brand> from <file>". Videos
      get a watermark and graphics get the logo only once a logo is uploaded.
- [ ] **Music.** Only use music you hold a licence for (e.g. a paid Artlist/Epidemic Sound
      plan, or tracks you commissioned). For each track ask Claude to
      `upload_brand_asset kind=music` with the licence note: who licensed it, which plan, the
      order or invoice number, and the expiry date if the plan ends. `make_video` refuses music
      with no licence note, an expired one, or a retired track. When a plan ends, ask Claude to
      `retire_brand_asset` those tracks.
- [ ] Videos without music are fine: they get the clips' own sound, or silence.

---

## 4. Approval and reply emails (about 10 minutes)

Approval links (posts, policy changes, drafted replies) are emailed to the brand's owners and
managers. Without SMTP they are only shown to Claude, which passes them on in chat.

- [ ] Pick an SMTP sender for `growistan.com` (Google Workspace SMTP relay, Zoho, Brevo,
      Postmark…). Add its SPF and DKIM DNS records so mail does not land in spam.
- [ ] `.env`: `SMTP_URL=smtps://user:password@smtp.example.com:465`,
      `MAIL_FROM=Growistan Social <social@growistan.com>`; `./deploy/update.sh`.
- [ ] Ask Claude to create a test post for "Growistan Ventures" and check the email arrives
      on your phone; open the link, sign in with Google, approve.

## 5. Replies to comments and reviews

- [ ] Decide per brand who may answer without a human. Default `can_reply_comments` and
      `can_reply_reviews` are `off`: every reply is drafted for approval. Negative, legal and
      sensitive comments and 1–2 star reviews are always drafted, whatever the setting.
      To let Claude answer simple positive comments for a brand: "set can_reply_comments to
      positive_only for <brand>" (needs your approval link).
- [ ] Accounts connected before this release lack the Threads reply permissions: open a new
      `get_connect_link` for each Threads account after the Threads review (section 1.2).
- [ ] YouTube comment replies use the `youtube.force-ssl` scope the connect link already asks for.
- [ ] Business Profile review replies need the API approval from section 1.3; nothing else.

## How a platform goes live (config only)

Each approval flag above is read at start-up by `src/config.ts`: `pending`, `development` or
`approved` (X: `X_ENABLED=true|false`). Until a platform's flag allows it, its adapter is
fully built and tested with recorded API replies, and every tool call that would reach the
live API returns:

```json
{
  "error": "awaiting_api_approval",
  "message": "tiktok is waiting for the platform's API approval; nothing can be sent to it yet.",
  "fix": "Save the post as a draft (when: {type:\"draft\"}) or remove tiktok. The approval checklist is https://github.com/Hani-web-maker/growistan-social-mcp/issues/2; once approved an admin sets TIKTOK_AUDIT=approved in the server .env.",
  "details": {
    "platform": "tiktok",
    "issue": "https://github.com/Hani-web-maker/growistan-social-mcp/issues/2"
  }
}
```

(X while off: `"error": "platform_disabled"`, naming `X_ENABLED=true`.)

| Platform            | Flag                  | Credentials                     | Default     |
| ------------------- | --------------------- | ------------------------------- | ----------- |
| Facebook, Instagram | `META_APP_REVIEW`     | `META_APP_ID/SECRET`            | development |
| Threads             | `THREADS_APP_REVIEW`  | `THREADS_APP_ID/SECRET`         | development |
| Business Profile    | `GBP_API_ACCESS`      | Google client (section 0)       | pending     |
| YouTube             | `YOUTUBE_API_AUDIT`   | Google client (section 0)       | development |
| TikTok              | `TIKTOK_AUDIT`        | `TIKTOK_CLIENT_KEY/SECRET`      | pending     |
| LinkedIn Pages      | `LINKEDIN_CMA_ACCESS` | `LINKEDIN_ORG_CLIENT_ID/SECRET` | pending     |
| Pinterest           | `PINTEREST_ACCESS`    | `PINTEREST_APP_ID/SECRET`       | pending     |
| X                   | `X_ENABLED`           | `X_CLIENT_ID/SECRET`            | false       |

Setting the flag (plus that platform's credentials) and running `./deploy/update.sh` is the
whole switch. `test/integration/go-live.test.ts` proves this for every platform by changing
only the environment.

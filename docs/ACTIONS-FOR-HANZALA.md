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
      `https://social.growistan.com/oauth/google/callback` and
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
      smoke test", "CodeQL"; block force pushes. (Issue #25.)
- [ ] Run the installer on the VPS (see `docs/SETUP.md` §3) and connect Claude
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
      the post appears on the Page → Claude lists comments and replies →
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

Sources: https://developers.facebook.com/docs/threads/get-started ,
https://developers.facebook.com/docs/development/create-an-app/threads-use-case

- [ ] App Dashboard → Add use case **"Access the Threads API"** to the same Meta
      app (or a separate one if Meta requires it — follow the screen).
- [ ] Add permissions `threads_basic`, `threads_content_publish`,
      `threads_manage_replies`, `threads_read_replies`, `threads_manage_insights`.
- [ ] Add redirect URI `https://social.growistan.com/connect/threads/callback`.
- [ ] Add the Growistan Threads account as a **Threads Tester** (App roles →
      Roles → Threads testers), then accept the invite in the Threads app
      (Settings → Account → Website permissions → Invites).
- [ ] App Review for the five permissions above with a screencast of the
      Threads flow (not Instagram). Business Verification from 1.1 is reused.
- [ ] When approved: `THREADS_APP_REVIEW=approved`.

### 1.3 Google Business Profile API (issue #3)

Default quota is **0 QPM** until Google approves the project; 300 QPM means approved.
Sources: https://developers.google.com/my-business/content/prereqs ,
https://developers.google.com/my-business/content/faq ,
https://developers.google.com/my-business/content/limits

- [ ] Use the same Google Cloud project as section 0.
- [ ] Make sure the business has a **verified** Google Business Profile
      and that `growistanventure@gmail.com` is an Owner or Manager on it.
      (Some developers report a 60-day-verified requirement; Google's docs do
      not state it — marked unverifiable.)
- [ ] Open the **GBP API contact form**:
      https://support.google.com/business/contact/api_default →
      choose **"Application for Basic API Access"**. Fill in: company name
      Growistan Ventures, website, the Cloud **project number** (Console →
      Dashboard → Project info), the contact email that owns the project, use
      case: "Agency tool that publishes posts, uploads photos, replies to
      reviews and reads insights for locations our clients have granted us
      Manager access to."
- [ ] Wait (Google says up to 14 days). Check Console → APIs & Services →
      **My Business Account Management API → Quotas**: 300 QPM = approved.
- [ ] Enable these APIs in the project: My Business Account Management API,
      My Business Business Information API, My Business Verifications API,
      Business Profile Performance API, My Business Notifications API,
      My Business Q&A API, My Business Place Actions API, Google My Business API
      (v4, for local posts, reviews and media).
- [ ] Add redirect URI `https://social.growistan.com/connect/gbp/callback` to the
      OAuth client, and scope `https://www.googleapis.com/auth/business.manage`
      to the consent screen.
- [ ] When approved: `GBP_API_ACCESS=approved`.

### 1.4 YouTube Data API — audit and quota (issue #5)

Default quota 10,000 units/day; one upload costs 1,600 units (so ~6 uploads/day
before an extension). Videos uploaded by **unverified** API projects created
after 28 July 2020 are locked **private** until the project passes an audit.
Sources: https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits ,
https://developers.google.com/youtube/v3/docs/videos/insert ,
https://support.google.com/youtube/contact/yt_api_form

- [ ] Same Google Cloud project: enable **YouTube Data API v3** and **YouTube
      Analytics API**. Add scopes `youtube.upload`, `youtube`, `youtube.force-ssl`,
      `yt-analytics.readonly` to the consent screen.
- [ ] Add redirect URI `https://social.growistan.com/connect/youtube/callback`.
- [ ] **OAuth app verification** (Console → OAuth consent screen → Publish app →
      Prepare for verification): `youtube` scopes are _sensitive_; Google asks
      for a demo video, privacy policy and domain verification in Search Console
      for `growistan.com`.
- [ ] **YouTube API Services audit**: fill the "Audit and Quota Extension Form"
      https://support.google.com/youtube/contact/yt_api_form. Use case
      "Account management — tools that help users upload videos and manage
      metadata". Requested quota: 100,000 units/day (justify: N brands × uploads
      per day × 1,600 + comments). Attach a screencast and the privacy policy.
- [ ] When the audit passes: `YOUTUBE_AUDIT=approved` and
      `YOUTUBE_DAILY_QUOTA=<granted units>`.

### 1.5 TikTok — Login Kit + Content Posting API audit (issue #2)

Unaudited clients: **private (SELF_ONLY) posts only**, max **5 users per 24 h**,
and those accounts must be private when posting.
Sources: https://developers.tiktok.com/doc/content-posting-api-get-started ,
https://developers.tiktok.com/doc/content-posting-api-reference-direct-post ,
https://developers.tiktok.com/doc/content-sharing-guidelines

- [ ] https://developers.tiktok.com → log in with the agency TikTok account →
      Manage apps → Connect an app (Organization: Growistan Ventures).
- [ ] App details: icon, name "Growistan Social", category Business, description,
      Terms URL and Privacy URL on `growistan.com`, platform **Web** with
      website `https://social.growistan.com`. Verify the domain/URL prefix
      `https://media.growistan.com/` (needed for `PULL_FROM_URL`).
- [ ] Add products **Login Kit** and **Content Posting API**; turn on
      **Direct Post**. Scopes: `user.info.basic`, `video.publish`,
      `video.upload`, `video.list`, `user.info.stats`.
- [ ] Redirect URI `https://social.growistan.com/connect/tiktok/callback`.
- [ ] Submit for **app review** (grants the scopes; screencast of connect + private post).
- [ ] Then submit the **Content Posting API audit** (separate form, linked from
      the Content Posting API product page). It asks for: expected daily active
      creators, posts per day, a screencast showing that the UI shows the
      creator's nickname, lets the user pick privacy from the options TikTok
      returns (no default), shows interaction toggles, the music-usage
      confirmation text, and the "may take a few minutes to appear" notice.
      Our approval page and `publish_post` already do all of these.
- [ ] When the audit passes: `TIKTOK_AUDIT=approved`.

### 1.6 LinkedIn Community Management API — company pages (issue #4)

Must be a **new** LinkedIn developer app with no other products. Development
tier first (limited calls, max 12 months), then Standard tier with a screencast.
If rejected you must create another new app.
Sources: https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review ,
https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access ,
https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-overview

- [ ] https://www.linkedin.com/developers/apps → **Create app** "Growistan Social
      Pages", LinkedIn Page = the Growistan Ventures company page, privacy policy
      URL, logo. Verify the app from the company page (Page admin approves the
      verification link).
- [ ] Products → request **Community Management API** → fill the Development
      tier form: legal company name, website on a verified domain, business
      email on that domain (not gmail), use case "Page management: publish
      posts, read comments and analytics for organizations that granted us
      admin access".
- [ ] After Development tier is granted: Auth → redirect URI
      `https://social.growistan.com/connect/linkedin-org/callback`; scopes
      `r_organization_social`, `w_organization_social`, `rw_organization_admin`,
      `r_organization_social_feed`, `w_organization_social_feed`. Put the new
      client ID/secret in `.env` as `LINKEDIN_ORG_CLIENT_ID/SECRET`.
- [ ] Use it on the Growistan page for a few days (Development tier).
- [ ] Products → Community Management API → **Standard tier access request
      form** + screencast of every core feature (connect, choose org, text/image/
      video/document post, comments, analytics).
- [ ] When Standard is granted: `LINKEDIN_CMA_TIER=standard`
      (`development` is also accepted and enables low-volume live use).

### 1.7 Pinterest — Trial → Standard access (issue #29)

Trial: pins visible only to you, 1,000 calls/day. Standard: public pins.
Sources: https://developers.pinterest.com/docs/key-concepts/access-tiers/ ,
https://developers.pinterest.com/docs/getting-started/set-up-app/

- [ ] Convert the Growistan Pinterest account to a **business account**.
- [ ] https://developers.pinterest.com/apps → **Connect app** → fill the form
      (company, website, privacy policy, use case "schedule pins for business
      clients"). You get **Trial access** after review.
- [ ] Redirect URI `https://social.growistan.com/connect/pinterest/callback`.
      Scopes: `boards:read`, `boards:write`, `pins:read`, `pins:write`,
      `user_accounts:read`.
- [ ] Connect the Growistan account and create a test pin (Trial pins are private).
- [ ] App → **Upgrade to Standard** → upload a video that shows the real
      integration: the OAuth flow, picking a board, creating a pin via the API,
      the pin appearing on Pinterest. No mock-ups.
- [ ] When Standard is granted: `PINTEREST_ACCESS=standard`.

### 1.8 X (optional — off by default, issue #14)

Paid API. Only if a client pays for it.
Source: https://docs.x.com/x-api/getting-started/about-x-api

- [ ] developer.x.com → sign up for a paid tier that allows posting and media upload.
- [ ] Project + app → User authentication settings: OAuth 2.0, type "Web App",
      callback `https://social.growistan.com/connect/x/callback`, scopes
      `tweet.read tweet.write users.read offline.access media.write`.
- [ ] `.env`: `X_ENABLED=true`, `X_CLIENT_ID`, `X_CLIENT_SECRET`.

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

## How a platform goes live (config only)

Each approval flag above is read at start-up by `src/config.ts`. While a flag is
not set, the platform's adapter is fully active in tests but every tool call that
would reach the live API returns:

```json
{
  "error": "awaiting_api_approval",
  "platform": "tiktok",
  "issue": "https://github.com/Hani-web-maker/growistan-social-mcp/issues/2"
}
```

Setting the flag (plus that platform's client ID/secret) and running
`./deploy/update.sh` is the whole switch. `test/integration/go-live.test.ts`
proves this for every platform by flipping only the environment.

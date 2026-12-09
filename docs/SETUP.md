# Setup / Setup guide

Har step Roman Urdu aur English dono mein hai. Every step is in Roman Urdu and English.
Secrets (App Secret, client secrets) **sirf server ki `.env` mein jaate hain**: chat, GitHub ya
email mein kabhi paste na karein. Secrets go **only into the server `.env`**: never paste them in
chat, GitHub or email.

## 1. VPS + DNS

1. Hetzner Cloud → CX33 (fallback CPX32), Ubuntu 24.04, Falkenstein. SSH key add karein / add your SSH key.
2. DNS (jahan growistan.com ka DNS hai / wherever growistan.com DNS lives):
   - `A social.growistan.com → <VPS IPv4>`
   - `A media.growistan.com → <VPS IPv4>`
   - (IPv6 ho to `AAAA` bhi / add `AAAA` records too if you use IPv6.)
3. Server par / On the server:
   ```bash
   ssh root@<VPS IP>
   ```
   ```bash
   apt-get update && apt-get install -y git
   ```
   GitHub se read-only deploy key banayein (repo → Settings → Deploy keys) ya HTTPS token;
   phir clone / Create a read-only deploy key, then clone:
   ```bash
   git clone git@github.com:Hani-web-maker/growistan-social-mcp.git /opt/growistan-social-mcp
   ```

## 2. Google Cloud (sign-in + Drive)

1. https://console.cloud.google.com → new project "Growistan Social".
2. **APIs & Services → Library → Google Drive API → Enable.**
3. **OAuth consent screen** (Google Auth Platform): External; app name "Growistan Social";
   scopes: `openid`, `email`, `https://www.googleapis.com/auth/drive.readonly`.
   **Publishing status: In production** (Testing mode mein refresh token 7 din mein expire
   hota hai / in Testing mode refresh tokens expire after 7 days). Verification ki zaroorat
   nahi apne istemal ke liye: Google "unverified app" warning dikhayega → _Advanced → Go to
   Growistan Social_. / No verification needed for internal use; click through the
   "unverified app" warning (drive.readonly is a restricted scope; unverified apps are capped at 100 users).
4. **Credentials → Create OAuth client ID → Web application**. Authorized redirect URIs:
   - `https://social.growistan.com/auth/google/callback`
   - `https://social.growistan.com/connect/google/callback`
   - `https://social.growistan.com/connect/oauth/gbp/callback` (Business Profile)
   - `https://social.growistan.com/connect/oauth/youtube/callback` (YouTube)
5. Client ID aur secret `.env` mein: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

## 3. Meta (Facebook Page + Instagram)

Full checklist: [setup/META-APP.md](setup/META-APP.md). Result: `META_APP_ID`,
`META_APP_SECRET`, `META_LOGIN_CONFIG_ID` in `.env`. Development mode is enough for our own
Pages (everyone who connects must have a role on the app); App Review is needed for client
Pages (GitHub issue "Meta App Review").

## 4. LinkedIn (personal profile)

1. https://www.linkedin.com/developers/apps → Create app (needs a LinkedIn Page as the app's company; use Growistan's).
2. **Products**: add **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**.
3. **Auth → Authorized redirect URLs**: `https://social.growistan.com/connect/linkedin/callback`.
4. `.env`: `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`. Member tokens ~60 din chalte hain;
   phir reconnect / tokens last ~60 days, then reconnect (list_accounts warns ahead).

## 4b. Baqi platforms / Other platforms (optional, add any time)

LinkedIn company pages, Google Business Profile, YouTube, TikTok, Pinterest, Threads aur X
ke liye har platform ka app banayein; step-by-step checklist
[ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md) section 1 mein hai. /
Each of these needs its own app; the step-by-step checklist is in section 1 of
[ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md).

- Redirect URI har platform ke liye / for every one:
  `https://social.growistan.com/connect/oauth/<platform>/callback`
  (`linkedin_org`, `gbp`, `youtube`, `tiktok`, `pinterest`, `threads`, `x`).
- Credentials aur flags `.env` mein (`.env.example` dekhein) / credentials and flags go in
  `.env` (see `.env.example`); then `./deploy/update.sh`.
- Approval se pehle bhi connect link aur drafts chalte hain jahan platform allow kare /
  before approval, connect links and drafts work wherever the platform's own limits allow
  (`get_platform_rules` shows `access` per platform).

## 5. Install (one command)

```bash
cd /opt/growistan-social-mcp && ./deploy/install.sh
```

Pehli dafa script `.env` banati hai, secrets generate karti hai aur batati hai kaunsi values
bharni hain; unhein `nano .env` se bharein aur script dobara chalayein.
/ The first run creates `.env`, generates secrets and lists the values you must fill in; edit
`.env` and run it again. It then sets up Garage storage, builds, starts everything and waits
for `/health`. Caddy gets TLS certificates automatically once DNS points at the server.

Check: `https://social.growistan.com/health` → `{"ok":true,...}`.

## 6. Automatic deploys from GitHub (optional)

On your laptop, create a deploy-only key:

```bash
ssh-keygen -t ed25519 -f growistan-deploy -N ""
```

Add `growistan-deploy.pub` to `/root/.ssh/authorized_keys` on the VPS, then in GitHub →
Settings → Secrets and variables → Actions add `VPS_HOST`, `VPS_USER` (`root`),
`VPS_SSH_KEY` (contents of `growistan-deploy`), and `VPS_KNOWN_HOSTS` (output of
`ssh-keyscan -t ed25519 <VPS IP>`). Every push to `main` then runs `deploy/update.sh`.
Delete the local private key file after saving it as a secret.

## 7. Connect Claude

See [CONNECT-TO-CLAUDE.md](CONNECT-TO-CLAUDE.md).

## 8. Studio (videos and graphics)

Kuch install nahi karna: ffmpeg, fonts (Inter, DejaVu, Urdu ke liye bhi) aur Chromium image
mein shamil hain. Har brand ka logo aur licensed music Claude se upload karwayein
([ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md) §3).
/ Nothing to install: ffmpeg, fonts (Inter, DejaVu, including Urdu) and Chromium are in the
image. Have Claude upload each brand's logo and licensed music (ACTIONS-FOR-HANZALA.md §3).
Optional tuning in `.env`: `VIDEO_*` (worker) and `GRAPHICS_*` (app); see `.env.example`.

## 9. Email (approval links)

Approval links har brand ke owners aur managers ko email hote hain. `.env` mein `SMTP_URL`
(`smtps://user:password@smtp.example.com:465`) aur `MAIL_FROM` set karein, phir
`./deploy/update.sh`. SMTP ke baghair links sirf Claude ke jawab mein aate hain.
/ Approval links are emailed to each brand's owners and managers. Set `SMTP_URL` and
`MAIL_FROM` in `.env`, then `./deploy/update.sh`. Without SMTP the links only appear in
Claude's answers. DNS (SPF/DKIM) steps: [ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md) §4.

## 10. Comments and reviews

Kuch setup nahi: comments har 15 minute mein sync hote hain. Claude khud jawab tab hi bhejta
hai jab brand policy `full_auto` ho aur `can_reply_comments` / `can_reply_reviews` ijazat de;
negative, legal aur sensitive comments hamesha approval ke liye draft hote hain.
/ Nothing to set up: comments sync every 15 minutes. Claude sends a reply itself only when the
brand is `full_auto` and `can_reply_comments` / `can_reply_reviews` allow it; negative, legal and
sensitive comments are always drafted for approval ([TOOLS.md](TOOLS.md) §Engagement).

## 11. Client team aur onboarding / Client team and onboarding

Naye client ke liye Claude se kahein: "onboard_brand prompt chalao" (naam, time zone, platforms
aur client ke Google emails). Wapas connect links aur checklist milti hai; links client ko bhej
dein. Client ke log (owner, manager, viewer) apne Google account se Claude ko isi server se
connect karte hain ([CONNECT-TO-CLAUDE.md](CONNECT-TO-CLAUDE.md)) aur sirf apne brands dekhte hain.
/ For a new client ask Claude to "run the onboard_brand prompt" (name, time zone, platforms and
the client's Google emails). It returns connect links and a checklist; send the links to the
client. The client's people (owner, manager, viewer) connect Claude to this same server with
their Google account ([CONNECT-TO-CLAUDE.md](CONNECT-TO-CLAUDE.md)) and see only their brands.

## 12. Monitoring (optional)

- **Daily ops email / Rozana ops email:** `ALERT_EMAIL_TO` aur `SMTP_URL` set hon to har subah
  `OPS_EMAIL_HOUR` (default 8, `OPS_TIMEZONE` Asia/Karachi) par ek summary aati hai; `-1` se band.
  / With `ALERT_EMAIL_TO` and `SMTP_URL` set, a summary arrives every morning at `OPS_EMAIL_HOUR`
  (default 8, `OPS_TIMEZONE` Asia/Karachi); `-1` turns it off.
- **Prometheus:** `docker compose exec app node dist/admin-cli.js gen-key` se ek random value
  banayein, `.env` mein `METRICS_TOKEN=<value>` likhein, `./deploy/update.sh`. Scrape
  `https://social.growistan.com/metrics` with `Authorization: Bearer <value>`.
  / Generate a random value with `gen-key`, put it in `.env` as `METRICS_TOKEN`, and
  `./deploy/update.sh`. Without it `/metrics` answers 404.
- **Readiness / Tayyari:** `https://social.growistan.com/ready` 200 deta hai jab database,
  storage, Redis aur migrations theek hon. / Returns 200 when the database, storage, Redis and
  migrations are fine; point the uptime monitor at it.

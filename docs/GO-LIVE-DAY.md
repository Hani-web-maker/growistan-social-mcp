# Go-live day: one ordered checklist

This page takes you from nothing to the first real post, with every platform review filed the
same day. Do the steps in order. Each step lists the exact clicks, the exact values, how to
check that it worked, and how long it takes.

Button labels on other companies' websites change from time to time. If one differs slightly,
look for the nearest match; the **values** below are what matter.

- **Total:** about 1 day of pre-work spread over the week before (Part A), then about 6 hours on
  the day itself (Part B).
- **Values:** the `.env` values come from
  [deploy/.env.production.template](../deploy/.env.production.template). Never paste a secret
  into chat, email, an issue or a PR.
- **Other docs:** the permission lists and review texts live in
  [ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md) and
  [setup/APP-REVIEW-TEXT.md](setup/APP-REVIEW-TEXT.md). The videos are scripted in
  [setup/SCREENCASTS.md](setup/SCREENCASTS.md).

---

## Part A: start these BEFORE the server exists (they take days at the other end)

| #   | Pre-step                        | Why it can't wait                                             | Your time | Waiting time     |
| --- | ------------------------------- | ------------------------------------------------------------- | --------- | ---------------- |
| A1  | Email on growistan.com          | LinkedIn, Meta and Google want an address on your domain      | 30 min    | ~1 h (DNS)       |
| A2  | Meta Business Verification      | Meta App Review needs it; it is the slowest step              | 45 min    | 2–14 days        |
| A3  | Search Console domain check     | Google OAuth verification and the YouTube audit need it       | 15 min    | minutes to 1 day |
| A4  | Business Profile eligibility    | The GBP API needs a profile that is verified and 60+ days old | 15 min    | —                |
| A5  | Pinterest business account      | Pinterest only grants API access to business accounts         | 10 min    | —                |
| A6  | Company pages and test accounts | Every review form asks for them                               | 45 min    | —                |

### A1. An email address on growistan.com (30 min, plus up to 1 h for DNS)

You need three addresses:

- `social@growistan.com`: the sender of approval emails, and your developer-portal logins.
- `privacy@growistan.com`: the data-deletion contact on the legal pages.
- `alerts@growistan.com`: the sender of alerts.

Two ways to get them:

- **Forwarding only (free).** If growistan.com's DNS is on Cloudflare:
  1. Open dash.cloudflare.com → growistan.com → **Email → Email Routing → Get started**.
  2. Add the three addresses and forward each to `growistanventure@gmail.com`.
  3. Click **Add records and enable**.
- **A real mailbox.** Use Zoho Mail (free plan, up to 5 users) or Google Workspace. Follow its
  domain wizard: it shows MX, SPF and verification TXT records to add at your DNS host.

**Verify:** send a mail to `privacy@growistan.com` from another account. It arrives in Gmail
within a minute.

### A2. Meta Business Verification (45 min of yours, 2–14 days of Meta's)

1. Open business.facebook.com and select the **Growistan** portfolio.
2. Go to **Settings** (gear) → **Business info** and check the details. The legal name must
   match your documents **exactly**. Add the address, the phone number and
   `https://growistan.com` as the website.
3. Go to **Security Center → Start verification**.
4. Upload **one** document showing that same legal name and address. In Pakistan, Meta accepts
   any of these:
   - an NTN certificate (FBR);
   - an SECP incorporation certificate;
   - a utility bill or bank statement in the business name, less than 3 months old.
5. Pick a verification method. **Email to an @growistan.com address** (from A1) is the fastest.
   A phone call or SMS also works.
6. Make sure `https://growistan.com` shows the same business name somewhere, for example in the
   footer. Meta checks this.

**Verify:** Security Center shows "In review", then later "Verified".

**If it's rejected:** the email from Meta names the mismatch. Usually the legal name is spelled
differently on the document. Fix it and resubmit.

### A3. Google Search Console domain verification (15 min)

This is needed later for Google OAuth verification (Drive, YouTube) and the YouTube audit.

1. Open search.google.com/search-console as `growistanventure@gmail.com`.
2. Click **Add property → Domain** and enter `growistan.com`. Click **Continue**.
3. Copy the `google-site-verification=…` TXT value.
4. At your DNS host, add a **TXT** record: name `@`, the copied value as the content, TTL 300.
5. Back in Search Console, click **Verify**. If it fails, wait 10 minutes and try again.

**Verify:** the property shows as "Verified owner".

### A4. Google Business Profile eligibility (15 min)

Open business.google.com as `growistanventure@gmail.com` and open the Growistan profile.
Check all of these:

- The profile is **verified**: no "Get verified" banner.
- It has existed for **60 days or more**.
- It has a **website**: `https://growistan.com`.
- `growistanventure@gmail.com` is an **Owner** or **Manager**. Check under
  **Menu (⋮) → Business Profile settings → People and access**.

If the profile is not verified, start verification now (a video call or postcard). The GBP API
form (B10) is pointless until it is.

### A5. Pinterest business account (10 min)

1. Log in to pinterest.com with the Growistan account.
2. Go to **Settings → Account management → Convert to business account**.
3. Fill in: business name "Growistan Venture", website `https://growistan.com`, country
   Pakistan.
4. Optionally claim the website: **Settings → Claimed accounts → Websites → Claim**. This uses
   the meta tag or TXT record method at your DNS host.

**Verify:** the profile shows "Business" and the analytics menu appears.

### A6. Company pages and reviewer test accounts (45 min)

- **LinkedIn company page.** Create or confirm the "Growistan Venture" company page, with you as
  **Super admin**. Both LinkedIn apps must be tied to it.
- **TikTok developer account.** Sign up at developers.tiktok.com with `social@growistan.com`.
  Create the **organization** "Growistan Venture".
- **Meta reviewer test user.** Create a **fresh** Facebook account for the reviewer, never
  your personal one. Make it admin of a test Page, "Growistan Test Page". Turn off 2FA for that
  account only, as Meta reviewers cannot pass it. Store its password in your password manager.
- **Instagram.** Make sure the Growistan Instagram is a **Professional** account linked to the
  Growistan Facebook Page (see [setup/META-APP.md](setup/META-APP.md) §0).

---

## Part B: the day itself

### B1. Buy the server (15 min)

1. Open console.hetzner.cloud → **New project** "growistan" → **Add server**.
2. Choose these settings:
   - Location: **Falkenstein** (or Helsinki).
   - Image: **Ubuntu 24.04**.
   - Type: **Shared vCPU → x86 → CX33** (4 vCPU, 8 GB RAM, 80 GB). If CX33 is sold out,
     choose CPX32.
   - Networking: **Public IPv4 on**.
   - SSH keys: **Add SSH key**. Paste the contents of `~/.ssh/id_ed25519.pub` from your
     laptop. If you don't have one yet, run `ssh-keygen -t ed25519` first.
   - Backups: on. It costs extra but is a cheap safety net.
   - Name: `growistan-social-1`.
3. Click **Create & Buy now** and note the **IPv4 address**.

**Verify:** from your laptop, run:

```bash
ssh root@<IPv4>
```

You get a root prompt. Then run these on the server:

```bash
apt-get update && apt-get -y upgrade && apt-get install -y git
```

```bash
curl -fsSL https://get.docker.com | sh
```

```bash
docker compose version
```

The last command prints `Docker Compose version v2…`.

### B2. DNS (10 min, plus up to 30 min to spread)

At the DNS host for growistan.com, add these records:

| Type | Name     | Value  | TTL |
| ---- | -------- | ------ | --- |
| A    | `social` | <IPv4> | 300 |
| A    | `media`  | <IPv4> | 300 |

On Cloudflare, set both to **DNS only** (a grey cloud, not orange). Caddy on the server needs
to see traffic directly to get its TLS certificates.

**Verify:** from your laptop, run:

```bash
dig +short social.growistan.com
```

```bash
dig +short media.growistan.com
```

Both print the IPv4 address.

### B3. Google Cloud: sign-in, Drive, Business Profile and YouTube (40 min)

1. Open console.cloud.google.com as `growistanventure@gmail.com` → project picker → **New
   project**. Name it `growistan-social` and click **Create**, then select it.
2. Go to **APIs & Services → Library** and enable each of these:
   - **Google Drive API**;
   - **YouTube Data API v3**;
   - **My Business Account Management API**;
   - **My Business Business Information API**;
   - **Google My Business API**.

   The last three only show quota after B10 is approved.

3. Go to **Google Auth Platform → Branding** and fill in:
   - App name: `Growistan Social`.
   - Support email: `growistanventure@gmail.com`.
   - Logo: the 1024 px logo (optional now, required for verification).
   - App home page: `https://social.growistan.com`.
   - Privacy policy: `https://social.growistan.com/legal/privacy`.
   - Terms: `https://social.growistan.com/legal/terms`.
   - Authorized domains: `growistan.com`.
   - Developer contact: `social@growistan.com`.
4. Go to **Audience** and set User type: **External**. Click **Publish app** so it says
   **In production**. In Testing mode, refresh tokens die after 7 days.
5. Go to **Data access → Add or remove scopes** and add these, then save:
   - `openid`;
   - `.../auth/userinfo.email`;
   - `.../auth/drive.readonly`;
   - `.../auth/business.manage`;
   - `.../auth/youtube.upload`;
   - `.../auth/youtube.force-ssl`.
6. Go to **Clients → Create client** and set type **Web application**, name
   `Growistan Social web`. Add these **Authorized redirect URIs**, each exactly as written:
   - `https://social.growistan.com/auth/google/callback`
   - `https://social.growistan.com/connect/google/callback`
   - `https://social.growistan.com/connect/oauth/gbp/callback`
   - `https://social.growistan.com/connect/oauth/youtube/callback`
7. Click **Create**. Copy the **Client ID** and **Client secret** into your password manager.
   They go into `.env` in B7.

**Verify:** the client is listed under Clients with 4 redirect URIs.

### B4. Email sending, for approval links and alerts (25 min, plus DNS time)

This uses Brevo; Zoho or Postmark work the same way.

1. Sign up at brevo.com with `social@growistan.com`.
2. Go to **Senders, Domains & Dedicated IPs → Domains → Add a domain** and enter
   `growistan.com`.
3. Brevo shows several DNS records: a **TXT** (brevo-code), **DKIM** (TXT or CNAME), **SPF**
   and **DMARC**. Add each one at your DNS host.
   - If growistan.com already has an SPF record (`v=spf1 …`), **merge** Brevo's
     `include:spf.brevo.com` into it. Two SPF records break both of them.
   - If you have no DMARC record yet, add one: TXT `_dmarc` with value
     `v=DMARC1; p=none; rua=mailto:privacy@growistan.com`.
4. Click **Authenticate this email domain**. It turns green once the DNS has spread.
5. Go to **Senders → Add a sender**: `social@growistan.com` and `alerts@growistan.com`.
6. Go to **SMTP & API → SMTP** and click **Generate a new SMTP key**. Note the **Login** (an
   address) and the **key**.
7. Build the URL: `smtps://<login>:<key>@smtp-relay.brevo.com:465`. URL-encode any `@` inside
   the login as `%40`. This is `SMTP_URL` (in your password manager, then `.env` in B7).

**Verify:** after B7, the server sends its first approval email in B8. Check that it lands in
the inbox, not in spam.

### B5. Off-site backup bucket (20 min)

This uses Backblaze B2; Cloudflare R2 works the same way.

1. Sign up at backblaze.com and enable **B2 Cloud Storage**. Choose an **EU** region when
   asked.
2. Go to **Buckets → Create a Bucket** with these settings:
   - Name: `growistan-social-backups`.
   - Files: **Private**.
   - Encryption: on.
   - Object Lock: off.

   Note the **Endpoint**, for example `s3.eu-central-003.backblazeb2.com`.

3. Go to **Application Keys → Add a New Application Key** with these settings:
   - Name: `growistan-social-backup`.
   - Bucket: **only growistan-social-backups**.
   - Access: Read and Write.

   Copy the **keyID** and the **applicationKey**. The applicationKey is shown only once.

These become these `.env` values in B7:

| Variable                      | Value                                                |
| ----------------------------- | ---------------------------------------------------- |
| `BACKUP_S3_ENDPOINT`          | `https://` followed by the endpoint                  |
| `BACKUP_S3_BUCKET`            | `growistan-social-backups` (already in the template) |
| `BACKUP_S3_ACCESS_KEY_ID`     | the keyID                                            |
| `BACKUP_S3_SECRET_ACCESS_KEY` | the applicationKey                                   |

### B6. GitHub deploy secrets (15 min)

1. On your laptop, run:

   ```bash
   ssh-keygen -t ed25519 -f growistan-deploy -N "" -C deploy
   ```

2. Add the key to the server:

   ```bash
   ssh root@<IPv4> "cat >> ~/.ssh/authorized_keys" < growistan-deploy.pub
   ```

3. Get the server's host key:

   ```bash
   ssh-keyscan -t ed25519 <IPv4>
   ```

4. On GitHub, go to the repo → **Settings → Secrets and variables → Actions → New repository
   secret** and add four secrets:

   | Secret            | Value                                            |
   | ----------------- | ------------------------------------------------ |
   | `VPS_HOST`        | `<IPv4>`                                         |
   | `VPS_USER`        | `root`                                           |
   | `VPS_SSH_KEY`     | the full contents of the `growistan-deploy` file |
   | `VPS_KNOWN_HOSTS` | the line printed by `ssh-keyscan`                |

5. Delete both `growistan-deploy*` files from your laptop.

**Verify:** after B7, push any small change to `main`, or re-run the latest "Deploy" workflow
run. The deploy job goes green.

### B7. Install (30 min)

On the server, run:

```bash
git clone https://github.com/Hani-web-maker/growistan-social-mcp.git /opt/growistan-social-mcp
```

```bash
cd /opt/growistan-social-mcp && cp deploy/.env.production.template .env && chmod 600 .env
```

```bash
nano .env
```

In `nano`, fill in these values. Leave everything marked `[generated]` **empty**: the installer
fills those itself.

| Variable                                                                       | From                              |
| ------------------------------------------------------------------------------ | --------------------------------- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                     | B3                                |
| `SMTP_URL`                                                                     | B4                                |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | B5                                |
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`                                 | B9 below (you can add them later) |
| `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID`                       | B9 below (you can add them later) |

Save with Ctrl+O, Enter, then exit with Ctrl+X. Then run the installer:

```bash
./deploy/install.sh
```

It takes about 10 minutes the first time. It generates the secrets, creates storage, builds
the image and waits for `/health`.

**Verify:**

1. Run:

   ```bash
   curl -s https://social.growistan.com/health
   ```

   It shows `"ok":true` and `"version":"1.0.0"`.

2. `https://social.growistan.com/ready` returns `{"ok":true,…}`.
3. Open `https://social.growistan.com/legal/privacy` in a browser. It shows "Growistan
   Venture" and `privacy@growistan.com`.
4. Run:

   ```bash
   grep -E '^(BACKUP_PASSPHRASE|ENCRYPTION_KEYS)=' .env
   ```

   Copy **both** lines into your password manager **now**.

5. Turn on backups and run the restore drill:

   ```bash
   docker compose up -d backup
   ```

   ```bash
   docker compose run --rm --entrypoint restore.sh backup drill
   ```

   The drill prints table and brand counts, and the bucket in B5 now holds a file.

### B8. Connect Claude and make the first real post (30 min)

1. In Claude, go to **Settings → Connectors → Add custom connector**. URL:
   `https://social.growistan.com/mcp`. Leave the client ID and secret empty.
2. Click **Connect** and sign in with Google as `growistanventure@gmail.com`, then click
   **Allow**.
3. In a new chat, type: _"Run the onboard_brand prompt for Growistan Venture, slug
   growistan-venture, time zone Asia/Karachi, platforms linkedin, facebook, instagram, owner
   growistanventure@gmail.com."_
4. Open each connect link Claude returns and approve.
   - Facebook connects Instagram as well.
   - LinkedIn personal works immediately.
   - Facebook and Instagram need the B9 Meta setup first. Before Meta App Review, only accounts
     with a role on the app can connect.
5. Type: _"Post this photo to LinkedIn and Facebook 15 minutes from now: 'Growistan Social is
   live.'"_ and attach a photo.
6. An approval email arrives at `growistanventure@gmail.com`. Open it on your phone and click
   **Approve**.
7. After the scheduled time, type: _"get_post for that post."_

**Verify:** each platform shows `published` with a live URL. Open each one.

Then test the safety switch:

1. Type: _"Engage the kill switch."_ Schedule a post 2 minutes ahead and confirm it stays
   `scheduled`.
2. On the server, run:

   ```bash
   docker compose exec app node dist/admin-cli.js kill-switch off
   ```

   The post goes out within a minute.

### B9. Create every platform app (90 min in total)

Each platform's app must exist and point at the live server **before** you can record its
review video. Follow the matching section of [ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md):

| App                                         | Section                  | Time   |
| ------------------------------------------- | ------------------------ | ------ |
| Meta app (Facebook + Instagram)             | `setup/META-APP.md` §1–6 | 30 min |
| Threads use case on the same Meta app       | §1.2                     | 10 min |
| LinkedIn "Growistan Social" (personal)      | `SETUP.md` §4            | 10 min |
| LinkedIn "Growistan Social Pages" (company) | §1.6                     | 10 min |
| TikTok app                                  | §1.5                     | 15 min |
| Pinterest app                               | §1.7                     | 10 min |

After each one:

1. Put its keys in `.env` (exact lines in the template) and run `./deploy/update.sh`.
2. Ask Claude for a connect link for that platform and connect the Growistan account.

**Verify:** `list_accounts` in Claude shows each account as `active`.

### B10. Record the review videos (2 h)

Follow [setup/SCREENCASTS.md](setup/SCREENCASTS.md). There is one script per platform, each
recorded in one take of 2–4 minutes. Record them all now, while everything is fresh and
connected.

### B11. File every approval, all today (60 min)

Reviews run in parallel, so file them all now. Each row's links, permissions and paste-ready
texts are in [ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md) §1 and
[setup/APP-REVIEW-TEXT.md](setup/APP-REVIEW-TEXT.md).

| Review                                                   | Needs                                      | Typical wait |
| -------------------------------------------------------- | ------------------------------------------ | ------------ |
| Meta App Review: Advanced Access (#1)                    | A2 verified, Meta video, test user from A6 | 2–10 days    |
| Threads permissions (#28)                                | Threads video                              | 2–10 days    |
| Google OAuth verification (sensitive scopes)             | A3, Google video                           | 3–7 days     |
| Google Business Profile API access (#3)                  | A4, project number from B3                 | 1–3 weeks    |
| YouTube audit, only for more than 100 uploads a day (#5) | YouTube video                              | 1–3 weeks    |
| TikTok app review, then Content Posting audit (#2)       | TikTok video                               | 1–3 weeks    |
| LinkedIn Community Management API, Development tier (#4) | email on growistan.com (A1), company page  | 1–7 days     |
| Pinterest Standard access (#29)                          | A5, Pinterest video                        | 1–2 weeks    |

**Verify:** each portal shows "Submitted" or "In review". Note the date on the matching GitHub
issue.

### B12. Before you go to bed (10 min)

- [ ] **Protect `main` on GitHub.** This is already done if the release step ran; check
      **Settings → Branches**.
- [ ] **Server password manager entries:** `BACKUP_PASSPHRASE`, `ENCRYPTION_KEYS`, the root SSH
      key, and every app secret.
- [ ] **Tomorrow at 08:00 Karachi time**, the first daily ops email arrives at
      `growistanventure@gmail.com`. It should show no failures.

---

## As each approval arrives

1. Set its flag in `.env`. The table is in ACTIONS-FOR-HANZALA.md, "How a platform goes live".
2. Run `./deploy/update.sh`.
3. Repeat B8 with one post on that platform.

That is all. The code needs no change: `test/integration/go-live.test.ts` proves that the flag
alone is the switch.

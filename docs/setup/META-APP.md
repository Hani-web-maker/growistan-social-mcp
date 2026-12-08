# Meta app setup checklist (Facebook Pages + Instagram)

Do this once, today. It takes about 20 minutes. Items marked **VERIFY** are
facts we could not confirm against Meta's live docs from our build machine
(developers.facebook.com is not reachable from it); if Meta's screen differs,
follow the screen and tell us what it said.

> Never paste the **App Secret** in a chat, an email or a GitHub issue. It goes
> only into the server's `.env` file.

## 0. Before you start (5 min)

- [ ] You are an **admin of the Facebook Page** you want to post to.
- [ ] The Instagram account is a **Professional account** (Business or Creator):
      Instagram app → Settings → Account type and tools → Switch to professional account.
- [ ] The Instagram account is **linked to that Facebook Page**:
      Facebook Page → Settings → Linked accounts → Instagram → Connect.
- [ ] Your Meta **Business Portfolio** (business.facebook.com) exists and you are an admin of it.
- [ ] The Page belongs to (or is shared with) that Business Portfolio.

## 1. Create the app

1. Go to https://developers.facebook.com/apps → **Create app**.
2. App name: `Growistan Social` · App contact email: your agency email.
3. **Use cases** — select both:
   - **Manage everything on your Page** (Pages API)
   - **Manage messaging & content on Instagram** — pick the variant **"API setup
     with Facebook login"** (Instagram API with Facebook Login), _not_ the
     Instagram-login variant. **VERIFY** exact label.
4. **Business**: choose your Growistan Business Portfolio.
5. Finish → you land on the App Dashboard. The app is in **Development mode**. Leave it there.

## 2. Add the permissions to each use case

App Dashboard → **Use cases** → _Customize_ on each one → add these permissions
(the ones already marked "added by default" stay):

**Manage everything on your Page**

| Permission                | Why we need it                                     |
| ------------------------- | -------------------------------------------------- |
| `pages_show_list`         | list your Pages at connect time (default)          |
| `business_management`     | Pages owned through a Business Portfolio (default) |
| `pages_read_engagement`   | read posts, permalinks, basic engagement           |
| `pages_manage_posts`      | create / delete Page posts, photos, videos         |
| `pages_manage_engagement` | first comment, replies, hide comments (Phase 3)    |
| `pages_read_user_content` | read comments on Page posts (Phase 3)              |
| `read_insights`           | Page and post insights (Phase 3)                   |

**Instagram (API setup with Facebook login)**

| Permission                  | Why we need it                         |
| --------------------------- | -------------------------------------- |
| `instagram_basic`           | read the IG account and media          |
| `instagram_content_publish` | publish images, carousels, Reels       |
| `instagram_manage_comments` | first comment, replies, hide (Phase 3) |
| `instagram_manage_insights` | IG insights (Phase 3)                  |
| `instagram_manage_contents` | delete_published_post on Instagram     |

## 3. Facebook Login for Business → settings

App Dashboard → **Facebook Login for Business** → **Settings**:

- [ ] **Client OAuth login**: On
- [ ] **Web OAuth login**: On
- [ ] **Enforce HTTPS**: On
- [ ] **Use Strict Mode for redirect URIs**: On
- [ ] **Valid OAuth Redirect URIs**: exactly
      `https://social.growistan.com/connect/meta/callback`
- [ ] Save.

## 4. Create a Login configuration (gives you the Configuration ID)

Facebook Login for Business uses a saved _configuration_ instead of a scope list.

App Dashboard → **Facebook Login for Business** → **Configurations** → **Create configuration**:

1. Name: `Growistan Social connect`
2. Login variation: **General**
3. Access token type: **User access token** (not System-user)
4. Token expiration: **Never** if offered, otherwise 60 days. **VERIFY**
5. Assets: **Pages** and **Instagram accounts**
6. Permissions: tick every permission from step 2.
7. Create → copy the **Configuration ID**.

If you can't find "Configurations" (some app types use classic Facebook Login), skip
this step: the server falls back to a plain `scope=` login when `META_LOGIN_CONFIG_ID` is empty.

## 5. Basic settings

App Dashboard → **App settings → Basic**:

- [ ] App domains: `social.growistan.com`
- [ ] Privacy Policy URL: `https://growistan.com/privacy-policy` (must load publicly)
- [ ] Terms of Service URL: `https://growistan.com/terms` (optional now, needed for App Review)
- [ ] User data deletion: _Data deletion instructions URL_ → `https://growistan.com/data-deletion`
- [ ] App icon (1024×1024) and Category: _Business and pages_
- [ ] Save. Copy the **App ID** and the **App Secret** (Show).

## 6. Roles (Development mode only works for people with a role)

App Dashboard → **App roles → Roles**:

- [ ] Every person who will click "Connect Facebook/Instagram" must be **Admin,
      Developer or Tester** on the app, and must accept the invite at
      https://developers.facebook.com/requests.
- [ ] They must also be an admin of the Page they connect.
- [ ] Client businesses' Pages (people without a role) need **App Review +
      Business Verification** → Phase 2. Do **not** switch the app to Live yet.

## 7. Put the values on the server (not in chat)

In `/opt/growistan-social/.env` on the VPS:

```
META_APP_ID=<App ID>
META_APP_SECRET=<App Secret>
META_LOGIN_CONFIG_ID=<Configuration ID, or leave empty>
META_GRAPH_VERSION=v26.0
```

You may send us the **App ID** and **Configuration ID** in chat (they are not secret).

## 8. After deploy: connect the accounts

Ask Claude: _"Give me the connect link for Growistan Ventures on Facebook."_
Open the link, log in, tick the Page and its Instagram account, and finish.
`list_accounts` then shows both accounts as healthy.

## Sources

- Pages use case: https://developers.facebook.com/documentation/pages-api/create-an-app
- Facebook Login for Business: https://developers.facebook.com/docs/facebook-login/facebook-login-for-business/
- Instagram API with Facebook Login: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/business-login-for-instagram
- Graph API versions: https://developers.facebook.com/docs/graph-api/changelog/versions

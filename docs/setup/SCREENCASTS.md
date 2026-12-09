# Review screencasts: one take each

Every platform review wants a video of the **real** integration, with no mock-ups. These
scripts let you record each one in a single take of 2–4 minutes. Record them all on go-live
day (step B10 of [GO-LIVE-DAY.md](../GO-LIVE-DAY.md)), once the server is live and the
platform's app exists and points at it.

## Before any recording (10 min, once)

- [ ] **Screen recorder:** OBS Studio (free) or the Mac screenshot tool (Shift+Cmd+5). Use
      1920×1080, 30 fps and full screen. Record the **whole** screen, not one window:
      reviewers want to see the browser address bar.
- [ ] **Browser:** Chrome, one clean profile, zoom at 110% so text is readable. Close every
      tab except the ones the script uses. Turn off notifications.
- [ ] **Language:** set both the platform and your browser to English (reviewers ask for this).
- [ ] **Signed in:** sign in to claude.ai, with the Growistan Social connector connected.
- [ ] **Test brand:** use "Growistan Venture" (`growistan-venture`). **Never record a client's
      account.**
- [ ] **Media:** a test photo (1080×1350 JPG) and a 15-second vertical test video (MP4) in
      Claude's library. Before recording, ask Claude to import them so you can reuse their
      media IDs.
- [ ] **Captions:** add the on-screen captions afterwards. Clipchamp, CapCut and iMovie all
      work; use white text on a dark bar, bottom third. Every caption below is written out.
      Alternatively, narrate in English and turn on auto-captions.
- [ ] **No secrets on screen:** never open `.env`, a terminal or the app-secret screens while
      recording.

**Upload:** most portals take an MP4 upload. Meta also accepts an unlisted YouTube or Drive
link. Name each file `growistan-social-<platform>-review.mp4`.

**One take:** if something goes wrong, don't cut. Say "let me do that again" and repeat the
step; reviewers accept that. The scripts are ordered so that a failure at any point can be
retried in place.

In the tables below, **"Claude says"** shows the gist of the reply to expect; wording varies.
What matters is that the action and its result are visible.

---

## 1. Meta: Facebook Pages + Instagram (App Review, issue #1)

Meta reviews **each permission** against the video, so every permission below must be _seen
in use_. Record once and attach the same video to every permission.

Permissions shown:

- `pages_show_list`, `business_management`, `pages_read_engagement`, `pages_manage_posts`,
  `pages_manage_engagement`, `pages_read_user_content`, `read_insights`;
- `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`,
  `instagram_manage_insights`, `instagram_manage_contents`.

Prepare first: the Facebook account you record with is admin of "Growistan Test Page", and
that Page has a linked Instagram Professional account. Before recording, disconnect them
(ask Claude to `get_connect_link` later), so the login dialog appears fresh.

| #   | On screen (what you click)                                                                                                                                                                                                                          | You type in Claude / Claude says                                                                                                                                                                           | Caption                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | claude.ai, a new chat. Show the connector list with "Growistan Social" (Settings → Connectors) for 3 seconds, then back to the chat.                                                                                                                | —                                                                                                                                                                                                          | "Growistan Social is an agency tool. Our staff use it from Claude to manage client Pages."                                     |
| 2   | —                                                                                                                                                                                                                                                   | Type: _"Give me a connect link for Facebook and Instagram for growistan-venture."_ Claude returns a link to `social.growistan.com/connect/…`.                                                              | "Step 1: the Page admin connects their Page with Facebook Login for Business."                                                 |
| 3   | Click the link. The **Facebook Login for Business** dialog opens: Continue as …, then **choose the Page** "Growistan Test Page" and its Instagram account, then show the **permission list**. Scroll slowly through it and click **Save/Continue**. | —                                                                                                                                                                                                          | "pages_show_list and business_management: the admin picks which Pages and Instagram accounts we may manage."                   |
| 4   | Our page "Connected" lists the Page and the Instagram account.                                                                                                                                                                                      | —                                                                                                                                                                                                          | "Connected. The access token is stored encrypted on our server."                                                               |
| 5   | Back in Claude.                                                                                                                                                                                                                                     | Type: _"list_accounts for growistan-venture."_ Claude shows the Facebook Page and the Instagram account as active.                                                                                         | "instagram_basic: we read the connected Instagram account."                                                                    |
| 6   | —                                                                                                                                                                                                                                                   | Type: _"Post the test photo to the Facebook Page and Instagram now with the caption 'Testing Growistan Social – review demo'."_ Claude creates the post, which needs approval, and shows an approval link. | "pages_manage_posts and instagram_content_publish: we publish only what the brand approves."                                   |
| 7   | Open the approval link. The approval page shows a preview per platform. Click **Approve**.                                                                                                                                                          | —                                                                                                                                                                                                          | "A human approves every post before it is published."                                                                          |
| 8   | Back in Claude.                                                                                                                                                                                                                                     | Type: _"get_post for that post."_ Claude shows `published` with two live URLs. Click the **Facebook** URL: the post is on the Page. Then click the **Instagram** URL: the post is on Instagram.            | "The post is live on the Page and on Instagram."                                                                               |
| 9   | On the Facebook post, comment from a **second** account (prepared earlier in another browser profile, then switch back), for example "What are your hours?", and on Instagram "Nice!". Or prepare these comments before recording.                  | —                                                                                                                                                                                                          | —                                                                                                                              |
| 10  | —                                                                                                                                                                                                                                                   | Type: _"list_comments for growistan-venture, refresh."_ Claude lists both comments with the post they belong to.                                                                                           | "pages_read_user_content, pages_read_engagement and instagram_manage_comments: we read comments so the brand can answer them." |
| 11  | —                                                                                                                                                                                                                                                   | Type: _"Reply to the Facebook comment: 'We are open 9 to 6, Monday to Saturday.'"_ Claude shows the reply awaiting approval. Open the link and approve. Show the reply under the comment on Facebook.      | "pages_manage_engagement: replies, also approved by a human first."                                                            |
| 12  | —                                                                                                                                                                                                                                                   | Type: _"Hide the Instagram comment 'Nice!' as spam."_ Claude confirms. Show it hidden on Instagram.                                                                                                        | "instagram_manage_comments: hiding spam."                                                                                      |
| 13  | —                                                                                                                                                                                                                                                   | Type: _"get_metrics for that post."_ Claude shows reach, impressions and reactions for Facebook and Instagram.                                                                                             | "read_insights and instagram_manage_insights: post statistics for the brand's monthly report."                                 |
| 14  | —                                                                                                                                                                                                                                                   | Type: _"Delete the published post from Instagram and Facebook."_ Claude asks for the confirmation text; type it. Claude confirms the deletion. Refresh Instagram: the post is gone.                        | "instagram_manage_contents: the brand can take a post down."                                                                   |
| 15  | Open `https://social.growistan.com/legal/data-deletion` for 3 seconds.                                                                                                                                                                              | —                                                                                                                                                                                                          | "Users can ask for deletion at any time: social.growistan.com/legal/data-deletion."                                            |

Length: about 4 minutes. In each permission's form, write "Shown at 0:xx–0:yy" using the
timestamps of the matching rows.

---

## 2. Threads (issue #28)

Permissions shown: `threads_basic`, `threads_content_publish`, `threads_read_replies`,
`threads_manage_replies`, `threads_manage_insights`, `threads_delete`.

Prepare first: the Threads profile is a Threads tester on the app (App roles → Threads
testers) and you accepted the invite.

| #   | On screen                                                                                                                 | Claude                                                                                                                           | Caption                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1   | claude.ai chat.                                                                                                           | _"Connect link for threads for growistan-venture."_                                                                              | "The profile owner connects Threads to our agency tool."                    |
| 2   | Open the link: the **Threads authorization** screen lists the permissions. Click **Allow**. Our "Connected" page appears. | —                                                                                                                                | "threads_basic: we read the profile name and ID."                           |
| 3   | —                                                                                                                         | _"Post to Threads now: 'Testing Growistan Social – Threads review demo'."_ Approve on the approval page.                         | "threads_content_publish: posts are published after a human approves them." |
| 4   | Claude: `get_post`. Click the URL: the post is on Threads.                                                                | —                                                                                                                                | "Live on Threads."                                                          |
| 5   | Reply to the post from a second Threads account (prepared earlier).                                                       | _"list_comments for growistan-venture, platform threads, refresh."_                                                              | "threads_read_replies: the brand sees replies in one inbox."                |
| 6   | —                                                                                                                         | _"Reply 'Thanks for asking!' to that reply."_ Approve. Show the reply on Threads. Then _"Hide the other reply."_ Show it hidden. | "threads_manage_replies: answer and hide replies."                          |
| 7   | —                                                                                                                         | _"get_metrics for the Threads post."_                                                                                            | "threads_manage_insights: views and likes for the brand's report."          |
| 8   | —                                                                                                                         | _"Delete that Threads post."_ Confirm. Refresh Threads: the post is gone.                                                        | "threads_delete: the brand can take a post down."                           |

---

## 3. Google OAuth verification: Drive, YouTube and Business Profile scopes

Google asks for **one** video showing the consent screen and each sensitive scope in use. The
browser address bar must show the OAuth client ID in the consent URL at least once.

| #   | On screen                                                                                                                                                                                           | Claude                                                                                                                                                                                                                                            | Caption                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | Open `https://social.growistan.com` (home), then the privacy policy link.                                                                                                                           | —                                                                                                                                                                                                                                                 | "Growistan Social: an agency publishing tool. Privacy policy at social.growistan.com/legal/privacy."     |
| 2   | —                                                                                                                                                                                                   | _"Connect link for google_drive for growistan-venture."_ Open it.                                                                                                                                                                                 | —                                                                                                        |
| 3   | The Google consent screen shows **app name "Growistan Social"** and the scope "See and download your Google Drive files". **Zoom on the address bar** (it shows `client_id=…`). Click **Continue**. | —                                                                                                                                                                                                                                                 | "drive.readonly: we read photos and videos from the folder the brand chooses, and never write to Drive." |
| 4   | —                                                                                                                                                                                                   | _"Import the folder Social/Photos from Drive."_ Claude lists the imported photos.                                                                                                                                                                 | "Files are copied into the brand's media library."                                                       |
| 5   | —                                                                                                                                                                                                   | _"Connect link for youtube."_ Open it. The consent screen shows the YouTube scopes. Continue.                                                                                                                                                     | "youtube.upload and youtube.force-ssl: upload the brand's videos and read their statistics."             |
| 6   | —                                                                                                                                                                                                   | _"Post the test video to YouTube as a Short, title 'Growistan Social review demo', public."_ Approve. `get_post`, then click the URL: the Short is live.                                                                                          | "Upload a video the brand approved."                                                                     |
| 7   | —                                                                                                                                                                                                   | _"get_metrics for that video,"_ then _"delete it from YouTube."_ Show it gone in YouTube Studio.                                                                                                                                                  | "Read statistics; delete on request."                                                                    |
| 8   | —                                                                                                                                                                                                   | _"Connect link for gbp."_ The consent screen shows "See, edit, create and delete your Google business listings". Continue, then **choose the location**.                                                                                          | "business.manage: post updates to the locations a business made us Manager of."                          |
| 9   | —                                                                                                                                                                                                   | _"Post a 'What's new' update to the Business Profile: 'Open Saturday 10–4'."_ Approve, then show it on Google Maps or Search for the business. Only once GBP API access is approved; before that, end the video at step 8 and say so in the form. | "Publish an update on the Business Profile."                                                             |

---

## 4. YouTube API audit (only when more than 100 uploads a day are needed, issue #5)

Reuse video 3, steps 5–7. Also show **one** of the brand's Shorts in YouTube Studio's
"Content" list, so the reviewer sees the channel the uploads go to. Caption: "Uploads only to
channels whose owners connected them; no other channel data is stored."

---

## 5. TikTok: app review, then Content Posting API audit (issue #2)

TikTok checks that the **creator** is in control. Show every point below; the
[UX guidelines](https://developers.tiktok.com/doc/content-sharing-guidelines) are what they
check against.

| #   | On screen                                                                                                                                                                                                                                  | Claude                                                                                                                                                         | Caption                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | —                                                                                                                                                                                                                                          | _"Connect link for tiktok for growistan-venture."_ Open it. **TikTok login**, then the authorization screen with the scopes. Authorize. "Connected" appears.   | "user.info.basic: the creator connects their own account."                                              |
| 2   | —                                                                                                                                                                                                                                          | _"Show TikTok's rules for this account."_ (`get_platform_rules`): Claude shows the privacy options TikTok returned and the maximum video length.               | "We read the creator's allowed privacy options and maximum video length from TikTok before every post." |
| 3   | —                                                                                                                                                                                                                                          | _"Post the test video to TikTok, caption 'Growistan Social demo', privacy: only me, comments off, duet and stitch off."_ Claude creates it, awaiting approval. | "The brand chooses who can see each post. There is no default."                                         |
| 4   | Open the approval page. **Pause 3 seconds on each of these:** the TikTok account name, the privacy choice, the interaction settings, the **Music Usage Confirmation** text and the **"may take a few minutes"** notice. Click **Approve**. | —                                                                                                                                                              | "The creator sees the account, privacy, interactions and music confirmation before posting."            |
| 5   | —                                                                                                                                                                                                                                          | _"get_post"_: shows `processing`, then `published`. Open TikTok: the video is there, set to "Only me".                                                         | "video.publish: posted unchanged. We add nothing to the creator's video."                               |
| 6   | —                                                                                                                                                                                                                                          | _"get_metrics for that TikTok post."_                                                                                                                          | "video.list: view counts for the creator's report."                                                     |

Before the audit passes, every post is private: that is expected, and the video should say so.

---

## 6. LinkedIn Community Management API: Standard tier (issue #4)

Record after a few days of use in the Development tier.

| #   | On screen                                                            | Claude                                                                                                                                                       | Caption                                                               |
| --- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| 1   | —                                                                    | _"Connect link for linkedin_org for growistan-venture."_ Open it. **LinkedIn sign-in**, then the consent screen listing the organization permissions. Allow. | "A Page admin connects the company Page."                             |
| 2   | Our "Connected" page lists **Growistan Venture** (the company page). | —                                                                                                                                                            | "rw_organization_admin: we list Pages where this member is an admin." |
| 3   | —                                                                    | _"Post to the Growistan Venture LinkedIn page: text only, 'Hiring a site engineer in Lahore'."_ Approve. Open the URL: it shows on the company page.         | "w_organization_social: text posts."                                  |
| 4   | —                                                                    | Same with the test **photo**, then with the test **video**. Open each URL.                                                                                   | "Image and video posts."                                              |
| 5   | —                                                                    | _"get_metrics for the text post."_                                                                                                                           | "r_organization_social: post statistics for the company's report."    |
| 6   | —                                                                    | _"Delete the text post."_ Confirm. It is gone from the page.                                                                                                 | "Posts can be removed on request."                                    |

---

## 7. Pinterest: upgrade to Standard access (issue #29)

During Trial access, pins go to Pinterest's sandbox. Show the **real** flow anyway:
Pinterest asks to see the integration, not public pins.

| #   | On screen             | Claude                                                                                                                                     | Caption                                                            |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 1   | —                     | _"Connect link for pinterest for growistan-venture."_ Open it. **Pinterest login**, then the consent screen with the scopes. Give access.  | "The business account connects with OAuth."                        |
| 2   | Our "Connected" page. | _"list_accounts"_: Claude shows the Pinterest account and its **boards**.                                                                  | "boards:read and user_accounts:read: the brand chooses the board." |
| 3   | —                     | _"Pin the test photo to the board 'Projects' with title 'Modern kitchen' and link https://growistan.com."_ Approve on the approval page.   | "pins:write: the brand approves every pin."                        |
| 4   | —                     | _"get_post"_: shows the pin ID and the API's reply. With Trial access, say "this went to the Pinterest sandbox, as Trial access requires". | "The integration working end to end: no mock-ups."                 |
| 5   | —                     | _"get_metrics for that pin"_ (empty in the sandbox; say so).                                                                               | "pins:read: statistics once Standard access is granted."           |

---

## X (issue #14)

X has no review video; access is a paid plan. Nothing to record.

# App review text, ready to paste

Platforms ask "how will you use this permission?" for each one. The answers below describe
what the code actually does; paste them as they are, or shorten them. Each answer names the
screen in the screencast that shows it, so record the screencast once
(docs/ACTIONS-FOR-HANZALA.md §1.1) and point to the timestamps.

## About the app (every form)

> Growistan Social is the internal publishing tool of Growistan Ventures, a social media
> agency. Our staff plan posts for the businesses we manage; a business owner connects their
> Facebook Page and Instagram professional account once through Facebook Login for Business,
> choosing which Page to grant. After that our tool schedules and publishes the posts the
> business approved, reads the comments on those posts so our staff can reply, and reads
> post insights for the monthly report we send the business. Every post is approved by a
> person before it goes out unless the business has agreed otherwise. Members of the public
> never use the app. Privacy policy: https://social.growistan.com/legal/privacy. Data
> deletion: https://social.growistan.com/legal/data-deletion.

## Meta (Facebook Pages and Instagram), issue #1

The code requests exactly these permissions (`META_SCOPES` in `src/connect/platforms.ts`).
The comment permissions (`pages_manage_engagement`, `pages_read_user_content`,
`instagram_manage_comments`) are used by the engagement inbox (Milestone D, issue #46): record
the screencast after that is deployed, because Meta checks that each permission is visibly
used.

**pages_show_list**

> After Facebook Login the business owner picks which of their Pages to connect. We list
> the Pages they manage (GET /me/accounts) only to show that choice; we store only the Page
> they pick. Screencast: the "choose a Page" screen.

**pages_read_engagement**

> Needed with pages_manage_posts to read the Page's own posts after we publish them: we read
> back the post id and permalink to show the business a link to the live post, and to check
> whether a post went out after a network failure so it is never published twice.
> Screencast: the published post's link in our tool, opening the post on Facebook.

**pages_manage_posts**

> We publish the posts the business approved to their Page: text, photos, multi-photo posts
> and videos (POST /{page-id}/feed, /photos, /videos), and, only when the business asks
> and confirms, delete a post we published (DELETE /{post-id}). Screencast: a post being
> scheduled, then appearing on the Page.

**pages_manage_engagement**

> Our staff reply to comments on the business's posts from our tool, so that questions from
> customers are answered quickly. Replies are written or approved by a person. Screencast: a
> comment on a published post, our reply, the reply on Facebook.

**pages_read_user_content**

> To show our staff the comments people leave on the business's posts (GET
> /{post-id}/comments), so they can reply or flag complaints to the business. We do not
> collect anything about the commenters beyond what is needed to show and answer the comment.
> Screencast: the comment list in our tool.

**read_insights**

> We read the insights of the posts we published (views, reach, reactions, comments, shares)
> at 1 hour, 24 hours and 7 days after publishing, for the performance report we send the
> business each month. Screencast: the metrics for a published post.

**business_management**

> Facebook Login for Business grants Pages through the business's Business Manager. This
> permission lets us read the Pages and Instagram accounts the business assigned to us in
> that flow. Screencast: the Login for Business dialog showing the business's assets.

**instagram_basic**

> To read the Instagram professional account linked to the connected Page (its id and
> username), so the business sees which account is connected and so we can publish to it.
> Screencast: "Instagram: @account connected" after login.

**instagram_content_publish**

> We publish the approved photos, carousels and Reels to the business's Instagram
> professional account (POST /{ig-user-id}/media and /media_publish). Screencast: a post
> scheduled in our tool appearing on Instagram.

**instagram_manage_comments**

> As for Facebook: our staff see and reply to comments on the business's Instagram posts.
> Screencast: replying to an Instagram comment from our tool.

**instagram_manage_insights**

> We read insights for the Instagram posts we published (views, reach, likes, comments,
> saves, shares) for the monthly report. Screencast: metrics for an Instagram post.

**instagram_manage_contents**

> Only to delete a post we published when the business asks us to and confirms (DELETE
> /{ig-media-id}). Deleting is off by default and every deletion is confirmed by a person.
> Screencast: the confirmation step and the post disappearing.

### Reviewer test account

> Test user: <the test account from ACTIONS §1.1>. It is an admin of the test Page
> "<test Page name>". Sign in at https://social.growistan.com, open the connect link we send
> in the notes, choose the test Page, and you can follow the screencast steps.

## LinkedIn

Member posting (`w_member_social`, `openid`, `profile`, `email`) is a self-serve product: no
review text is needed. Company pages need the Community Management API (issue #4); its form
text is added with that adapter.

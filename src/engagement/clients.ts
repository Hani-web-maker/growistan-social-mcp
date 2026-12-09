import {
  AdapterError,
  call,
  httpKind,
  idOf,
  readJson,
  type FetchFn,
  type PublishAccount,
  type Support,
} from '../adapters/types.js';
import { graphError, type Graph } from '../adapters/meta/graph.js';
import { THREADS_API } from '../adapters/threads.js';

/**
 * Engagement clients (#35): read comments and reviews, reply, hide. Official APIs only, with the
 * permissions the connect flows already ask for. One client per platform; platforms whose API
 * has no comment access say so (not_supported with a source). Design: docs/design/manager.md
 */

export interface RemoteComment {
  remoteId: string;
  /** The comment this one answers; null for a top-level comment. */
  parentRemoteId: string | null;
  authorId: string | null;
  authorName: string | null;
  text: string;
  createdAt: Date;
  hidden: boolean;
  /** Written by the connected account itself (our own reply). */
  mine: boolean;
}

export interface RemoteReview {
  remoteId: string;
  authorName: string | null;
  /** 1–5 stars. */
  rating: number;
  text: string;
  createdAt: Date;
  replyText: string | null;
}

export interface EngagementClient {
  readonly platform: string;
  readonly comments: Support;
  readonly hide: Support;
  readonly reviews: Support;
  /** Comments (and replies) on one published post, newest first. */
  listComments?(account: PublishAccount, postRemoteId: string): Promise<RemoteComment[]>;
  /** Answer a comment; returns the reply's id. */
  replyToComment?(
    account: PublishAccount,
    c: { remoteId: string; postRemoteId: string },
    text: string,
  ): Promise<string>;
  hideComment?(account: PublishAccount, remoteId: string, hidden: boolean): Promise<void>;
  listReviews?(account: PublishAccount): Promise<RemoteReview[]>;
  replyToReview?(account: PublishAccount, reviewRemoteId: string, text: string): Promise<void>;
}

const no = (reason: string, docUrl: string): Support => ({ supported: false, reason, docUrl });
const yes: Support = { supported: true };
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const date = (v: unknown): Date => {
  const d = new Date(typeof v === 'string' || typeof v === 'number' ? v : NaN);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
};

async function json(
  fetchFn: FetchFn,
  url: string | URL,
  init: RequestInit,
  what: string,
): Promise<Record<string, unknown>> {
  const res = await call(fetchFn, url, init, what);
  const body = await readJson(res);
  if (!res.ok) {
    const e = body.error as { message?: string } | string | undefined;
    const msg = typeof e === 'string' ? e : (e?.message ?? `HTTP ${res.status}`);
    const kind = httpKind(res.status);
    throw new AdapterError(
      kind,
      `${what}: ${msg}`,
      kind === 'auth' || kind === 'permission'
        ? 'Reconnect the account with get_connect_link (the engagement permission may be missing).'
        : kind === 'invalid'
          ? 'Check the item still exists and the text is allowed.'
          : 'Will retry automatically.',
      kind === 'rate_limited' ? 15 * 60_000 : undefined,
      `http_${res.status}`,
    );
  }
  return body;
}

// ---------------- Facebook Pages ----------------
// GET /{post-id}/comments, POST /{comment-id}/comments, POST /{comment-id}?is_hidden=true
// https://developers.facebook.com/docs/graph-api/reference/object/comments/
// https://developers.facebook.com/docs/graph-api/reference/comment/

export class FacebookEngagement implements EngagementClient {
  readonly platform = 'facebook';
  readonly comments = yes;
  readonly hide = yes;
  readonly reviews = no(
    'Facebook Page recommendations cannot be answered through the Graph API.',
    'https://developers.facebook.com/docs/graph-api/reference/page/ratings/',
  );
  constructor(private readonly graph: Graph) {}

  async listComments(account: PublishAccount, postId: string): Promise<RemoteComment[]> {
    const body = await this.graph.get(
      `/${postId}/comments`,
      account.token,
      {
        filter: 'stream',
        order: 'reverse_chronological',
        limit: '100',
        fields: 'id,message,from{id,name},created_time,is_hidden,parent{id}',
      },
      'Facebook comments',
    );
    return ((body.data ?? []) as Array<Record<string, unknown>>).map((c) => {
      const from = (c.from ?? {}) as Record<string, unknown>;
      const parent = (c.parent ?? {}) as Record<string, unknown>;
      return {
        remoteId: String(c.id),
        parentRemoteId: str(parent.id),
        authorId: str(from.id),
        authorName: str(from.name),
        text: String(c.message ?? ''),
        createdAt: date(c.created_time),
        hidden: c.is_hidden === true,
        mine: str(from.id) === account.remoteId,
      };
    });
  }

  async replyToComment(
    account: PublishAccount,
    c: { remoteId: string },
    text: string,
  ): Promise<string> {
    const r = await this.graph.post(
      `/${c.remoteId}/comments`,
      account.token,
      { message: text },
      'Facebook reply',
    );
    return idOf(r.id, 'Facebook reply');
  }

  async hideComment(account: PublishAccount, remoteId: string, hidden: boolean): Promise<void> {
    await this.graph.post(
      `/${remoteId}`,
      account.token,
      { is_hidden: String(hidden) },
      'Facebook hide comment',
    );
  }
}

// ---------------- Instagram ----------------
// GET /{ig-media-id}/comments, POST /{ig-comment-id}/replies, POST /{ig-comment-id}?hide=true
// https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments
// https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-comment

export class InstagramEngagement implements EngagementClient {
  readonly platform = 'instagram';
  readonly comments = yes;
  readonly hide = yes;
  readonly reviews = no(
    'Instagram has no reviews.',
    'https://developers.facebook.com/docs/instagram-platform/',
  );
  constructor(private readonly graph: Graph) {}

  async listComments(account: PublishAccount, mediaId: string): Promise<RemoteComment[]> {
    const body = await this.graph.get(
      `/${mediaId}/comments`,
      account.token,
      {
        limit: '50',
        fields:
          'id,text,username,timestamp,hidden,from{id,username},replies{id,text,username,timestamp,hidden,from{id,username}}',
      },
      'Instagram comments',
    );
    const out: RemoteComment[] = [];
    const add = (c: Record<string, unknown>, parent: string | null) => {
      const from = (c.from ?? {}) as Record<string, unknown>;
      out.push({
        remoteId: String(c.id),
        parentRemoteId: parent,
        authorId: str(from.id),
        authorName: str(c.username) ?? str(from.username),
        text: String(c.text ?? ''),
        createdAt: date(c.timestamp),
        hidden: c.hidden === true,
        mine: str(from.id) === account.remoteId,
      });
    };
    for (const c of (body.data ?? []) as Array<Record<string, unknown>>) {
      add(c, null);
      const replies = ((c.replies as Record<string, unknown> | undefined)?.data ?? []) as Array<
        Record<string, unknown>
      >;
      for (const r of replies) add(r, String(c.id));
    }
    return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async replyToComment(
    account: PublishAccount,
    c: { remoteId: string },
    text: string,
  ): Promise<string> {
    const r = await this.graph.post(
      `/${c.remoteId}/replies`,
      account.token,
      { message: text },
      'Instagram reply',
    );
    return idOf(r.id, 'Instagram reply');
  }

  async hideComment(account: PublishAccount, remoteId: string, hidden: boolean): Promise<void> {
    await this.graph.post(
      `/${remoteId}`,
      account.token,
      { hide: String(hidden) },
      'Instagram hide comment',
    );
  }
}

// ---------------- Threads ----------------
// GET /{media-id}/conversation, reply = POST /me/threads (reply_to_id) + /me/threads_publish,
// hide = POST /{reply-id}/manage_reply?hide=true (threads_read_replies, threads_manage_replies)
// https://developers.facebook.com/docs/threads/reply-management

export class ThreadsEngagement implements EngagementClient {
  readonly platform = 'threads';
  readonly comments = yes;
  readonly hide = yes;
  readonly reviews = no('Threads has no reviews.', 'https://developers.facebook.com/docs/threads/');
  constructor(private readonly fetchFn: FetchFn) {}

  private async graph(
    method: 'GET' | 'POST',
    path: string,
    token: string,
    params: Record<string, string>,
    what: string,
  ): Promise<Record<string, unknown>> {
    const u = new URL(`${THREADS_API}${path}`);
    if (method === 'GET') for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await call(
      this.fetchFn,
      u,
      {
        method,
        headers: { Authorization: `Bearer ${token}` },
        ...(method === 'POST' ? { body: new URLSearchParams(params) } : {}),
      },
      what,
    );
    const body = await readJson(res);
    if (!res.ok || body.error) throw graphError(res.status, body, what);
    return body;
  }

  async listComments(account: PublishAccount, mediaId: string): Promise<RemoteComment[]> {
    const body = await this.graph(
      'GET',
      `/${mediaId}/conversation`,
      account.token,
      {
        fields: 'id,text,username,timestamp,hide_status,is_reply_owned_by_me,replied_to',
        reverse: 'true',
      },
      'Threads replies',
    );
    return ((body.data ?? []) as Array<Record<string, unknown>>).map((c) => {
      const to = str((c.replied_to as Record<string, unknown> | undefined)?.id);
      return {
        remoteId: String(c.id),
        parentRemoteId: to && to !== mediaId ? to : null,
        authorId: null,
        authorName: str(c.username),
        text: String(c.text ?? ''),
        createdAt: date(c.timestamp),
        hidden: c.hide_status === 'HIDDEN',
        mine: c.is_reply_owned_by_me === true,
      };
    });
  }

  async replyToComment(
    account: PublishAccount,
    c: { remoteId: string },
    text: string,
  ): Promise<string> {
    const container = await this.graph(
      'POST',
      '/me/threads',
      account.token,
      { media_type: 'TEXT', text, reply_to_id: c.remoteId },
      'Threads reply container',
    );
    const published = await this.graph(
      'POST',
      '/me/threads_publish',
      account.token,
      { creation_id: idOf(container.id, 'Threads reply container') },
      'Threads reply publish',
    );
    return idOf(published.id, 'Threads reply');
  }

  async hideComment(account: PublishAccount, remoteId: string, hidden: boolean): Promise<void> {
    await this.graph(
      'POST',
      `/${remoteId}/manage_reply`,
      account.token,
      { hide: String(hidden) },
      'Threads hide reply',
    );
  }
}

// ---------------- YouTube ----------------
// commentThreads.list, comments.insert (parentId), comments.setModerationStatus (rejected hides)
// https://developers.google.com/youtube/v3/docs/commentThreads/list
// https://developers.google.com/youtube/v3/docs/comments/insert
// https://developers.google.com/youtube/v3/docs/comments/setModerationStatus

const YT = 'https://www.googleapis.com/youtube/v3';

export class YouTubeEngagement implements EngagementClient {
  readonly platform = 'youtube';
  readonly comments = yes;
  readonly hide = yes;
  readonly reviews = no('YouTube has no reviews.', 'https://developers.google.com/youtube/v3');
  constructor(private readonly fetchFn: FetchFn) {}

  async listComments(account: PublishAccount, videoId: string): Promise<RemoteComment[]> {
    const u = new URL(`${YT}/commentThreads`);
    u.searchParams.set('part', 'snippet,replies');
    u.searchParams.set('videoId', videoId);
    u.searchParams.set('order', 'time');
    u.searchParams.set('maxResults', '50');
    u.searchParams.set('textFormat', 'plainText');
    const body = await json(
      this.fetchFn,
      u,
      { headers: { Authorization: `Bearer ${account.token}` } },
      'YouTube comments',
    );
    const out: RemoteComment[] = [];
    const add = (c: Record<string, unknown>, parent: string | null) => {
      const s = (c.snippet ?? {}) as Record<string, unknown>;
      const channel = str((s.authorChannelId as Record<string, unknown> | undefined)?.value);
      out.push({
        remoteId: String(c.id),
        parentRemoteId: parent,
        authorId: channel,
        authorName: str(s.authorDisplayName),
        text: String(s.textOriginal ?? s.textDisplay ?? ''),
        createdAt: date(s.publishedAt),
        hidden: s.moderationStatus === 'rejected',
        mine: channel !== null && channel === account.remoteId,
      });
    };
    for (const t of (body.items ?? []) as Array<Record<string, unknown>>) {
      const top = ((t.snippet as Record<string, unknown> | undefined)?.topLevelComment ??
        {}) as Record<string, unknown>;
      add(top, null);
      const replies = ((t.replies as Record<string, unknown> | undefined)?.comments ?? []) as Array<
        Record<string, unknown>
      >;
      for (const r of replies) add(r, String(top.id));
    }
    return out;
  }

  async replyToComment(
    account: PublishAccount,
    c: { remoteId: string },
    text: string,
  ): Promise<string> {
    const body = await json(
      this.fetchFn,
      `${YT}/comments?part=snippet`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ snippet: { parentId: c.remoteId, textOriginal: text } }),
      },
      'YouTube reply',
    );
    return idOf(body.id, 'YouTube reply');
  }

  async hideComment(account: PublishAccount, remoteId: string, hidden: boolean): Promise<void> {
    const u = new URL(`${YT}/comments/setModerationStatus`);
    u.searchParams.set('id', remoteId);
    u.searchParams.set('moderationStatus', hidden ? 'rejected' : 'published');
    await json(
      this.fetchFn,
      u,
      { method: 'POST', headers: { Authorization: `Bearer ${account.token}` } },
      'YouTube hide comment',
    );
  }
}

// ---------------- Google Business Profile reviews ----------------
// accounts.locations.reviews.list and .updateReply (Business Profile APIs, v4)
// https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews

const GBP_V4 = 'https://mybusiness.googleapis.com/v4';
const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

export class GbpEngagement implements EngagementClient {
  readonly platform = 'gbp';
  readonly comments = no(
    'Business Profile posts have no comments; customers leave reviews instead.',
    'https://developers.google.com/my-business/content/review-data',
  );
  readonly hide = no(
    'Reviews cannot be hidden; a business can only reply (or flag a review in Business Profile).',
    'https://support.google.com/business/answer/4596773',
  );
  readonly reviews = yes;
  constructor(private readonly fetchFn: FetchFn) {}

  async listReviews(account: PublishAccount): Promise<RemoteReview[]> {
    const u = new URL(`${GBP_V4}/${account.remoteId}/reviews`);
    u.searchParams.set('pageSize', '50');
    u.searchParams.set('orderBy', 'updateTime desc');
    const body = await json(
      this.fetchFn,
      u,
      { headers: { Authorization: `Bearer ${account.token}` } },
      'Business Profile reviews',
    );
    return ((body.reviews ?? []) as Array<Record<string, unknown>>).map((r) => ({
      remoteId: String(r.reviewId ?? r.name),
      authorName: str((r.reviewer as Record<string, unknown> | undefined)?.displayName),
      rating: STARS[String(r.starRating)] ?? 0,
      text: String(r.comment ?? ''),
      createdAt: date(r.createTime),
      replyText: str((r.reviewReply as Record<string, unknown> | undefined)?.comment),
    }));
  }

  async replyToReview(account: PublishAccount, reviewId: string, text: string): Promise<void> {
    await json(
      this.fetchFn,
      `${GBP_V4}/${account.remoteId}/reviews/${encodeURIComponent(reviewId)}/reply`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: text }),
      },
      'Business Profile review reply',
    );
  }
}

// ---------------- LinkedIn company pages ----------------
// Comments API: GET/POST /rest/socialActions/{post-urn}/comments (r/w_organization_social)
// https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/comments-api

export class LinkedInOrgEngagement implements EngagementClient {
  readonly platform = 'linkedin_org';
  readonly comments = yes;
  readonly hide = no(
    'The LinkedIn Comments API can read, create and delete comments but not hide them.',
    'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/comments-api',
  );
  readonly reviews = no(
    'LinkedIn pages have no reviews.',
    'https://learn.microsoft.com/en-us/linkedin/',
  );
  constructor(
    private readonly apiVersion: string,
    private readonly fetchFn: FetchFn,
  ) {}

  private headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': this.apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    };
  }

  async listComments(account: PublishAccount, postUrn: string): Promise<RemoteComment[]> {
    const body = await json(
      this.fetchFn,
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}/comments?count=100`,
      { headers: this.headers(account.token) },
      'LinkedIn comments',
    );
    return ((body.elements ?? []) as Array<Record<string, unknown>>)
      .map((c) => {
        const actor = str(c.actor);
        return {
          remoteId: String(c.$URN ?? c.commentUrn ?? c.id),
          parentRemoteId: str(c.parentComment),
          authorId: actor,
          authorName: null,
          text: String((c.message as Record<string, unknown> | undefined)?.text ?? ''),
          createdAt: date((c.created as Record<string, unknown> | undefined)?.time),
          hidden: false,
          mine: actor === account.remoteId,
        };
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async replyToComment(
    account: PublishAccount,
    c: { remoteId: string; postRemoteId: string },
    text: string,
  ): Promise<string> {
    const res = await call(
      this.fetchFn,
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(c.postRemoteId)}/comments`,
      {
        method: 'POST',
        headers: this.headers(account.token),
        body: JSON.stringify({
          actor: account.remoteId,
          object: c.postRemoteId,
          parentComment: c.remoteId,
          message: { text },
        }),
      },
      'LinkedIn reply',
    );
    const body = await readJson(res);
    if (!res.ok) {
      const kind = httpKind(res.status);
      throw new AdapterError(
        kind,
        `LinkedIn reply: ${String(body.message ?? `HTTP ${res.status}`)}`,
        kind === 'auth' || kind === 'permission'
          ? 'Reconnect the page with get_connect_link (a page admin).'
          : 'Check the comment still exists.',
      );
    }
    return idOf(body.$URN ?? body.commentUrn ?? res.headers.get('x-restli-id'), 'LinkedIn reply');
  }
}

/** Platforms without comment or review access through their official API, and why. */
export const NOT_SUPPORTED: Record<string, { reason: string; docUrl: string }> = {
  linkedin: {
    reason:
      'Comments on personal LinkedIn posts need the r_member_social permission, which LinkedIn does not grant to new apps.',
    docUrl: 'https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access',
  },
  tiktok: {
    reason:
      "TikTok's Content Posting API has no comment access; comments are answered in the TikTok app.",
    docUrl: 'https://developers.tiktok.com/doc/content-posting-api-get-started',
  },
  pinterest: {
    reason: 'The Pinterest API has no endpoints for comments on Pins.',
    docUrl: 'https://developers.pinterest.com/docs/api/v5/',
  },
  x: {
    reason:
      'Reading replies on X needs the search endpoints of a paid X API plan; replies are answered in the X app.',
    docUrl: 'https://docs.x.com/x-api/posts/search/introduction',
  },
};

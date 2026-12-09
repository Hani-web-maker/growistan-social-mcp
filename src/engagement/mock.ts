import type { PublishAccount, Support } from '../adapters/types.js';
import type { EngagementClient, RemoteComment, RemoteReview } from './clients.js';

/**
 * In-memory engagement for the mock platform (tests and the acceptance run): comments are
 * added with `comment()`, reviews with `review()`; replies and hides are recorded.
 */
export class MockEngagement implements EngagementClient {
  constructor(readonly platform: string = 'mock') {}
  readonly comments: Support = { supported: true };
  readonly hide: Support = { supported: true };
  readonly reviews: Support = { supported: true };
  readonly byPost = new Map<string, RemoteComment[]>();
  readonly reviewList: RemoteReview[] = [];
  readonly replies: Array<{ to: string; text: string }> = [];
  readonly hidden = new Set<string>();
  failNext: Error | null = null;
  private seq = 0;

  /** Strictly increasing times, so newest-first order is deterministic. */
  private stamp(): Date {
    return new Date(Date.UTC(2026, 11, 1) + this.seq * 60_000);
  }

  comment(postRemoteId: string, c: Partial<RemoteComment> & { text: string }): RemoteComment {
    this.seq += 1;
    const full: RemoteComment = {
      remoteId: `c${this.seq}`,
      parentRemoteId: null,
      authorId: `user-${this.seq}`,
      authorName: `Person ${this.seq}`,
      createdAt: this.stamp(),
      hidden: false,
      mine: false,
      ...c,
    };
    this.byPost.set(postRemoteId, [full, ...(this.byPost.get(postRemoteId) ?? [])]);
    return full;
  }

  review(r: Partial<RemoteReview> & { rating: number; text: string }): RemoteReview {
    this.seq += 1;
    const full: RemoteReview = {
      remoteId: `r${this.seq}`,
      authorName: `Reviewer ${this.seq}`,
      createdAt: this.stamp(),
      replyText: null,
      ...r,
    };
    this.reviewList.unshift(full);
    return full;
  }

  private check(): void {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
  }

  async listComments(_a: PublishAccount, postRemoteId: string): Promise<RemoteComment[]> {
    this.check();
    return (this.byPost.get(postRemoteId) ?? []).map((c) => ({
      ...c,
      hidden: this.hidden.has(c.remoteId),
    }));
  }

  async replyToComment(
    a: PublishAccount,
    c: { remoteId: string; postRemoteId: string },
    text: string,
  ): Promise<string> {
    this.check();
    this.replies.push({ to: c.remoteId, text });
    return this.comment(c.postRemoteId, {
      text,
      parentRemoteId: c.remoteId,
      authorId: a.remoteId,
      authorName: 'Brand',
      mine: true,
    }).remoteId;
  }

  async hideComment(_a: PublishAccount, remoteId: string, hidden: boolean): Promise<void> {
    this.check();
    if (hidden) this.hidden.add(remoteId);
    else this.hidden.delete(remoteId);
  }

  async listReviews(): Promise<RemoteReview[]> {
    this.check();
    return this.reviewList.map((r) => ({ ...r }));
  }

  async replyToReview(_a: PublishAccount, reviewId: string, text: string): Promise<void> {
    this.check();
    this.replies.push({ to: reviewId, text });
    const r = this.reviewList.find((x) => x.remoteId === reviewId);
    if (r) r.replyText = text;
  }
}

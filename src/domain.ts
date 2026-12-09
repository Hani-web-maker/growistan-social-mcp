/** Platforms we can publish to. `mock` exists only when ENABLE_MOCK_PLATFORM=true. */
export const PUBLISH_PLATFORMS = [
  'facebook',
  'instagram',
  'linkedin',
  'linkedin_org',
  'gbp',
  'youtube',
  'tiktok',
  'pinterest',
  'threads',
  'x',
  'mock',
] as const;
export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number];

/** Account kinds that can be connected to a brand. */
export const CONNECT_PLATFORMS = [
  'facebook',
  'linkedin',
  'google_drive',
  'linkedin_org',
  'gbp',
  'youtube',
  'tiktok',
  'pinterest',
  'threads',
  'x',
] as const;
export type ConnectPlatform = (typeof CONNECT_PLATFORMS)[number];

export type AccountPlatform = PublishPlatform | 'google_drive';

export type TargetStatus =
  | 'draft'
  | 'pending_approval'
  | 'scheduled'
  | 'publishing'
  | 'retry_wait'
  | 'published'
  | 'failed'
  | 'missed'
  | 'cancelled'
  | 'needs_review'
  | 'rejected'
  /** Was published, then removed from the platform with delete_published_post. */
  | 'deleted';

export type PostStatus =
  | 'draft'
  | 'pending_approval'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'partially_published'
  | 'failed'
  | 'cancelled'
  | 'rejected'
  | 'needs_review'
  | 'missed'
  | 'deleted';

/** Content for one target after per-platform overrides are applied. */
export interface TargetContent {
  caption: string;
  title?: string;
  link?: string;
  first_comment?: string;
  alt_text?: string;
  media_ids: string[];
}

export interface Actor {
  /** Claude OAuth client id, a human email or `system:<job>`. */
  id: string;
  type: 'claude' | 'human' | 'system';
  /** Google email of the human who authorised the Claude connection. */
  email?: string;
  requestId?: string;
}

/** Aggregate a post's status from its targets' statuses. */
export function aggregatePostStatus(statuses: TargetStatus[]): PostStatus {
  if (statuses.length === 0) return 'draft';
  const all = (s: TargetStatus) => statuses.every((x) => x === s);
  const some = (s: TargetStatus) => statuses.includes(s);
  if (all('draft')) return 'draft';
  if (all('cancelled')) return 'cancelled';
  if (all('rejected')) return 'rejected';
  if (some('pending_approval')) return 'pending_approval';
  if (some('publishing')) return 'publishing';
  if (some('needs_review')) return 'needs_review';
  const live = statuses.filter((s) => s !== 'cancelled' && s !== 'deleted');
  if (live.length === 0) return 'deleted'; // every published target was deleted
  if (live.every((s) => s === 'published'))
    return some('deleted') ? 'partially_published' : 'published';
  if (live.some((s) => s === 'scheduled' || s === 'retry_wait')) return 'scheduled';
  if (live.some((s) => s === 'published')) return 'partially_published';
  if (live.every((s) => s === 'missed')) return 'missed';
  return 'failed';
}

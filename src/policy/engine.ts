import { DateTime } from 'luxon';
import { HUMAN_ONLY, type Classification } from '../engagement/classify.js';
import { sharesNearImage } from '../lib/similarity.js';
import type { Autonomy, Policy } from './schema.js';

/**
 * The policy engine. Pure functions only: no I/O, no clock, no randomness.
 * The server calls it on every write; the model's good behaviour is never the only guard.
 */

export interface PlannedTarget {
  /** Stable key for messages, e.g. the account id. */
  key: string;
  platform: string;
  /** UTC publish time; null for drafts. */
  scheduledAt: Date | null;
  /** Final caption for this target (after per-platform overrides). */
  caption: string;
  /** Every other text that will be published: title, first comment, alt text. */
  otherTexts: string[];
  mediaHashes: string[];
  /** Perceptual hashes of the images (similar-looking pictures, not only identical bytes). */
  mediaPhashes: string[];
}

export interface ExistingTarget {
  postId: string;
  platform: string;
  scheduledAt: Date;
  captionNorm: string;
  mediaHashes: string[];
  mediaPhashes: string[];
}

export type Requested = 'publish' | 'draft';
export type Outcome = 'publish' | 'pending_approval' | 'draft' | 'blocked';

export interface Violation {
  code:
    | 'kill_switch'
    | 'brand_paused'
    | 'banned_word'
    | 'missing_disclaimer'
    | 'daily_cap'
    | 'too_close'
    | 'duplicate';
  message: string;
  fix: string;
  target?: string;
}

export interface PolicyInput {
  policy: Policy;
  timezone: string;
  brandPaused: boolean;
  globalKill: boolean;
  requested: Requested;
  targets: PlannedTarget[];
  /** Live targets of this brand (pending/scheduled/publishing/published) near the planned times. */
  existing: ExistingTarget[];
  /** When updating a post, its own existing targets are ignored. */
  ignorePostId?: string;
}

export interface PolicyDecision {
  outcome: Outcome;
  autonomy: Autonomy;
  violations: Violation[];
  notes: string[];
}

const AUTONOMY_RANK: Record<Autonomy, number> = { drafts_only: 0, approve_first: 1, full_auto: 2 };
const REVIEW_RANK = { off: 0, positive_only: 1, all: 2 } as const;

/** Regulated brands can never be fully automatic. */
export function effectiveAutonomy(policy: Policy): Autonomy {
  if (policy.regulated && policy.autonomy === 'full_auto') return 'approve_first';
  return policy.autonomy;
}

export function capFor(policy: Policy, platform: string): number | undefined {
  return policy.max_posts_per_day[platform] ?? policy.max_posts_per_day['default'];
}

/** Lowercase, NFKC, strip URLs, punctuation and emoji, collapse whitespace. */
export function normalizeCaption(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}#@\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Jaccard similarity of word sets, 0..1. Two empty captions are not similar (media decides). */
export function captionSimilarity(a: string, b: string): number {
  const wa = new Set(a.split(' ').filter(Boolean));
  const wb = new Set(b.split(' ').filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter += 1;
  return inter / (wa.size + wb.size - inter);
}

export const DUPLICATE_THRESHOLD = 0.9;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Banned words/phrases found in `text`, matched case-insensitively on word boundaries. */
export function findBannedWords(text: string, banned: string[]): string[] {
  const hay = text.normalize('NFKC');
  const hits: string[] = [];
  for (const word of banned) {
    const w = word.normalize('NFKC').trim();
    if (!w) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(w)}(?![\\p{L}\\p{N}])`, 'iu');
    if (re.test(hay)) hits.push(word);
  }
  return hits;
}

function squash(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function missingDisclaimers(caption: string, required: string[]): string[] {
  const hay = squash(caption);
  return required.filter((d) => !hay.includes(squash(d)));
}

function localDay(d: Date, tz: string): string {
  return DateTime.fromJSDate(d, { zone: tz }).toISODate() ?? '';
}

function fmtLocal(d: Date, tz: string): string {
  return DateTime.fromJSDate(d, { zone: tz }).toFormat("yyyy-LL-dd HH:mm '(UTC'ZZ')'");
}

export function evaluatePost(input: PolicyInput): PolicyDecision {
  const { policy, timezone: tz } = input;
  const autonomy = effectiveAutonomy(policy);
  const violations: Violation[] = [];
  const notes: string[] = [];
  const existing = input.existing.filter((e) => e.postId !== input.ignorePostId);

  // Content rules apply to drafts too: they are reported, but only block real publishing.
  for (const t of input.targets) {
    const texts = [t.caption, ...t.otherTexts].join('\n');
    for (const w of findBannedWords(texts, policy.banned_words)) {
      violations.push({
        code: 'banned_word',
        target: t.key,
        message: `${t.platform}: the text contains the banned word "${w}".`,
        fix: `Rewrite the ${t.platform} caption/first comment without "${w}".`,
      });
    }
    for (const d of missingDisclaimers(t.caption, policy.required_disclaimers)) {
      violations.push({
        code: 'missing_disclaimer',
        target: t.key,
        message: `${t.platform}: the required disclaimer is missing.`,
        fix: `Add this exact text to the ${t.platform} caption: "${d}"`,
      });
    }
  }

  const wantsPublish = input.requested === 'publish' && autonomy !== 'drafts_only';
  if (input.requested === 'publish' && autonomy === 'drafts_only') {
    notes.push('This brand is drafts_only: the post was saved as a draft for a human to publish.');
  }

  if (wantsPublish) {
    if (input.globalKill) {
      violations.push({
        code: 'kill_switch',
        message: 'The global kill switch is on: nothing can be published or scheduled.',
        fix: 'Save it as a draft (when: {type: "draft"}). A Growistan admin must turn the kill switch off.',
      });
    }
    if (input.brandPaused) {
      violations.push({
        code: 'brand_paused',
        message: 'This brand is paused: nothing can be published or scheduled.',
        fix: 'Save it as a draft, or ask a human to resume the brand (resume_brand).',
      });
    }

    // Daily caps per platform per brand-local day, counting this request too.
    const counts = new Map<string, number>();
    for (const e of existing) {
      const k = `${e.platform}|${localDay(e.scheduledAt, tz)}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const t of input.targets) {
      if (!t.scheduledAt) continue;
      const day = localDay(t.scheduledAt, tz);
      const k = `${t.platform}|${day}`;
      const n = (counts.get(k) ?? 0) + 1;
      counts.set(k, n);
      const cap = capFor(policy, t.platform);
      if (cap !== undefined && n > cap) {
        violations.push({
          code: 'daily_cap',
          target: t.key,
          message: `${t.platform}: this would be post ${n} on ${day}; the brand allows ${cap} per day.`,
          fix: `Pick another day for ${t.platform}, or use when: {type: "next_slot"}.`,
        });
      }

      // Spacing against already-planned posts on the same platform.
      const minMs = policy.min_minutes_between_posts * 60_000;
      if (minMs > 0) {
        const clash = existing.find(
          (e) =>
            e.platform === t.platform &&
            Math.abs(e.scheduledAt.getTime() - t.scheduledAt!.getTime()) < minMs,
        );
        if (clash) {
          const earliest = new Date(clash.scheduledAt.getTime() + minMs);
          violations.push({
            code: 'too_close',
            target: t.key,
            message: `${t.platform}: another post is planned at ${fmtLocal(clash.scheduledAt, tz)}; posts must be ${policy.min_minutes_between_posts} min apart.`,
            fix: `Schedule ${t.platform} at or after ${fmtLocal(earliest, tz)} (or ${policy.min_minutes_between_posts} min before the other post).`,
          });
        }
      }

      // Near-duplicate caption or identical media on the same platform within the window.
      if (policy.duplicate_window_days > 0) {
        const windowMs = policy.duplicate_window_days * 86_400_000;
        const norm = normalizeCaption(t.caption);
        let why = '';
        const dup = existing.find((e) => {
          if (
            e.platform !== t.platform ||
            Math.abs(e.scheduledAt.getTime() - t.scheduledAt!.getTime()) > windowMs
          )
            return false;
          if (captionSimilarity(norm, e.captionNorm) >= DUPLICATE_THRESHOLD)
            why = 'nearly the same caption';
          else if (e.mediaHashes.some((h) => t.mediaHashes.includes(h)))
            why = 'the same media file';
          else if (sharesNearImage(t.mediaPhashes, e.mediaPhashes))
            why = 'a photo that looks the same';
          return why !== '';
        });
        if (dup) {
          violations.push({
            code: 'duplicate',
            target: t.key,
            message: `${t.platform}: this repeats post ${dup.postId} (${fmtLocal(dup.scheduledAt, tz)}) with ${why}; the brand blocks repeats within ${policy.duplicate_window_days} days.`,
            fix: 'Write a clearly different caption and use different media.',
          });
        }
      }
    }
  }

  let outcome: Outcome;
  if (!wantsPublish) outcome = 'draft';
  else if (violations.length > 0) outcome = 'blocked';
  else if (autonomy === 'approve_first') outcome = 'pending_approval';
  else outcome = 'publish';

  if (policy.regulated && policy.autonomy === 'full_auto') {
    notes.push('Regulated brand: approval is always required, whatever the autonomy setting.');
  }
  return { outcome, autonomy, violations, notes };
}

/** Delete gate: allowed only when the brand permits it and the confirm string is exact. */
export function checkDelete(
  policy: Policy,
  postId: string,
  confirm: string | undefined,
): { allowed: true } | { allowed: false; message: string; fix: string } {
  if (!policy.can_delete) {
    return {
      allowed: false,
      message: 'This brand does not allow deleting published posts (can_delete is false).',
      fix: 'Ask a human to delete it on the platform, or to enable can_delete with set_policy (needs human approval).',
    };
  }
  const expected = `DELETE ${postId}`;
  if (confirm !== expected) {
    return {
      allowed: false,
      message: 'The confirm string does not match.',
      fix: `Pass confirm: "${expected}" exactly.`,
    };
  }
  return { allowed: true };
}

export type ReplyDecision =
  | { decision: 'send' }
  | { decision: 'draft'; reason: string }
  | { decision: 'block'; reason: string; fix: string };

/**
 * May this reply go out without a human? Negative, legal and sensitive items are always drafted
 * for approval, whatever the policy; so is everything for approve_first and drafts_only brands.
 * Otherwise can_reply_comments / can_reply_reviews decide: off drafts everything,
 * positive_only sends replies to positive items, all sends the rest.
 */
export function replyDecision(
  policy: Policy,
  item: { kind: 'comment' | 'review'; classification: Classification },
  text: string,
): ReplyDecision {
  const banned = findBannedWords(text, policy.banned_words);
  if (banned.length)
    return {
      decision: 'block',
      reason: `The reply contains the banned word "${banned[0]}".`,
      fix: `Rewrite the reply without "${banned[0]}".`,
    };
  if (item.classification === 'spam')
    return {
      decision: 'block',
      reason: 'This looks like spam; replying would boost it.',
      fix: 'Hide it with hide_comment instead (where the platform allows).',
    };
  if (HUMAN_ONLY.includes(item.classification))
    return {
      decision: 'draft',
      reason: `It is ${item.classification}: such replies always go to a human for approval.`,
    };
  const autonomy = effectiveAutonomy(policy);
  if (autonomy !== 'full_auto')
    return {
      decision: 'draft',
      reason: `The brand is ${autonomy}: replies need a human's approval.`,
    };
  const setting = item.kind === 'review' ? policy.can_reply_reviews : policy.can_reply_comments;
  const field = item.kind === 'review' ? 'can_reply_reviews' : 'can_reply_comments';
  if (setting === 'off')
    return { decision: 'draft', reason: `The brand's ${field} is off: replies need approval.` };
  if (setting === 'positive_only' && item.classification !== 'positive')
    return {
      decision: 'draft',
      reason: `The brand's ${field} is positive_only and this ${item.kind} is ${item.classification}.`,
    };
  return { decision: 'send' };
}

/** Which fields a policy change loosens (those need a human) and which it tightens. */
export function diffPolicy(
  before: Policy,
  after: Policy,
): { loosened: string[]; tightened: string[] } {
  const loosened: string[] = [];
  const tightened: string[] = [];
  const cmp = (field: string, delta: number) => {
    if (delta > 0) loosened.push(field);
    else if (delta < 0) tightened.push(field);
  };

  cmp('autonomy', AUTONOMY_RANK[after.autonomy] - AUTONOMY_RANK[before.autonomy]);

  const platforms = new Set([
    ...Object.keys(before.max_posts_per_day),
    ...Object.keys(after.max_posts_per_day),
    'default',
  ]);
  for (const p of [...platforms].sort()) {
    const b = capFor(before, p) ?? Infinity;
    const a = capFor(after, p) ?? Infinity;
    cmp(`max_posts_per_day.${p}`, a === b ? 0 : a > b ? 1 : -1);
  }

  cmp(
    'min_minutes_between_posts',
    before.min_minutes_between_posts - after.min_minutes_between_posts,
  );
  cmp('duplicate_window_days', before.duplicate_window_days - after.duplicate_window_days);

  const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const bw = lower(before.banned_words);
  const aw = lower(after.banned_words);
  if ([...bw].some((w) => !aw.has(w))) loosened.push('banned_words');
  if ([...aw].some((w) => !bw.has(w))) tightened.push('banned_words');

  const bd = new Set(before.required_disclaimers);
  const ad = new Set(after.required_disclaimers);
  if ([...bd].some((d) => !ad.has(d))) loosened.push('required_disclaimers');
  if ([...ad].some((d) => !bd.has(d))) tightened.push('required_disclaimers');

  cmp('regulated', Number(before.regulated) - Number(after.regulated));
  cmp('can_delete', Number(after.can_delete) - Number(before.can_delete));
  cmp(
    'can_reply_reviews',
    REVIEW_RANK[after.can_reply_reviews] - REVIEW_RANK[before.can_reply_reviews],
  );
  cmp(
    'can_reply_comments',
    REVIEW_RANK[after.can_reply_comments] - REVIEW_RANK[before.can_reply_comments],
  );
  return { loosened, tightened };
}

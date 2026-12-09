import { describe, expect, it } from 'vitest';
import {
  captionSimilarity,
  capFor,
  checkDelete,
  diffPolicy,
  effectiveAutonomy,
  evaluatePost,
  findBannedWords,
  missingDisclaimers,
  normalizeCaption,
  replyDecision,
  type ExistingTarget,
  type PlannedTarget,
  type PolicyInput,
} from '../../src/policy/engine.js';
import { DEFAULT_POLICY, PolicySchema, type Policy } from '../../src/policy/schema.js';
import type { Classification } from '../../src/engagement/classify.js';

const TZ = 'Asia/Karachi';
const at = (iso: string) => new Date(iso);
const policy = (p: Partial<Policy> = {}): Policy => PolicySchema.parse({ ...p });

function target(p: Partial<PlannedTarget> = {}): PlannedTarget {
  return {
    key: 'acc-fb',
    platform: 'facebook',
    scheduledAt: at('2026-12-08T05:00:00Z'),
    caption: 'Fresh kitchen renovation finished this week in DHA Lahore',
    otherTexts: [],
    mediaHashes: ['m1'],
    mediaPhashes: ['f0f0f0f0f0f0f0f0'],
    ...p,
  };
}

function existing(p: Partial<ExistingTarget> = {}): ExistingTarget {
  return {
    postId: 'old-post',
    platform: 'facebook',
    scheduledAt: at('2026-12-08T01:00:00Z'),
    captionNorm: normalizeCaption('Something completely different about bathrooms'),
    mediaHashes: ['other'],
    mediaPhashes: ['0123456789abcdef'],
    ...p,
  };
}

function input(p: Partial<PolicyInput> = {}): PolicyInput {
  return {
    policy: policy({ autonomy: 'full_auto' }),
    timezone: TZ,
    brandPaused: false,
    globalKill: false,
    requested: 'publish',
    targets: [target()],
    existing: [],
    ...p,
  };
}

describe('schema defaults', () => {
  it('defaults to approve_first with conservative settings', () => {
    expect(DEFAULT_POLICY.autonomy).toBe('approve_first');
    expect(DEFAULT_POLICY.can_delete).toBe(false);
    expect(DEFAULT_POLICY.can_reply_reviews).toBe('off');
    expect(DEFAULT_POLICY.can_reply_comments).toBe('off');
    expect(DEFAULT_POLICY.max_posts_per_day).toEqual({ default: 3 });
  });
  it('rejects unknown keys', () => {
    expect(() => PolicySchema.parse({ autonomy: 'full_auto', yolo: true })).toThrow();
  });
});

describe('effectiveAutonomy', () => {
  it('forces regulated full_auto brands to approve_first', () => {
    expect(effectiveAutonomy(policy({ autonomy: 'full_auto', regulated: true }))).toBe(
      'approve_first',
    );
  });
  it('keeps drafts_only for regulated brands', () => {
    expect(effectiveAutonomy(policy({ autonomy: 'drafts_only', regulated: true }))).toBe(
      'drafts_only',
    );
  });
  it('keeps full_auto when not regulated', () => {
    expect(effectiveAutonomy(policy({ autonomy: 'full_auto' }))).toBe('full_auto');
  });
});

describe('text helpers', () => {
  it('normalizes captions', () => {
    expect(normalizeCaption('Hello, WORLD!! 🎉 https://x.com/a  #Tag')).toBe('hello world #tag');
  });
  it('computes similarity', () => {
    expect(captionSimilarity('a b c', 'a b c')).toBe(1);
    expect(captionSimilarity('a b', 'c d')).toBe(0);
    expect(captionSimilarity('', 'a')).toBe(0);
    expect(captionSimilarity('a b c d', 'a b c e')).toBeCloseTo(0.6);
  });
  it('finds banned words on word boundaries, case-insensitive, with unicode', () => {
    expect(findBannedWords('We offer the CHEAPEST rates', ['cheapest'])).toEqual(['cheapest']);
    expect(findBannedWords('scheapestly', ['cheapest'])).toEqual([]);
    expect(findBannedWords('best deal guaranteed!', ['deal guaranteed'])).toEqual([
      'deal guaranteed',
    ]);
    expect(findBannedWords('سستا مال', ['سستا'])).toEqual(['سستا']);
    expect(findBannedWords('a (b) c', ['(b)', '  ', 'a.c'])).toEqual(['(b)']);
    expect(findBannedWords('price is $5.00', ['$5.00'])).toEqual(['$5.00']);
  });
  it('detects missing disclaimers ignoring case and spacing', () => {
    expect(missingDisclaimers('Great!  Results   may vary.', ['results may vary.'])).toEqual([]);
    expect(missingDisclaimers('Great!', ['Results may vary.'])).toEqual(['Results may vary.']);
  });
  it('resolves caps with default fallback', () => {
    expect(capFor(policy({ max_posts_per_day: { instagram: 1, default: 2 } }), 'instagram')).toBe(
      1,
    );
    expect(capFor(policy({ max_posts_per_day: { default: 2 } }), 'linkedin')).toBe(2);
    expect(capFor(policy({ max_posts_per_day: {} }), 'linkedin')).toBeUndefined();
  });
});

describe('evaluatePost outcomes', () => {
  it('publishes under full_auto with no violations', () => {
    const d = evaluatePost(input());
    expect(d).toMatchObject({ outcome: 'publish', autonomy: 'full_auto', violations: [] });
  });
  it('needs approval under approve_first', () => {
    expect(evaluatePost(input({ policy: policy() })).outcome).toBe('pending_approval');
  });
  it('needs approval for regulated brands even when full_auto, with a note', () => {
    const d = evaluatePost(input({ policy: policy({ autonomy: 'full_auto', regulated: true }) }));
    expect(d.outcome).toBe('pending_approval');
    expect(d.notes.join(' ')).toMatch(/Regulated/);
  });
  it('downgrades to draft under drafts_only, with a note', () => {
    const d = evaluatePost(input({ policy: policy({ autonomy: 'drafts_only' }) }));
    expect(d.outcome).toBe('draft');
    expect(d.notes[0]).toMatch(/drafts_only/);
  });
  it('saves drafts even when paused or killed', () => {
    const d = evaluatePost(input({ requested: 'draft', brandPaused: true, globalKill: true }));
    expect(d.outcome).toBe('draft');
    expect(d.violations).toEqual([]);
  });
  it('blocks on the global kill switch', () => {
    const d = evaluatePost(input({ globalKill: true }));
    expect(d.outcome).toBe('blocked');
    expect(d.violations.map((v) => v.code)).toEqual(['kill_switch']);
  });
  it('blocks a paused brand', () => {
    const d = evaluatePost(input({ brandPaused: true }));
    expect(d.violations.map((v) => v.code)).toEqual(['brand_paused']);
  });
});

describe('content rules', () => {
  it('blocks banned words in caption and other texts', () => {
    const d = evaluatePost(
      input({
        policy: policy({ autonomy: 'full_auto', banned_words: ['guaranteed', 'free'] }),
        targets: [target({ caption: 'Guaranteed results', otherTexts: ['Free quote in bio'] })],
      }),
    );
    expect(d.outcome).toBe('blocked');
    expect(d.violations.filter((v) => v.code === 'banned_word')).toHaveLength(2);
    expect(d.violations[0]!.fix).toMatch(/Rewrite/);
  });
  it('reports banned words on drafts without blocking them', () => {
    const d = evaluatePost(
      input({
        requested: 'draft',
        policy: policy({ banned_words: ['guaranteed'] }),
        targets: [target({ caption: 'guaranteed' })],
      }),
    );
    expect(d.outcome).toBe('draft');
    expect(d.violations).toHaveLength(1);
  });
  it('requires disclaimers in every target caption', () => {
    const d = evaluatePost(
      input({
        policy: policy({ autonomy: 'full_auto', required_disclaimers: ['Ad.'] }),
        targets: [target(), target({ key: 'acc-ig', platform: 'instagram', caption: 'x Ad.' })],
      }),
    );
    expect(d.violations).toHaveLength(1);
    expect(d.violations[0]).toMatchObject({ code: 'missing_disclaimer', target: 'acc-fb' });
    expect(d.violations[0]!.fix).toContain('"Ad."');
  });
});

describe('scheduling rules', () => {
  it('enforces daily caps per platform per brand-local day, including this request', () => {
    const p = policy({
      autonomy: 'full_auto',
      max_posts_per_day: { facebook: 1, default: 5 },
      min_minutes_between_posts: 0,
    });
    // 2026-12-07T20:00Z is 2026-12-08 01:00 in Karachi, the same local day as the target.
    const d = evaluatePost(
      input({ policy: p, existing: [existing({ scheduledAt: at('2026-12-07T20:00:00Z') })] }),
    );
    expect(d.violations.map((v) => v.code)).toEqual(['daily_cap']);
    expect(d.violations[0]!.message).toMatch(/2026-12-08/);
  });
  it('does not count posts from another local day', () => {
    const p = policy({
      autonomy: 'full_auto',
      max_posts_per_day: { facebook: 1 },
      min_minutes_between_posts: 0,
    });
    // 2026-12-07T18:00Z is 2026-12-07 23:00 in Karachi: previous day.
    const d = evaluatePost(
      input({ policy: p, existing: [existing({ scheduledAt: at('2026-12-07T18:00:00Z') })] }),
    );
    expect(d.outcome).toBe('publish');
  });
  it('counts two same-platform targets in one request', () => {
    const p = policy({
      autonomy: 'full_auto',
      max_posts_per_day: { facebook: 1 },
      min_minutes_between_posts: 0,
    });
    const d = evaluatePost(input({ policy: p, targets: [target(), target({ key: 'acc-fb2' })] }));
    expect(d.violations).toHaveLength(1);
    expect(d.violations[0]!.target).toBe('acc-fb2');
  });
  it('treats a platform with no cap and no default as unlimited', () => {
    const p = policy({
      autonomy: 'full_auto',
      max_posts_per_day: {},
      min_minutes_between_posts: 0,
    });
    const d = evaluatePost(
      input({ policy: p, existing: [existing(), existing(), existing(), existing()] }),
    );
    expect(d.outcome).toBe('publish');
  });
  it('enforces minimum spacing and suggests the earliest time', () => {
    const p = policy({ autonomy: 'full_auto', min_minutes_between_posts: 90 });
    const d = evaluatePost(
      input({ policy: p, existing: [existing({ scheduledAt: at('2026-12-08T04:00:00Z') })] }),
    );
    expect(d.violations.map((v) => v.code)).toEqual(['too_close']);
    expect(d.violations[0]!.fix).toContain('2026-12-08 10:30');
  });
  it('allows other platforms at the same time and skips spacing when 0', () => {
    const d1 = evaluatePost(
      input({
        existing: [existing({ platform: 'linkedin', scheduledAt: at('2026-12-08T05:00:00Z') })],
      }),
    );
    expect(d1.outcome).toBe('publish');
    const d2 = evaluatePost(
      input({
        policy: policy({ autonomy: 'full_auto', min_minutes_between_posts: 0 }),
        existing: [existing({ scheduledAt: at('2026-12-08T05:00:00Z') })],
      }),
    );
    expect(d2.outcome).toBe('publish');
  });
  it('blocks near-duplicate captions within the window', () => {
    const d = evaluatePost(
      input({
        existing: [
          existing({
            scheduledAt: at('2026-12-01T05:00:00Z'),
            captionNorm: normalizeCaption(target().caption + '!'),
          }),
        ],
      }),
    );
    expect(d.violations.map((v) => v.code)).toEqual(['duplicate']);
  });
  it('blocks reused media within the window', () => {
    const d = evaluatePost(
      input({
        existing: [existing({ scheduledAt: at('2026-12-01T05:00:00Z'), mediaHashes: ['m1'] })],
      }),
    );
    expect(d.violations.map((v) => v.code)).toEqual(['duplicate']);
  });
  it('blocks a similar-looking photo (perceptual hash) within the window', () => {
    // 3 bits differ from the planned image: a resize or re-encode of the same photo.
    const d = evaluatePost(
      input({
        existing: [
          existing({ scheduledAt: at('2026-12-01T05:00:00Z'), mediaPhashes: ['f0f0f0f0f0f0f0f7'] }),
        ],
      }),
    );
    expect(d.violations.map((v) => v.code)).toEqual(['duplicate']);
    expect(d.violations[0]!.message).toContain('a photo that looks the same');
  });
  it('allows a different photo (perceptual hash far apart)', () => {
    const d = evaluatePost(
      input({
        existing: [
          existing({ scheduledAt: at('2026-12-01T05:00:00Z'), mediaPhashes: ['0f0f0f0f0f0f0f0f'] }),
        ],
      }),
    );
    expect(d.outcome).toBe('publish');
  });
  it('names the reason for a repeated caption or file', () => {
    const cap = evaluatePost(
      input({
        existing: [
          existing({
            scheduledAt: at('2026-12-01T05:00:00Z'),
            captionNorm: normalizeCaption(target().caption),
          }),
        ],
      }),
    );
    expect(cap.violations[0]!.message).toContain('nearly the same caption');
    const file = evaluatePost(
      input({
        existing: [existing({ scheduledAt: at('2026-12-01T05:00:00Z'), mediaHashes: ['m1'] })],
      }),
    );
    expect(file.violations[0]!.message).toContain('the same media file');
  });
  it('allows duplicates outside the window, on other platforms, or when disabled', () => {
    const old = existing({ scheduledAt: at('2026-10-01T05:00:00Z'), mediaHashes: ['m1'] });
    expect(evaluatePost(input({ existing: [old] })).outcome).toBe('publish');
    const otherPlatform = existing({
      platform: 'instagram',
      scheduledAt: at('2026-12-01T05:00:00Z'),
      mediaHashes: ['m1'],
    });
    expect(evaluatePost(input({ existing: [otherPlatform] })).outcome).toBe('publish');
    const p = policy({ autonomy: 'full_auto', duplicate_window_days: 0 });
    const recent = existing({ scheduledAt: at('2026-12-01T05:00:00Z'), mediaHashes: ['m1'] });
    expect(evaluatePost(input({ policy: p, existing: [recent] })).outcome).toBe('publish');
  });
  it('ignores the post being updated', () => {
    const own = existing({
      postId: 'me',
      scheduledAt: at('2026-12-08T05:00:00Z'),
      mediaHashes: ['m1'],
    });
    expect(evaluatePost(input({ existing: [own], ignorePostId: 'me' })).outcome).toBe('publish');
  });
  it('still enforces caps if the brand time zone is invalid (all posts share one bucket)', () => {
    const p = policy({
      autonomy: 'full_auto',
      max_posts_per_day: { facebook: 1 },
      min_minutes_between_posts: 0,
    });
    const d = evaluatePost(input({ policy: p, timezone: 'Not/AZone', existing: [existing()] }));
    expect(d.violations.map((v) => v.code)).toEqual(['daily_cap']);
  });
  it('skips scheduling rules for targets without a time', () => {
    const d = evaluatePost(
      input({ targets: [target({ scheduledAt: null })], existing: [existing()] }),
    );
    expect(d.outcome).toBe('publish');
  });
});

describe('checkDelete', () => {
  it('is blocked by default', () => {
    expect(checkDelete(DEFAULT_POLICY, 'p1', 'DELETE p1')).toMatchObject({ allowed: false });
  });
  it('needs the exact confirm string', () => {
    const p = policy({ can_delete: true });
    const r = checkDelete(p, 'p1', 'delete p1');
    expect(r).toMatchObject({ allowed: false });
    expect(r.allowed ? '' : r.fix).toContain('DELETE p1');
    expect(checkDelete(p, 'p1', undefined).allowed).toBe(false);
    expect(checkDelete(p, 'p1', 'DELETE p1')).toEqual({ allowed: true });
  });
});

describe('replyDecision', () => {
  const auto = (p: Partial<Policy> = {}) => policy({ autonomy: 'full_auto', ...p });
  const comment = (classification: Classification) => ({
    kind: 'comment' as const,
    classification,
  });
  const review = (classification: Classification) => ({ kind: 'review' as const, classification });

  it('always drafts negative, legal and sensitive items, whatever the policy', () => {
    const all = auto({ can_reply_comments: 'all', can_reply_reviews: 'all' });
    for (const c of ['negative', 'legal', 'sensitive'] as const) {
      expect(replyDecision(all, comment(c), 'Sorry to hear that').decision).toBe('draft');
      expect(replyDecision(all, review(c), 'Sorry to hear that').decision).toBe('draft');
    }
  });
  it('drafts everything for approve_first and drafts_only brands', () => {
    const r = replyDecision(policy({ can_reply_comments: 'all' }), comment('positive'), 'Thanks!');
    expect(r).toEqual({
      decision: 'draft',
      reason: "The brand is approve_first: replies need a human's approval.",
    });
    expect(
      replyDecision(
        policy({ autonomy: 'drafts_only', can_reply_comments: 'all' }),
        comment('question'),
        'x',
      ).decision,
    ).toBe('draft');
  });
  it('follows can_reply_comments / can_reply_reviews for full_auto brands', () => {
    expect(replyDecision(auto(), comment('positive'), 'Thanks!')).toEqual({
      decision: 'draft',
      reason: "The brand's can_reply_comments is off: replies need approval.",
    });
    const pos = auto({ can_reply_comments: 'positive_only', can_reply_reviews: 'positive_only' });
    expect(replyDecision(pos, comment('positive'), 'Thanks!').decision).toBe('send');
    expect(replyDecision(pos, comment('question'), 'Yes, we do.')).toMatchObject({
      decision: 'draft',
      reason: "The brand's can_reply_comments is positive_only and this comment is question.",
    });
    expect(replyDecision(pos, review('positive'), 'Thank you!').decision).toBe('send');
    expect(replyDecision(pos, review('neutral'), 'Thank you.').decision).toBe('draft');
    const all = auto({ can_reply_comments: 'all' });
    expect(replyDecision(all, comment('question'), 'Yes, we do.').decision).toBe('send');
    expect(replyDecision(all, comment('neutral'), 'Thanks.').decision).toBe('send');
    expect(replyDecision(all, review('positive'), 'Thanks.').decision).toBe('draft'); // reviews still off
  });
  it('blocks banned words and replies to spam', () => {
    const all = auto({ can_reply_comments: 'all', banned_words: ['cheapest'] });
    expect(replyDecision(all, comment('question'), 'We are the CHEAPEST in town')).toEqual({
      decision: 'block',
      reason: 'The reply contains the banned word "cheapest".',
      fix: 'Rewrite the reply without "cheapest".',
    });
    expect(replyDecision(all, comment('spam'), 'Thanks')).toMatchObject({
      decision: 'block',
      fix: 'Hide it with hide_comment instead (where the platform allows).',
    });
  });
});

describe('diffPolicy', () => {
  it('reports no change for identical policies', () => {
    expect(diffPolicy(DEFAULT_POLICY, DEFAULT_POLICY)).toEqual({ loosened: [], tightened: [] });
  });
  it('detects every loosening', () => {
    const before = policy({
      autonomy: 'approve_first',
      max_posts_per_day: { instagram: 1, default: 2 },
      min_minutes_between_posts: 60,
      duplicate_window_days: 30,
      banned_words: ['cheap'],
      required_disclaimers: ['Ad.'],
      regulated: true,
    });
    const after = policy({
      autonomy: 'full_auto',
      max_posts_per_day: { default: 5 },
      min_minutes_between_posts: 10,
      duplicate_window_days: 7,
      banned_words: [],
      required_disclaimers: [],
      regulated: false,
      can_delete: true,
      can_reply_reviews: 'all',
      can_reply_comments: 'positive_only',
    });
    const d = diffPolicy(before, after);
    expect(d.tightened).toEqual([]);
    expect(d.loosened).toEqual([
      'autonomy',
      'max_posts_per_day.default',
      'max_posts_per_day.instagram',
      'min_minutes_between_posts',
      'duplicate_window_days',
      'banned_words',
      'required_disclaimers',
      'regulated',
      'can_delete',
      'can_reply_reviews',
      'can_reply_comments',
    ]);
  });
  it('detects tightening, and treats a removed cap as unlimited', () => {
    const before = policy({
      max_posts_per_day: {},
      can_delete: true,
      can_reply_reviews: 'all',
      can_reply_comments: 'all',
    });
    const after = policy({
      autonomy: 'drafts_only',
      max_posts_per_day: { facebook: 2 },
      banned_words: ['x'],
      required_disclaimers: ['Ad.'],
      regulated: true,
      min_minutes_between_posts: 120,
      duplicate_window_days: 60,
    });
    const d = diffPolicy(before, after);
    expect(d.loosened).toEqual([]);
    expect(d.tightened).toEqual(
      expect.arrayContaining([
        'autonomy',
        'max_posts_per_day.facebook',
        'banned_words',
        'required_disclaimers',
        'regulated',
        'can_delete',
        'can_reply_reviews',
        'can_reply_comments',
        'min_minutes_between_posts',
        'duplicate_window_days',
      ]),
    );
    expect(diffPolicy(after, before).loosened).toContain('max_posts_per_day.facebook');
  });
  it('compares banned words case-insensitively', () => {
    const d = diffPolicy(policy({ banned_words: ['Cheap'] }), policy({ banned_words: ['cheap'] }));
    expect(d).toEqual({ loosened: [], tightened: [] });
  });
});

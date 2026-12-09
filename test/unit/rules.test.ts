import { describe, expect, it } from 'vitest';
import { compactRules, RULES, rulesFor } from '../../src/rules/platforms.js';
import {
  charCount,
  countHashtags,
  validateForPlatform,
  type MediaFacts,
} from '../../src/rules/validate.js';

const img = (p: Partial<MediaFacts> = {}): MediaFacts => ({
  id: 'm1',
  kind: 'image',
  mime: 'image/jpeg',
  width: 1080,
  height: 1350,
  bytes: 500_000,
  ...p,
});
const codes = (xs: { code: string }[]) => xs.map((x) => x.code);

describe('rules data', () => {
  it('has a source for every fact', () => {
    for (const r of Object.values(RULES)) {
      expect(r.caption_max.source).toBeTruthy();
      if (r.image) expect(r.image.max_bytes.source).toBeTruthy();
      for (const v of Object.values(r.video?.formats ?? {}))
        expect(v.max_bytes.source).toBeTruthy();
    }
  });
  it('exposes a compact view and rejects unknown platforms', () => {
    expect(compactRules('instagram')).toMatchObject({ caption_max: 2200, links_clickable: false });
    expect(compactRules('facebook')).toMatchObject({ image: { ratio: undefined } });
    expect(() => rulesFor('myspace')).toThrow();
  });
});

describe('helpers', () => {
  it('counts hashtags and characters correctly', () => {
    expect(countHashtags('#one two #three a#b C# #fünf')).toBe(3);
    expect(charCount('😀😀')).toBe(2);
  });
});

describe('validateForPlatform', () => {
  it('accepts a good Instagram post', () => {
    expect(validateForPlatform('instagram', { caption: 'Hello' }, [img()])).toEqual([]);
  });
  it('requires media on Instagram', () => {
    expect(codes(validateForPlatform('instagram', { caption: 'x' }, []))).toEqual([
      'media_required',
    ]);
  });
  it('rejects long captions with the exact overage', () => {
    const r = validateForPlatform('instagram', { caption: 'a'.repeat(2205) }, [img()]);
    expect(r[0]).toMatchObject({ code: 'caption_too_long', severity: 'error' });
    expect(r[0]!.fix).toContain('5 characters');
  });
  it('limits hashtags and mentions on Instagram', () => {
    const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ');
    const mentions = Array.from({ length: 21 }, (_, i) => `@u${i}`).join(' ');
    expect(
      codes(validateForPlatform('instagram', { caption: `${tags} ${mentions}` }, [img()])),
    ).toEqual(['too_many_hashtags', 'too_many_mentions']);
  });
  it('warns that Instagram links are not clickable', () => {
    const r = validateForPlatform('instagram', { caption: 'see https://x.com' }, [img()]);
    expect(r[0]).toMatchObject({ code: 'link_not_clickable', severity: 'warning' });
    expect(r[0]!.fix).toMatch(/link in bio/);
    expect(
      codes(validateForPlatform('instagram', { caption: 'x', link: 'https://x.com' }, [img()])),
    ).toEqual(['link_not_clickable']);
  });
  it('flags Instagram crops, conversions, resizes and compression as auto-fixable', () => {
    const r = validateForPlatform('instagram', { caption: 'x' }, [
      img({ mime: 'image/png', width: 3000, height: 1000, bytes: 20_000_000 }),
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ severity: 'auto_fix', code: 'needs_rendition', media_id: 'm1' });
    expect(r[0]!.message).toMatch(
      /convert image\/png to JPEG.*crop to 1\.91:1.*resize to 1440px.*compress below 8 MB/,
    );
    expect(r[0]!.fix).toMatch(/prepare_media/);
    const tall = validateForPlatform('instagram', { caption: 'x' }, [
      img({ width: 1080, height: 1920 }),
    ]);
    expect(tall[0]!.message).toMatch(/crop to 4:5/);
  });
  it('rejects images that are too small for Instagram', () => {
    expect(
      codes(validateForPlatform('instagram', { caption: 'x' }, [img({ width: 200, height: 250 })])),
    ).toEqual(['image_too_small']);
  });
  it('enforces carousel maximums and checks video length', () => {
    // Instagram carousels take up to 20 items (content-publishing guide, checked 2026-12-08).
    const twenty = Array.from({ length: 20 }, (_, i) => img({ id: `m${i}` }));
    expect(codes(validateForPlatform('instagram', { caption: 'x' }, twenty))).toEqual([]);
    const many = Array.from({ length: 21 }, (_, i) => img({ id: `m${i}` }));
    expect(codes(validateForPlatform('instagram', { caption: 'x' }, many))).toEqual([
      'too_many_media',
    ]);
    expect(
      codes(
        validateForPlatform('facebook', { caption: 'x' }, [
          img({ kind: 'video', mime: 'video/mp4', durationMs: 500 }),
        ]),
      ),
    ).toEqual(['video_too_short', 'needs_rendition']);
  });
  it('rejects empty posts and allows text-only Facebook and LinkedIn posts', () => {
    expect(codes(validateForPlatform('facebook', { caption: '  ' }, []))).toEqual(['empty_post']);
    expect(validateForPlatform('facebook', { caption: 'hi' }, [])).toEqual([]);
    expect(validateForPlatform('facebook', { caption: '', link: 'https://x.com' }, [])).toEqual([]);
    expect(validateForPlatform('linkedin', { caption: 'hi' }, [])).toEqual([]);
  });
  it('checks LinkedIn pixel limits and first comment length', () => {
    const r = validateForPlatform('linkedin', { caption: 'x', first_comment: 'b'.repeat(3001) }, [
      img({ width: 4000, height: 10000 }),
    ]);
    expect(codes(r)).toEqual(['first_comment_too_long', 'needs_rendition']);
    expect(r[1]!.message).toMatch(/reduce resolution/);
  });
});

describe('new platforms', () => {
  const vid = (p: Partial<MediaFacts> = {}): MediaFacts => ({
    id: 'v1',
    kind: 'video',
    mime: 'video/mp4',
    width: 1080,
    height: 1920,
    bytes: 5_000_000,
    durationMs: 20_000,
    ...p,
  });

  const errs = (xs: { code: string; severity: string }[]) =>
    xs.filter((x) => x.severity === 'error').map((x) => x.code);

  it('has rules for every publish platform', () => {
    for (const p of ['linkedin_org', 'gbp', 'youtube', 'tiktok', 'pinterest', 'threads', 'x']) {
      expect(rulesFor(p).platform).toBe(p);
    }
    expect(rulesFor('linkedin_org').caption_max.value).toBe(rulesFor('linkedin').caption_max.value);
    expect(compactRules('youtube')).toMatchObject({ image: null, media_required: true });
  });

  it('requires a TikTok privacy choice and refuses invalid values', () => {
    expect(errs(validateForPlatform('tiktok', { caption: 'x' }, [vid()]))).toEqual([
      'privacy_required',
    ]);
    expect(
      errs(validateForPlatform('tiktok', { caption: 'x', privacy: 'followers' }, [vid()])),
    ).toEqual([]);
    expect(
      errs(validateForPlatform('tiktok', { caption: 'x', privacy: 'unlisted' }, [vid()])),
    ).toEqual(['privacy_invalid']);
    expect(
      errs(validateForPlatform('youtube', { caption: 'x', privacy: 'unlisted' }, [vid()])),
    ).toEqual([]);
    expect(errs(validateForPlatform('youtube', { caption: 'x' }, [vid()]))).toEqual([]);
    expect(errs(validateForPlatform('facebook', { caption: 'x', privacy: 'public' }, []))).toEqual([
      'option_unsupported',
    ]);
  });

  it('keeps per-platform options on their platform', () => {
    expect(
      codes(
        validateForPlatform('instagram', { caption: 'x', interactions: { duet: true } }, [img()]),
      ),
    ).toEqual(['option_unsupported']);
    expect(errs(validateForPlatform('x', { caption: 'x', call_to_action: 'BOOK' }, []))).toEqual([
      'option_unsupported',
    ]);
  });

  it('is video only on YouTube and TikTok', () => {
    const yt = validateForPlatform('youtube', { caption: 'x' }, [img()]);
    expect(errs(yt)).toEqual(['image_not_supported']);
    expect(yt.find((x) => x.code === 'image_not_supported')!.message).toContain('video only');
    const none = validateForPlatform('youtube', { caption: 'x' }, []);
    expect(none[0]).toMatchObject({
      code: 'media_required',
      message: 'YouTube channel posts need a video.',
    });
    expect(
      codes(
        validateForPlatform('tiktok', { caption: 'x', privacy: 'public' }, [
          vid(),
          vid({ id: 'v2' }),
        ]),
      ),
    ).toContain('too_many_media');
    expect(
      codes(
        validateForPlatform('tiktok', { caption: 'x', privacy: 'public' }, [
          vid({ durationMs: 200_000 }),
        ]),
      ),
    ).toContain('video_too_long');
  });

  it('allows one photo and no video on Business Profile, and a link for buttons other than CALL', () => {
    expect(errs(validateForPlatform('gbp', { caption: 'Open late' }, [img()]))).toEqual([]);
    expect(errs(validateForPlatform('gbp', { caption: 'x' }, [img(), img({ id: 'm2' })]))).toEqual([
      'too_many_media',
    ]);
    expect(errs(validateForPlatform('gbp', { caption: 'x' }, [vid()]))).toEqual([
      'video_not_supported',
    ]);
    expect(errs(validateForPlatform('gbp', { caption: 'x', call_to_action: 'BOOK' }, []))).toEqual([
      'cta_needs_link',
    ]);
    expect(errs(validateForPlatform('gbp', { caption: 'x', call_to_action: 'CALL' }, []))).toEqual(
      [],
    );
    expect(
      codes(
        validateForPlatform('gbp', { caption: 'See https://a.test', link: 'https://a.test' }, []),
      ),
    ).toEqual(['link_not_clickable']);
    expect(errs(validateForPlatform('gbp', { caption: 'a'.repeat(1501) }, []))).toEqual([
      'caption_too_long',
    ]);
  });

  it('applies Pinterest, Threads and X limits', () => {
    expect(errs(validateForPlatform('pinterest', { caption: 'x' }, []))).toEqual([
      'media_required',
    ]);
    expect(errs(validateForPlatform('pinterest', { caption: 'a'.repeat(801) }, [img()]))).toEqual([
      'caption_too_long',
    ]);
    const six = Array.from({ length: 6 }, (_, i) => img({ id: `m${i}` }));
    expect(errs(validateForPlatform('pinterest', { caption: 'x' }, six))).toEqual([
      'too_many_media',
    ]);
    expect(errs(validateForPlatform('threads', { caption: 'a'.repeat(500) }, []))).toEqual([]);
    expect(errs(validateForPlatform('threads', { caption: 'a'.repeat(501) }, []))).toEqual([
      'caption_too_long',
    ]);
    expect(
      errs(validateForPlatform('threads', { caption: 'x' }, [img({ width: 300, height: 300 })])),
    ).toContain('image_too_small');
    expect(errs(validateForPlatform('threads', { caption: 'x' }, [img(), vid()]))).toEqual([]);
    expect(errs(validateForPlatform('x', { caption: 'a'.repeat(281) }, []))).toEqual([
      'caption_too_long',
    ]);
    expect(errs(validateForPlatform('x', { caption: 'x' }, [img(), vid()]))).toContain(
      'video_must_be_alone',
    );
  });
});

describe('platform names that are object properties', () => {
  it('are unknown platforms, not prototype lookups', async () => {
    const { rulesFor } = await import('../../src/rules/platforms.js');
    const { platformAccess } = await import('../../src/rules/access.js');
    const { loadConfig } = await import('../../src/config.js');
    const { testEnv } = await import('../helpers.js');
    const cfg = loadConfig(testEnv());
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(() => rulesFor(name)).toThrow(/No rules/);
      expect(platformAccess(cfg, name)).toEqual({ platform: name, access: 'disabled' });
    }
  });
});

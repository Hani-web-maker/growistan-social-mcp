/**
 * Platform rules: the single source of truth for validate_post and prepare_media,
 * also exposed to Claude as the `rules://platforms` resource.
 *
 * Every number has a source URL. `verified: false` means we could not confirm it against
 * the live official page while building (see docs/VERIFY.md); the value is our best
 * reading of the docs and is deliberately on the conservative side.
 */

export const RULES_VERSION = '2026-12-07.1';

export interface Fact<T> {
  value: T;
  source: string;
  verified: boolean;
}

// VERIFY: every fact(...) below without `true` as third argument is unverified; each is listed in docs/VERIFY.md.
const fact = <T>(value: T, source: string, verified = false): Fact<T> => ({
  value,
  source,
  verified,
});

export interface ImageRules {
  /** MIME types the platform accepts. We always deliver `output_mime`. */
  accepted_mimes: Fact<string[]>;
  output_mime: 'image/jpeg';
  max_bytes: Fact<number>;
  /** width / height */
  min_ratio?: Fact<number>;
  max_ratio?: Fact<number>;
  min_width?: Fact<number>;
  max_width: Fact<number>;
  max_pixels?: Fact<number>;
}

export interface PlatformRules {
  platform: string;
  label: string;
  caption_max: Fact<number>;
  hashtags_max?: Fact<number>;
  mentions_max?: Fact<number>;
  media_required: boolean;
  first_comment: Fact<boolean>;
  links_clickable_in_caption: Fact<boolean>;
  link_advice?: string;
  image: ImageRules;
  carousel: { min: number; max: Fact<number> };
  /** Video publishing is Phase 1 hardening; rules are recorded now. */
  video_publishing_supported: boolean;
  rate_limits: Array<{ what: string; limit: Fact<number>; window: string }>;
  notes: string[];
}

const FB_PHOTOS = 'https://developers.facebook.com/docs/graph-api/reference/page/photos/';
const FB_FEED = 'https://developers.facebook.com/docs/graph-api/reference/page/feed/';
const IG_PUB = 'https://developers.facebook.com/docs/instagram-platform/content-publishing/';
const IG_MEDIA =
  'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media';
const IG_LIMIT =
  'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit';
const LI_POSTS =
  'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api';
const LI_IMAGES =
  'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api';
const LI_MULTI =
  'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/multiimage-post-api';

export const RULES: Record<string, PlatformRules> = {
  facebook: {
    platform: 'facebook',
    label: 'Facebook Page',
    caption_max: fact(63_206, FB_FEED),
    media_required: false,
    first_comment: fact(
      true,
      'https://developers.facebook.com/docs/graph-api/reference/object/comments/',
    ),
    links_clickable_in_caption: fact(true, FB_FEED, true),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png', 'image/gif', 'image/webp'], FB_PHOTOS),
      output_mime: 'image/jpeg',
      max_bytes: fact(4 * 1024 * 1024, FB_PHOTOS),
      max_width: fact(2048, FB_PHOTOS),
    },
    carousel: { min: 2, max: fact(10, FB_FEED) },
    video_publishing_supported: false,
    rate_limits: [],
    notes: ['Multi-photo posts upload each photo unpublished, then attach them to one feed post.'],
  },
  instagram: {
    platform: 'instagram',
    label: 'Instagram (Business/Creator)',
    caption_max: fact(2_200, IG_MEDIA, true),
    hashtags_max: fact(30, IG_MEDIA, true),
    mentions_max: fact(20, IG_MEDIA),
    media_required: true,
    first_comment: fact(
      true,
      'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments',
    ),
    links_clickable_in_caption: fact(false, IG_PUB, true),
    link_advice:
      'Instagram captions have no clickable links: write "link in bio" and keep the URL out of the caption.',
    image: {
      accepted_mimes: fact(['image/jpeg'], IG_MEDIA, true),
      output_mime: 'image/jpeg',
      max_bytes: fact(8 * 1024 * 1024, IG_MEDIA),
      min_ratio: fact(0.8, IG_MEDIA, true),
      max_ratio: fact(1.91, IG_MEDIA, true),
      min_width: fact(320, IG_MEDIA),
      max_width: fact(1440, IG_MEDIA),
    },
    carousel: { min: 2, max: fact(10, IG_PUB) },
    video_publishing_supported: false,
    rate_limits: [
      {
        what: 'API-published posts per IG account',
        limit: fact(50, IG_LIMIT),
        window: 'rolling 24 h',
      },
      {
        what: 'media containers created per IG account',
        limit: fact(400, IG_PUB),
        window: 'rolling 24 h',
      },
    ],
    notes: [
      'Instagram downloads media from a public HTTPS URL (we serve renditions from MEDIA_PUBLIC_BASE_URL).',
      'Meta pages disagree on the publishing cap (50 vs 100 per 24 h); we enforce 50 and read content_publishing_limit before publishing.',
    ],
  },
  linkedin: {
    platform: 'linkedin',
    label: 'LinkedIn (personal profile)',
    caption_max: fact(3_000, LI_POSTS),
    media_required: false,
    first_comment: fact(
      true,
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/comments-api',
    ),
    links_clickable_in_caption: fact(true, LI_POSTS, true),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png', 'image/gif'], LI_IMAGES),
      output_mime: 'image/jpeg',
      max_bytes: fact(8 * 1024 * 1024, LI_IMAGES),
      max_width: fact(4096, LI_IMAGES),
      max_pixels: fact(36_152_320, LI_IMAGES),
    },
    carousel: { min: 2, max: fact(20, LI_MULTI) },
    video_publishing_supported: false,
    rate_limits: [],
    notes: [
      'Commentary uses LinkedIn "little text": reserved characters are escaped automatically.',
      'Self-serve member tokens last about 60 days and cannot be refreshed: reconnect before expiry.',
    ],
  },
  mock: {
    platform: 'mock',
    label: 'Mock (testing only)',
    caption_max: fact(5_000, 'internal', true),
    media_required: false,
    first_comment: fact(true, 'internal', true),
    links_clickable_in_caption: fact(true, 'internal', true),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png'], 'internal', true),
      output_mime: 'image/jpeg',
      max_bytes: fact(8 * 1024 * 1024, 'internal', true),
      max_width: fact(2048, 'internal', true),
    },
    carousel: { min: 2, max: fact(10, 'internal', true) },
    video_publishing_supported: false,
    rate_limits: [],
    notes: [
      'Publishes to an in-process log. #fail forces a retryable error, #fatal a permanent one.',
    ],
  },
};

export function rulesFor(platform: string): PlatformRules {
  const r = RULES[platform];
  if (!r) throw new Error(`No rules for platform "${platform}".`);
  return r;
}

/** Compact, value-only view for Claude (the full view with sources is the resource). */
export function compactRules(platform: string): Record<string, unknown> {
  const r = rulesFor(platform);
  return {
    platform: r.platform,
    caption_max: r.caption_max.value,
    hashtags_max: r.hashtags_max?.value,
    media_required: r.media_required,
    first_comment: r.first_comment.value,
    links_clickable: r.links_clickable_in_caption.value,
    image: {
      output: r.image.output_mime,
      max_bytes: r.image.max_bytes.value,
      ratio: r.image.min_ratio ? [r.image.min_ratio.value, r.image.max_ratio?.value] : undefined,
      max_width: r.image.max_width.value,
    },
    carousel_max: r.carousel.max.value,
    video_publishing_supported: r.video_publishing_supported,
  };
}

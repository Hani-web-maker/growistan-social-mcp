/**
 * Platform rules: the single source of truth for validate_post and prepare_media,
 * also exposed to Claude as the `rules://platforms` resource.
 *
 * Every number has a source URL. `verified: false` means we could not confirm it against
 * the live official page while building (see docs/VERIFY.md); the value is our best
 * reading of the docs and is deliberately on the conservative side.
 */

export const RULES_VERSION = '2026-12-08.1';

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

/**
 * Video rules for one publishing format (e.g. a Facebook feed video vs a Reel). prepare_media
 * transcodes every video to H.264/AAC in MP4 within these limits; values a transcode cannot
 * fix (duration, file size after encoding) block with a clear fix.
 */
export interface VideoRules {
  format: string;
  label: string;
  containers: Fact<string[]>;
  video_codecs: Fact<string[]>;
  audio_codecs: Fact<string[]>;
  min_duration_s: Fact<number>;
  max_duration_s: Fact<number>;
  max_bytes: Fact<number>;
  min_fps: Fact<number>;
  max_fps: Fact<number>;
  /** width / height */
  min_ratio: Fact<number>;
  max_ratio: Fact<number>;
  /** Target ratio when the source is outside [min_ratio, max_ratio]. */
  recommended_ratio: number;
  /** Longest side, pixels. */
  max_long_side: Fact<number>;
  /** Shortest side, pixels (smaller sources are upscaled). */
  min_short_side?: Fact<number>;
  max_bitrate_kbps: Fact<number>;
  audio_sample_rate: Fact<number>;
  audio_bitrate_kbps: Fact<number>;
  /** The platform accepts a separate cover image / thumbnail. */
  cover: Fact<boolean>;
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
  /** `video_items`: whether a multi-media post may contain videos (else a video post has exactly one item). */
  carousel: { min: number; max: Fact<number>; video_items: Fact<boolean> };
  /** Video formats this platform publishes; null = no video. `default_format` is used unless the post picks one. */
  video: { default_format: string; formats: Record<string, VideoRules> } | null;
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

const FB_VIDEO = 'https://developers.facebook.com/docs/video-api/guides/publishing';
const FB_VIDEO_SPECS = 'https://www.facebook.com/business/help/1197310377458076';
const FB_REELS = 'https://developers.facebook.com/docs/video-api/guides/reels-publishing';
const LI_VIDEOS =
  'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api';

const MB = 1024 * 1024;
const MP4 = ['mp4', 'mov'];
const H264_HEVC = ['h264', 'hevc'];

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
    carousel: { min: 2, max: fact(10, FB_FEED), video_items: fact(false, FB_FEED) },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'Facebook Page video',
          containers: fact(MP4, FB_VIDEO_SPECS),
          video_codecs: fact(H264_HEVC, FB_VIDEO_SPECS),
          audio_codecs: fact(['aac'], FB_VIDEO_SPECS),
          min_duration_s: fact(1, FB_VIDEO_SPECS),
          max_duration_s: fact(240 * 60, FB_VIDEO_SPECS),
          max_bytes: fact(10 * 1024 * MB, FB_VIDEO_SPECS),
          min_fps: fact(23, FB_VIDEO_SPECS),
          max_fps: fact(60, FB_VIDEO_SPECS),
          min_ratio: fact(9 / 16, FB_VIDEO_SPECS),
          max_ratio: fact(16 / 9, FB_VIDEO_SPECS),
          recommended_ratio: 4 / 5,
          max_long_side: fact(1920, FB_VIDEO_SPECS),
          max_bitrate_kbps: fact(8_000, FB_VIDEO_SPECS),
          audio_sample_rate: fact(48_000, FB_VIDEO_SPECS),
          audio_bitrate_kbps: fact(128, FB_VIDEO_SPECS),
          cover: fact(false, FB_VIDEO),
        },
        reel: {
          format: 'reel',
          label: 'Facebook Reel',
          containers: fact(['mp4'], FB_REELS),
          video_codecs: fact(['h264', 'hevc', 'vp9', 'av1'], FB_REELS),
          audio_codecs: fact(['aac'], FB_REELS),
          min_duration_s: fact(3, FB_REELS),
          max_duration_s: fact(90, FB_REELS),
          max_bytes: fact(1024 * MB, FB_REELS),
          min_fps: fact(24, FB_REELS),
          max_fps: fact(60, FB_REELS),
          min_ratio: fact(9 / 16, FB_REELS),
          max_ratio: fact(9 / 16, FB_REELS),
          recommended_ratio: 9 / 16,
          max_long_side: fact(1920, FB_REELS),
          min_short_side: fact(540, FB_REELS),
          max_bitrate_kbps: fact(8_000, FB_REELS),
          audio_sample_rate: fact(48_000, FB_REELS),
          audio_bitrate_kbps: fact(128, FB_REELS),
          cover: fact(false, FB_REELS),
        },
      },
    },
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
    carousel: { min: 2, max: fact(10, IG_PUB), video_items: fact(true, IG_PUB) },
    video: {
      default_format: 'reel',
      formats: {
        reel: {
          format: 'reel',
          label: 'Instagram Reel',
          containers: fact(['mp4', 'mov'], IG_MEDIA),
          video_codecs: fact(H264_HEVC, IG_MEDIA),
          audio_codecs: fact(['aac'], IG_MEDIA),
          min_duration_s: fact(3, IG_MEDIA),
          max_duration_s: fact(15 * 60, IG_MEDIA),
          max_bytes: fact(300 * MB, IG_MEDIA),
          min_fps: fact(23, IG_MEDIA),
          max_fps: fact(60, IG_MEDIA),
          min_ratio: fact(0.01, IG_MEDIA),
          max_ratio: fact(10, IG_MEDIA),
          recommended_ratio: 9 / 16,
          max_long_side: fact(1920, IG_MEDIA),
          max_bitrate_kbps: fact(25_000, IG_MEDIA),
          audio_sample_rate: fact(48_000, IG_MEDIA),
          audio_bitrate_kbps: fact(128, IG_MEDIA),
          cover: fact(true, IG_MEDIA),
        },
        carousel_item: {
          format: 'carousel_item',
          label: 'Instagram carousel video',
          containers: fact(['mp4', 'mov'], IG_MEDIA),
          video_codecs: fact(H264_HEVC, IG_MEDIA),
          audio_codecs: fact(['aac'], IG_MEDIA),
          min_duration_s: fact(3, IG_MEDIA),
          max_duration_s: fact(60, IG_MEDIA),
          max_bytes: fact(100 * MB, IG_MEDIA),
          min_fps: fact(23, IG_MEDIA),
          max_fps: fact(60, IG_MEDIA),
          min_ratio: fact(0.8, IG_MEDIA),
          max_ratio: fact(1.91, IG_MEDIA),
          recommended_ratio: 1,
          max_long_side: fact(1920, IG_MEDIA),
          max_bitrate_kbps: fact(25_000, IG_MEDIA),
          audio_sample_rate: fact(48_000, IG_MEDIA),
          audio_bitrate_kbps: fact(128, IG_MEDIA),
          cover: fact(false, IG_MEDIA),
        },
      },
    },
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
    carousel: { min: 2, max: fact(20, LI_MULTI), video_items: fact(false, LI_VIDEOS) },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'LinkedIn video',
          containers: fact(['mp4'], LI_VIDEOS),
          video_codecs: fact(['h264'], LI_VIDEOS),
          audio_codecs: fact(['aac'], LI_VIDEOS),
          min_duration_s: fact(3, LI_VIDEOS),
          max_duration_s: fact(30 * 60, LI_VIDEOS),
          max_bytes: fact(500 * MB, LI_VIDEOS),
          min_fps: fact(10, LI_VIDEOS),
          max_fps: fact(60, LI_VIDEOS),
          min_ratio: fact(1 / 2.4, LI_VIDEOS),
          max_ratio: fact(2.4, LI_VIDEOS),
          recommended_ratio: 1,
          max_long_side: fact(4096, LI_VIDEOS),
          max_bitrate_kbps: fact(30_000, LI_VIDEOS),
          audio_sample_rate: fact(48_000, LI_VIDEOS),
          audio_bitrate_kbps: fact(128, LI_VIDEOS),
          cover: fact(false, LI_VIDEOS),
        },
      },
    },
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
    carousel: {
      min: 2,
      max: fact(10, 'internal', true),
      video_items: fact(false, 'internal', true),
    },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'Mock video',
          containers: fact(['mp4'], 'internal', true),
          video_codecs: fact(['h264'], 'internal', true),
          audio_codecs: fact(['aac'], 'internal', true),
          min_duration_s: fact(1, 'internal', true),
          max_duration_s: fact(600, 'internal', true),
          max_bytes: fact(200 * MB, 'internal', true),
          min_fps: fact(10, 'internal', true),
          max_fps: fact(60, 'internal', true),
          min_ratio: fact(0.5, 'internal', true),
          max_ratio: fact(2, 'internal', true),
          recommended_ratio: 1,
          max_long_side: fact(1280, 'internal', true),
          max_bitrate_kbps: fact(4_000, 'internal', true),
          audio_sample_rate: fact(48_000, 'internal', true),
          audio_bitrate_kbps: fact(128, 'internal', true),
          cover: fact(true, 'internal', true),
        },
      },
    },
    rate_limits: [],
    notes: [
      'Publishes to an in-process log. #fail forces a retryable error, #fatal a permanent one.',
    ],
  },
};

const round = (n: number) => Math.round(n * 1000) / 1000;

/** The video rules for a platform and (optional) format; throws for unknown formats. */
export function videoRulesFor(platform: string, format?: string): VideoRules {
  const v = rulesFor(platform).video;
  if (!v) throw new Error(`${platform} does not publish video.`);
  const f = v.formats[format ?? v.default_format];
  if (!f) {
    throw new Error(
      `${platform} has no video format "${format}". Use one of: ${Object.keys(v.formats).join(', ')}.`,
    );
  }
  return f;
}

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
    video: r.video
      ? Object.fromEntries(
          Object.values(r.video.formats).map((v) => [
            v.format,
            {
              duration_s: [v.min_duration_s.value, v.max_duration_s.value],
              ratio: [round(v.min_ratio.value), round(v.max_ratio.value)],
              max_mb: Math.floor(v.max_bytes.value / MB),
            },
          ]),
        )
      : null,
  };
}

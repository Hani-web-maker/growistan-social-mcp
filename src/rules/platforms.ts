/**
 * Platform rules: the single source of truth for validate_post and prepare_media,
 * also exposed to Claude as the `rules://platforms` resource.
 *
 * Every number has a source URL. `verified: false` means we could not confirm it against
 * the live official page while building (see docs/VERIFY.md); the value is our best
 * reading of the docs and is deliberately on the conservative side.
 */

export const RULES_VERSION = '2026-12-08.2';

export interface Fact<T> {
  value: T;
  source: string;
  verified: boolean;
  /** Why a value could not be confirmed (the official page does not state it). */
  note?: string;
}

/** When the facts below were last checked against the live official pages. */
export const RULES_CHECKED_ON = '2026-12-08';

/**
 * fact(value, source, true): the source page states this value (checked on RULES_CHECKED_ON).
 * fact(value, source, 'reason'): the official docs do not state it; the value is a deliberate,
 * conservative choice and the reason says why (listed in docs/VERIFY.md).
 */
const fact = <T>(value: T, source: string, check: true | string): Fact<T> =>
  check === true
    ? { value, source, verified: true }
    : { value, source, verified: false, note: check };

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

const FB_PAGE_VIDEOS = 'https://developers.facebook.com/docs/graph-api/reference/page/videos/';
const FB_VIDEO_SPECS = 'https://www.facebook.com/business/help/1197310377458076';
const FB_REELS = 'https://developers.facebook.com/docs/video-api/guides/reels-publishing';
const LI_VIDEOS =
  'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api';

const MB = 1024 * 1024;
const FB_HELP =
  "Meta's video spec help page (facebook.com/business/help/1197310377458076) is not publicly readable; this is Meta's published recommendation and our transcode (H.264/AAC MP4, ≤1920 px, 30 fps) sits inside it";
const LI_ADS =
  'the Videos API page states length, size and MP4 only and defers to the Video Ads spec for codec, ratio and frame rate; value from that spec, and our transcode (H.264/AAC, ≤1920 px, 30 fps) sits inside it';
const MP4 = ['mp4', 'mov'];
const H264_HEVC = ['h264', 'hevc'];

export const RULES: Record<string, PlatformRules> = {
  facebook: {
    platform: 'facebook',
    label: 'Facebook Page',
    caption_max: fact(
      63_206,
      FB_FEED,
      'not stated on the official page; the long-standing Facebook post limit',
    ),
    media_required: false,
    first_comment: fact(true, 'https://developers.facebook.com/docs/pages-api/posts', true),
    links_clickable_in_caption: fact(true, FB_FEED, true),
    image: {
      accepted_mimes: fact(
        ['image/jpeg', 'image/bmp', 'image/png', 'image/gif', 'image/tiff'],
        FB_PHOTOS,
        true,
      ),
      output_mime: 'image/jpeg',
      max_bytes: fact(10 * MB, FB_PHOTOS, true),
      max_width: fact(
        2048,
        FB_PHOTOS,
        'not stated on the official page (Facebook resizes uploads itself); 2048 px keeps quality',
      ),
    },
    carousel: {
      min: 2,
      max: fact(10, FB_FEED, 'attached_media has no documented maximum; 10 is conservative'),
      video_items: fact(false, FB_FEED, 'attached_media is documented for photos only'),
    },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'Facebook Page video',
          containers: fact(MP4, FB_VIDEO_SPECS, FB_HELP),
          video_codecs: fact(H264_HEVC, FB_VIDEO_SPECS, FB_HELP),
          audio_codecs: fact(['aac'], FB_VIDEO_SPECS, FB_HELP),
          min_duration_s: fact(1, FB_VIDEO_SPECS, FB_HELP),
          max_duration_s: fact(240 * 60, FB_VIDEO_SPECS, FB_HELP),
          max_bytes: fact(10 * 1024 * MB, FB_VIDEO_SPECS, FB_HELP),
          min_fps: fact(23, FB_VIDEO_SPECS, FB_HELP),
          max_fps: fact(60, FB_VIDEO_SPECS, FB_HELP),
          min_ratio: fact(9 / 16, FB_VIDEO_SPECS, FB_HELP),
          max_ratio: fact(16 / 9, FB_VIDEO_SPECS, FB_HELP),
          recommended_ratio: 4 / 5,
          max_long_side: fact(1920, FB_VIDEO_SPECS, FB_HELP),
          max_bitrate_kbps: fact(8_000, FB_VIDEO_SPECS, FB_HELP),
          audio_sample_rate: fact(48_000, FB_VIDEO_SPECS, FB_HELP),
          audio_bitrate_kbps: fact(128, FB_VIDEO_SPECS, FB_HELP),
          cover: fact(true, FB_PAGE_VIDEOS, true),
        },
        reel: {
          format: 'reel',
          label: 'Facebook Reel',
          containers: fact(['mp4'], FB_REELS, true),
          video_codecs: fact(['h264', 'hevc', 'vp9', 'av1'], FB_REELS, true),
          audio_codecs: fact(['aac'], FB_REELS, true),
          min_duration_s: fact(3, FB_REELS, true),
          max_duration_s: fact(90, FB_REELS, true),
          max_bytes: fact(
            1024 * MB,
            FB_REELS,
            'not stated on the official page; a 90 s reel at our bitrate is far below 1 GB',
          ),
          min_fps: fact(24, FB_REELS, true),
          max_fps: fact(60, FB_REELS, true),
          min_ratio: fact(9 / 16, FB_REELS, true),
          max_ratio: fact(9 / 16, FB_REELS, true),
          recommended_ratio: 9 / 16,
          max_long_side: fact(1920, FB_REELS, true),
          min_short_side: fact(540, FB_REELS, true),
          max_bitrate_kbps: fact(
            8_000,
            FB_REELS,
            'not stated on the official page; 8 Mbps is ample for 1080x1920',
          ),
          audio_sample_rate: fact(48_000, FB_REELS, true),
          audio_bitrate_kbps: fact(128, FB_REELS, true),
          cover: fact(
            false,
            FB_REELS,
            'a custom reel cover is a separate step whose guide is not published at a stable URL; Facebook picks the cover frame',
          ),
        },
      },
    },
    rate_limits: [
      {
        what: 'API-published reels per Page',
        limit: fact(30, FB_REELS, true),
        window: 'rolling 24 h',
      },
    ],
    notes: ['Multi-photo posts upload each photo unpublished, then attach them to one feed post.'],
  },
  instagram: {
    platform: 'instagram',
    label: 'Instagram (Business/Creator)',
    caption_max: fact(2_200, IG_MEDIA, true),
    hashtags_max: fact(30, IG_MEDIA, true),
    mentions_max: fact(20, IG_MEDIA, true),
    media_required: true,
    first_comment: fact(
      true,
      'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments',
      true,
    ),
    links_clickable_in_caption: fact(false, IG_PUB, true),
    link_advice:
      'Instagram captions have no clickable links: write "link in bio" and keep the URL out of the caption.',
    image: {
      accepted_mimes: fact(['image/jpeg'], IG_MEDIA, true),
      output_mime: 'image/jpeg',
      max_bytes: fact(8 * MB, IG_MEDIA, true),
      min_ratio: fact(0.8, IG_MEDIA, true),
      max_ratio: fact(1.91, IG_MEDIA, true),
      min_width: fact(320, IG_MEDIA, true),
      max_width: fact(1440, IG_MEDIA, true),
    },
    carousel: { min: 2, max: fact(20, IG_PUB, true), video_items: fact(true, IG_PUB, true) },
    video: {
      default_format: 'reel',
      formats: {
        reel: {
          format: 'reel',
          label: 'Instagram Reel',
          containers: fact(['mp4', 'mov'], IG_MEDIA, true),
          video_codecs: fact(H264_HEVC, IG_MEDIA, true),
          audio_codecs: fact(['aac'], IG_MEDIA, true),
          min_duration_s: fact(3, IG_MEDIA, true),
          max_duration_s: fact(15 * 60, IG_MEDIA, true),
          max_bytes: fact(300 * MB, IG_MEDIA, true),
          min_fps: fact(23, IG_MEDIA, true),
          max_fps: fact(60, IG_MEDIA, true),
          min_ratio: fact(0.01, IG_MEDIA, true),
          max_ratio: fact(10, IG_MEDIA, true),
          recommended_ratio: 9 / 16,
          max_long_side: fact(1920, IG_MEDIA, true),
          max_bitrate_kbps: fact(25_000, IG_MEDIA, true),
          audio_sample_rate: fact(48_000, IG_MEDIA, true),
          audio_bitrate_kbps: fact(128, IG_MEDIA, true),
          cover: fact(true, IG_MEDIA, true),
        },
        carousel_item: {
          format: 'carousel_item',
          label: 'Instagram carousel video',
          containers: fact(['mp4', 'mov'], IG_MEDIA, true),
          video_codecs: fact(H264_HEVC, IG_MEDIA, true),
          audio_codecs: fact(['aac'], IG_MEDIA, true),
          min_duration_s: fact(3, IG_MEDIA, true),
          max_duration_s: fact(60, IG_MEDIA, true),
          max_bytes: fact(100 * MB, IG_MEDIA, true),
          min_fps: fact(23, IG_MEDIA, true),
          max_fps: fact(60, IG_MEDIA, true),
          min_ratio: fact(0.1, IG_MEDIA, true),
          max_ratio: fact(10, IG_MEDIA, true),
          recommended_ratio: 4 / 5,
          max_long_side: fact(1920, IG_MEDIA, true),
          max_bitrate_kbps: fact(25_000, IG_MEDIA, true),
          audio_sample_rate: fact(48_000, IG_MEDIA, true),
          audio_bitrate_kbps: fact(128, IG_MEDIA, true),
          cover: fact(false, IG_MEDIA, true),
        },
      },
    },
    rate_limits: [
      {
        what: 'API-published posts per IG account',
        limit: fact(50, IG_LIMIT, true),
        window: 'rolling 24 h',
      },
      {
        what: 'media containers created per IG account',
        limit: fact(400, IG_MEDIA, true),
        window: 'rolling 24 h',
      },
    ],
    notes: [
      'Instagram downloads media from a public HTTPS URL (we serve renditions from MEDIA_PUBLIC_BASE_URL).',
      'Meta pages disagree on the publishing cap: the content_publishing_limit reference says quota_total is 50, the publishing guide says both 100 and 50. We enforce 50 and read content_publishing_limit (quota_total) before publishing.',
    ],
  },
  linkedin: {
    platform: 'linkedin',
    label: 'LinkedIn (personal profile)',
    caption_max: fact(
      3_000,
      LI_POSTS,
      'not stated on the official page (commentary is "little text" with no documented length); 3,000 is the limit LinkedIn shows in its composer',
    ),
    media_required: false,
    first_comment: fact(
      true,
      'https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access',
      true,
    ),
    links_clickable_in_caption: fact(true, LI_POSTS, true),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png', 'image/gif'], LI_IMAGES, true),
      output_mime: 'image/jpeg',
      max_bytes: fact(
        8 * MB,
        LI_IMAGES,
        'not stated on the official page (only a pixel limit is); 8 MB is conservative',
      ),
      max_width: fact(
        4096,
        LI_IMAGES,
        'not stated on the official page; the pixel limit below is the real bound',
      ),
      max_pixels: fact(36_152_320, LI_IMAGES, true),
    },
    carousel: { min: 2, max: fact(20, LI_MULTI, true), video_items: fact(false, LI_MULTI, true) },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'LinkedIn video',
          containers: fact(['mp4'], LI_VIDEOS, true),
          video_codecs: fact(['h264'], LI_VIDEOS, LI_ADS),
          audio_codecs: fact(['aac'], LI_VIDEOS, LI_ADS),
          min_duration_s: fact(3, LI_VIDEOS, true),
          max_duration_s: fact(30 * 60, LI_VIDEOS, true),
          max_bytes: fact(500 * MB, LI_VIDEOS, true),
          min_fps: fact(10, LI_VIDEOS, LI_ADS),
          max_fps: fact(60, LI_VIDEOS, LI_ADS),
          min_ratio: fact(1 / 2.4, LI_VIDEOS, LI_ADS),
          max_ratio: fact(2.4, LI_VIDEOS, LI_ADS),
          recommended_ratio: 1,
          max_long_side: fact(4096, LI_VIDEOS, LI_ADS),
          max_bitrate_kbps: fact(30_000, LI_VIDEOS, LI_ADS),
          audio_sample_rate: fact(48_000, LI_VIDEOS, LI_ADS),
          audio_bitrate_kbps: fact(128, LI_VIDEOS, LI_ADS),
          cover: fact(true, LI_VIDEOS, true),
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

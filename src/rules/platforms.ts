/**
 * Platform rules: the single source of truth for validate_post and prepare_media,
 * also exposed to Claude as the `rules://platforms` resource.
 *
 * Every number has a source URL. `verified: false` means we could not confirm it against
 * the live official page while building (see docs/VERIFY.md); the value is our best
 * reading of the docs and is deliberately on the conservative side.
 */

export const RULES_VERSION = '2026-12-09.1';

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
  /** `link` is published as a button (not in the text), so only URLs in the caption warn. */
  link_button?: boolean;
  /** Image rules; null = the platform publishes video only (YouTube, TikTok). */
  image: ImageRules | null;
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

const GBP_POSTS =
  'https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts';
const GBP_PHOTOS = 'https://developers.google.com/my-business/content/upload-photos';
const GBP_PHOTO_NOTE =
  "the Upload media guide does not state photo limits; value from Google's Business Profile photo guidelines (JPG or PNG, 10 KB to 5 MB, at least 250 px)";
const GBP_PREREQS = 'https://developers.google.com/my-business/content/prereqs';
const YT_INSERT = 'https://developers.google.com/youtube/v3/docs/videos/insert';
const YT_VIDEOS = 'https://developers.google.com/youtube/v3/docs/videos';
const YT_QUOTA = 'https://developers.google.com/youtube/v3/determine_quota_cost';
const YT_HELP =
  "the API accepts any video/* file; YouTube's encoding help (support.google.com) was unreachable while building, so this is a conservative value our H.264/AAC transcode sits inside";
const TT_POST = 'https://developers.tiktok.com/doc/content-posting-api-reference-direct-post';
const TT_MEDIA = 'https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide';
const PIN_SPEC =
  'https://github.com/pinterest/api-description/blob/main/v5/openapi.yaml (PinCreate, media)';
const PIN_HELP =
  "the API spec does not state media limits and Pinterest's help centre was not readable while building; value from Pinterest's published Pin specs, and our transcode sits inside it";
const TH_OVERVIEW = 'https://developers.facebook.com/docs/threads/overview';
const TH_POSTS = 'https://developers.facebook.com/docs/threads/posts';
const TH_DELETE = 'https://developers.facebook.com/docs/threads/posts/delete-posts';
const X_POSTS = 'https://docs.x.com/x-api/posts/create-post';
const X_MEDIA = 'https://docs.x.com/x-api/media/introduction';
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
  gbp: {
    platform: 'gbp',
    label: 'Google Business Profile',
    caption_max: fact(
      1_500,
      GBP_POSTS,
      'the LocalPost reference does not state a summary length; 1,500 is the limit the Business Profile editor enforces',
    ),
    media_required: false,
    first_comment: fact(false, GBP_POSTS, true),
    links_clickable_in_caption: fact(
      false,
      GBP_POSTS,
      'the reference does not say; links in the summary are shown as plain text, so we steer links to the call-to-action button',
    ),
    link_advice:
      'Put the link in `link`, not the text: it becomes the post button (per_platform.gbp.call_to_action, default LEARN_MORE).',
    link_button: true,
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png'], GBP_PHOTOS, GBP_PHOTO_NOTE),
      output_mime: 'image/jpeg',
      max_bytes: fact(5 * MB, GBP_PHOTOS, GBP_PHOTO_NOTE),
      min_width: fact(250, GBP_PHOTOS, GBP_PHOTO_NOTE),
      max_width: fact(
        4096,
        GBP_PHOTOS,
        'no maximum stated (720x720 is recommended); 4096 keeps files well under 5 MB',
      ),
    },
    carousel: {
      min: 2,
      max: fact(
        1,
        GBP_POSTS,
        'media is a list, but Business Profile shows one photo per update; we post one',
      ),
      video_items: fact(false, GBP_POSTS, true),
    },
    video: null,
    rate_limits: [
      {
        what: 'API requests per project once Basic API Access is approved',
        limit: fact(300, GBP_PREREQS, true),
        window: '1 min',
      },
    ],
    notes: [
      'Needs Basic API Access for the Google Cloud project (0 QPM until approved) and a profile verified for 60+ days with a website.',
      'Posts are "What\'s new" updates (topicType STANDARD). The API reports no per-post metrics.',
      'Only photos are posted (media sourceUrl); video is not supported here.',
    ],
  },
  youtube: {
    platform: 'youtube',
    label: 'YouTube channel',
    caption_max: fact(5_000, YT_VIDEOS, true),
    media_required: true,
    first_comment: fact(
      false,
      YT_VIDEOS,
      'comment posting is not implemented (needs another scope)',
    ),
    links_clickable_in_caption: fact(
      true,
      YT_VIDEOS,
      'not stated; URLs in descriptions are linked by YouTube',
    ),
    image: null,
    carousel: { min: 2, max: fact(1, YT_INSERT, true), video_items: fact(false, YT_INSERT, true) },
    video: {
      default_format: 'video',
      formats: {
        video: {
          format: 'video',
          label: 'YouTube video (vertical ≤3 min shows as a Short)',
          containers: fact(['mp4', 'mov'], YT_INSERT, YT_HELP),
          video_codecs: fact(['h264'], YT_INSERT, YT_HELP),
          audio_codecs: fact(['aac'], YT_INSERT, YT_HELP),
          min_duration_s: fact(1, YT_INSERT, YT_HELP),
          max_duration_s: fact(
            15 * 60,
            YT_INSERT,
            'not stated in the API docs; channels that are not phone-verified are limited to 15 minutes, so we use that',
          ),
          max_bytes: fact(256 * 1024 * MB, YT_INSERT, true),
          min_fps: fact(1, YT_INSERT, YT_HELP),
          max_fps: fact(60, YT_INSERT, YT_HELP),
          min_ratio: fact(9 / 16, YT_INSERT, YT_HELP),
          max_ratio: fact(16 / 9, YT_INSERT, YT_HELP),
          recommended_ratio: 16 / 9,
          max_long_side: fact(3840, YT_INSERT, YT_HELP),
          max_bitrate_kbps: fact(68_000, YT_INSERT, YT_HELP),
          audio_sample_rate: fact(48_000, YT_INSERT, YT_HELP),
          audio_bitrate_kbps: fact(384, YT_INSERT, YT_HELP),
          cover: fact(
            false,
            YT_INSERT,
            'custom thumbnails need a verified channel; not implemented',
          ),
        },
      },
    },
    rate_limits: [
      {
        what: 'uploads per Google Cloud project',
        limit: fact(100, YT_QUOTA, true),
        window: '24 h',
      },
    ],
    notes: [
      'The title is the first line of the caption (≤100 characters); the rest is the description. YouTube refuses < and > in both, so we remove them.',
      'Privacy: per_platform.youtube.privacy = public (default), unlisted or private.',
      'Vertical videos get a /shorts/ link; YouTube decides what is shown as a Short.',
    ],
  },
  tiktok: {
    platform: 'tiktok',
    label: 'TikTok',
    caption_max: fact(2_200, TT_POST, true),
    media_required: true,
    first_comment: fact(false, TT_POST, true),
    links_clickable_in_caption: fact(
      false,
      TT_POST,
      'not stated; TikTok captions do not link URLs',
    ),
    link_advice: 'Put the link in the TikTok bio; captions do not link.',
    image: null,
    carousel: { min: 2, max: fact(1, TT_POST, true), video_items: fact(false, TT_POST, true) },
    video: {
      default_format: 'video',
      formats: {
        video: {
          format: 'video',
          label: 'TikTok video',
          containers: fact(['mp4', 'webm', 'mov'], TT_MEDIA, true),
          video_codecs: fact(['h264', 'hevc', 'vp8', 'vp9'], TT_MEDIA, true),
          audio_codecs: fact(['aac'], TT_MEDIA, 'not stated; AAC is what our transcode produces'),
          min_duration_s: fact(1, TT_MEDIA, 'no minimum stated'),
          max_duration_s: fact(180, TT_MEDIA, true),
          max_bytes: fact(4 * 1024 * MB, TT_MEDIA, true),
          min_fps: fact(23, TT_MEDIA, true),
          max_fps: fact(60, TT_MEDIA, true),
          min_ratio: fact(
            9 / 16,
            TT_MEDIA,
            'no ratio stated; TikTok is a 9:16 feed, so other shapes are cropped',
          ),
          max_ratio: fact(
            9 / 16,
            TT_MEDIA,
            'no ratio stated; TikTok is a 9:16 feed, so other shapes are cropped',
          ),
          recommended_ratio: 9 / 16,
          max_long_side: fact(4096, TT_MEDIA, true),
          min_short_side: fact(360, TT_MEDIA, true),
          max_bitrate_kbps: fact(20_000, TT_MEDIA, 'not stated; conservative'),
          audio_sample_rate: fact(44_100, TT_MEDIA, 'not stated; standard'),
          audio_bitrate_kbps: fact(128, TT_MEDIA, 'not stated; standard'),
          cover: fact(false, TT_POST, 'TikTok takes a frame timestamp, not an image'),
        },
      },
    },
    rate_limits: [
      { what: 'post init requests per user token', limit: fact(6, TT_POST, true), window: '1 min' },
      {
        what: 'creators who can post through an unaudited app',
        limit: fact(5, TT_POST, true),
        window: '24 h',
      },
    ],
    notes: [
      'per_platform.tiktok.privacy is required (public, followers, friends or private): TikTok forbids a default. Until the app passes audit every post is private (SELF_ONLY).',
      'Comments, duets and stitches are off unless per_platform.tiktok.interactions turns them on.',
      "The creator's own maximum duration (creator_info) is checked before upload. TikTok has no delete API.",
    ],
  },
  pinterest: {
    platform: 'pinterest',
    label: 'Pinterest board',
    caption_max: fact(800, PIN_SPEC, true),
    media_required: true,
    first_comment: fact(false, PIN_SPEC, true),
    links_clickable_in_caption: fact(true, PIN_SPEC, true),
    link_advice: 'Set link: it becomes the Pin destination (≤2048 characters).',
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png'], PIN_SPEC, PIN_HELP),
      output_mime: 'image/jpeg',
      max_bytes: fact(20 * MB, PIN_SPEC, PIN_HELP),
      max_width: fact(4096, PIN_SPEC, PIN_HELP),
    },
    carousel: { min: 2, max: fact(5, PIN_SPEC, true), video_items: fact(false, PIN_SPEC, true) },
    video: {
      default_format: 'video',
      formats: {
        video: {
          format: 'video',
          label: 'Pinterest video Pin',
          containers: fact(['mp4', 'mov'], PIN_SPEC, PIN_HELP),
          video_codecs: fact(['h264'], PIN_SPEC, PIN_HELP),
          audio_codecs: fact(['aac'], PIN_SPEC, PIN_HELP),
          min_duration_s: fact(4, PIN_SPEC, PIN_HELP),
          max_duration_s: fact(15 * 60, PIN_SPEC, PIN_HELP),
          max_bytes: fact(2 * 1024 * MB, PIN_SPEC, PIN_HELP),
          min_fps: fact(23, PIN_SPEC, PIN_HELP),
          max_fps: fact(60, PIN_SPEC, PIN_HELP),
          min_ratio: fact(1 / 2, PIN_SPEC, PIN_HELP),
          max_ratio: fact(1.91, PIN_SPEC, PIN_HELP),
          recommended_ratio: 9 / 16,
          max_long_side: fact(1920, PIN_SPEC, PIN_HELP),
          max_bitrate_kbps: fact(20_000, PIN_SPEC, PIN_HELP),
          audio_sample_rate: fact(48_000, PIN_SPEC, PIN_HELP),
          audio_bitrate_kbps: fact(128, PIN_SPEC, PIN_HELP),
          cover: fact(true, PIN_SPEC, true),
        },
      },
    },
    rate_limits: [],
    notes: [
      'The Pin title is the first line of the caption (≤100 characters); the description is the caption (≤800).',
      'Until Standard access is approved, Pins go to the Pinterest sandbox (api-sandbox.pinterest.com) and are not public; analytics are not available there.',
      'Each connected "account" is one board.',
    ],
  },
  threads: {
    platform: 'threads',
    label: 'Threads profile',
    caption_max: fact(500, TH_OVERVIEW, true),
    media_required: false,
    first_comment: fact(false, TH_POSTS, 'reply posting is not implemented'),
    links_clickable_in_caption: fact(true, TH_POSTS, 'not stated; Threads links URLs in post text'),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png'], TH_OVERVIEW, true),
      output_mime: 'image/jpeg',
      max_bytes: fact(8 * MB, TH_OVERVIEW, true),
      min_ratio: fact(0.1, TH_OVERVIEW, true),
      max_ratio: fact(10, TH_OVERVIEW, true),
      min_width: fact(320, TH_OVERVIEW, true),
      max_width: fact(
        1440,
        TH_OVERVIEW,
        'wider images are scaled down by Threads (stated above 4096); 1440 keeps files small',
      ),
    },
    carousel: {
      min: 2,
      max: fact(20, TH_OVERVIEW, true),
      video_items: fact(true, TH_OVERVIEW, true),
    },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'Threads video',
          containers: fact(['mp4', 'mov'], TH_OVERVIEW, true),
          video_codecs: fact(['h264', 'hevc'], TH_OVERVIEW, true),
          audio_codecs: fact(['aac'], TH_OVERVIEW, true),
          min_duration_s: fact(1, TH_OVERVIEW, 'no minimum stated'),
          max_duration_s: fact(300, TH_OVERVIEW, true),
          max_bytes: fact(1024 * MB, TH_OVERVIEW, true),
          min_fps: fact(23, TH_OVERVIEW, true),
          max_fps: fact(60, TH_OVERVIEW, true),
          min_ratio: fact(0.01, TH_OVERVIEW, true),
          max_ratio: fact(10, TH_OVERVIEW, true),
          recommended_ratio: 9 / 16,
          max_long_side: fact(
            1920,
            TH_OVERVIEW,
            'the page limits width to 1920 columns; we cap the long side, which is stricter',
          ),
          max_bitrate_kbps: fact(25_000, TH_OVERVIEW, 'not stated; conservative'),
          audio_sample_rate: fact(48_000, TH_OVERVIEW, 'not stated; standard'),
          audio_bitrate_kbps: fact(128, TH_OVERVIEW, 'not stated; standard'),
          cover: fact(false, TH_POSTS, true),
        },
      },
    },
    rate_limits: [
      {
        what: 'posts per Threads profile',
        limit: fact(250, TH_OVERVIEW, true),
        window: 'rolling 24 h',
      },
      {
        what: 'deletes per Threads profile',
        limit: fact(100, TH_DELETE, true),
        window: 'rolling 24 h',
      },
    ],
    notes: [
      'Until App Review grants threads_content_publish, only profiles added as Threads testers can publish.',
      'Carousels may mix images and videos (2–20 items).',
    ],
  },
  x: {
    platform: 'x',
    label: 'X (Twitter)',
    caption_max: fact(280, X_POSTS, true),
    media_required: false,
    first_comment: fact(false, X_POSTS, 'reply threads are not implemented'),
    links_clickable_in_caption: fact(true, X_POSTS, true),
    image: {
      accepted_mimes: fact(['image/jpeg', 'image/png', 'image/webp'], X_MEDIA, true),
      output_mime: 'image/jpeg',
      max_bytes: fact(5 * MB, X_MEDIA, true),
      max_width: fact(4096, X_MEDIA, 'no maximum stated; 4096 keeps files under 5 MB'),
    },
    carousel: {
      min: 2,
      max: fact(
        4,
        X_MEDIA,
        'newer pages mention more photos; four is the long-standing limit and works on every plan',
      ),
      video_items: fact(false, X_MEDIA, true),
    },
    video: {
      default_format: 'feed',
      formats: {
        feed: {
          format: 'feed',
          label: 'X video',
          containers: fact(['mp4'], X_MEDIA, true),
          video_codecs: fact(['h264'], X_MEDIA, true),
          audio_codecs: fact(['aac'], X_MEDIA, true),
          min_duration_s: fact(0.5, X_MEDIA, true),
          max_duration_s: fact(
            140,
            X_MEDIA,
            'uploads may be up to 20 minutes, but posts from accounts without a paid subscription are limited to 140 s; we use 140 s',
          ),
          max_bytes: fact(512 * MB, X_MEDIA, true),
          min_fps: fact(1, X_MEDIA, 'no minimum stated'),
          max_fps: fact(60, X_MEDIA, 'not stated; conservative'),
          min_ratio: fact(1 / 3, X_MEDIA, 'not stated; conservative'),
          max_ratio: fact(3, X_MEDIA, 'not stated; conservative'),
          recommended_ratio: 16 / 9,
          max_long_side: fact(1920, X_MEDIA, 'not stated; conservative'),
          max_bitrate_kbps: fact(25_000, X_MEDIA, 'not stated; conservative'),
          audio_sample_rate: fact(48_000, X_MEDIA, 'not stated; standard'),
          audio_bitrate_kbps: fact(128, X_MEDIA, 'not stated; standard'),
          cover: fact(false, X_MEDIA, true),
        },
      },
    },
    rate_limits: [],
    notes: [
      'Off unless X_ENABLED=true (X API access is paid). Write limits depend on the X plan; a 429 is retried after x-rate-limit-reset.',
      'X counts every link as 23 characters and some characters (for example CJK and emoji) as 2, so keep X captions well under 280 when they hold links; X refuses an over-long post and the target fails with its message.',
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

RULES['linkedin_org'] = {
  ...RULES['linkedin']!,
  platform: 'linkedin_org',
  label: 'LinkedIn Page (organization)',
  rate_limits: [
    {
      what: 'API calls per app while on the Community Management Development tier',
      limit: fact(
        500,
        'https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access',
        true,
      ),
      window: '24 h',
    },
  ],
  notes: [
    'Posts as the Page (organization URN); the person who connects must be a Page ADMINISTRATOR or CONTENT_ADMINISTRATOR.',
    'Needs the Community Management API product on its own LinkedIn app (LINKEDIN_ORG_CLIENT_ID). Share statistics need the ADMINISTRATOR role.',
    'Commentary uses LinkedIn "little text": reserved characters are escaped automatically.',
  ],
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
  // Own keys only: a name like "__proto__" or "constructor" is not a platform.
  const r = Object.hasOwn(RULES, platform) ? RULES[platform] : undefined;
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
    image: r.image
      ? {
          output: r.image.output_mime,
          max_bytes: r.image.max_bytes.value,
          ratio: r.image.min_ratio
            ? [r.image.min_ratio.value, r.image.max_ratio?.value]
            : undefined,
          max_width: r.image.max_width.value,
        }
      : null,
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

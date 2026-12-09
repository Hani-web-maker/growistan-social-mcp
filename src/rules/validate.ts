import { rulesFor, type PlatformRules, type VideoRules } from './platforms.js';
import { ToolError } from '../lib/errors.js';
import { OUTPUT_LONG_SIDE_CAP, ratioOk } from '../media/video.js';

export interface MediaFacts {
  id: string;
  kind: 'image' | 'video';
  mime: string;
  width: number;
  height: number;
  bytes: number;
  durationMs?: number | null;
}

export interface ContentFacts {
  caption: string;
  title?: string;
  first_comment?: string;
  link?: string;
  alt_text?: string;
  /** Video format, e.g. "reel" or "feed" (platform default if omitted). */
  format?: string;
  /** Who can see the post (TikTok requires it; YouTube defaults to public). */
  privacy?: string;
  /** TikTok comments/duet/stitch switches. */
  interactions?: Record<string, boolean | undefined>;
  /** Google Business Profile button type. */
  call_to_action?: string;
}

/** Per-platform options and the values each platform accepts. */
const PRIVACY: Record<string, { values: string[]; required: boolean }> = {
  tiktok: { values: ['public', 'followers', 'friends', 'private'], required: true },
  youtube: { values: ['public', 'unlisted', 'private'], required: false },
};
const OPTION_PLATFORMS: Record<'interactions' | 'call_to_action', string> = {
  interactions: 'tiktok',
  call_to_action: 'gbp',
};

export type Severity = 'error' | 'auto_fix' | 'warning';

export interface RuleIssue {
  severity: Severity;
  code: string;
  message: string;
  fix: string;
  media_id?: string;
}

const HASHTAG_RE = /(^|[^\p{L}\p{N}_&])#[\p{L}\p{N}_]+/gu;
const MENTION_RE = /(^|[^\p{L}\p{N}_])@[A-Za-z0-9._]+/gu;
const URL_RE = /https?:\/\/\S+/i;

export function countHashtags(text: string): number {
  return (text.match(HASHTAG_RE) ?? []).length;
}

/** Characters as the platforms count them (code points, not UTF-16 units). */
export function charCount(text: string): number {
  return [...text].length;
}

/**
 * Check one target's content and media against its platform's rules.
 * `error` blocks publishing; `auto_fix` is fixed by prepare_media (or automatically at
 * publish time); `warning` is advice.
 */
export function validateForPlatform(
  platform: string,
  content: ContentFacts,
  media: MediaFacts[],
): RuleIssue[] {
  const r: PlatformRules = rulesFor(platform);
  const issues: RuleIssue[] = [];
  const len = charCount(content.caption);

  if (len > r.caption_max.value) {
    issues.push({
      severity: 'error',
      code: 'caption_too_long',
      message: `${r.label}: caption is ${len} characters; the limit is ${r.caption_max.value}.`,
      fix: `Shorten the ${platform} caption by at least ${len - r.caption_max.value} characters (use per_platform.${platform}.caption).`,
    });
  }
  if (r.hashtags_max) {
    const n = countHashtags(content.caption);
    if (n > r.hashtags_max.value) {
      issues.push({
        severity: 'error',
        code: 'too_many_hashtags',
        message: `${r.label}: ${n} hashtags; the limit is ${r.hashtags_max.value}.`,
        fix: `Remove at least ${n - r.hashtags_max.value} hashtags from the ${platform} caption.`,
      });
    }
  }
  if (r.mentions_max) {
    const n = (content.caption.match(MENTION_RE) ?? []).length;
    if (n > r.mentions_max.value) {
      issues.push({
        severity: 'error',
        code: 'too_many_mentions',
        message: `${r.label}: ${n} @mentions; the limit is ${r.mentions_max.value}.`,
        fix: `Remove at least ${n - r.mentions_max.value} @mentions.`,
      });
    }
  }
  if (content.first_comment && !r.first_comment.value) {
    issues.push({
      severity: 'error',
      code: 'first_comment_unsupported',
      message: `${r.label} does not support a first comment.`,
      fix: `Remove per_platform.${platform}.first_comment.`,
    });
  }
  if (content.first_comment && charCount(content.first_comment) > r.caption_max.value) {
    issues.push({
      severity: 'error',
      code: 'first_comment_too_long',
      message: `${r.label}: first comment exceeds ${r.caption_max.value} characters.`,
      fix: 'Shorten the first comment.',
    });
  }
  if (
    !r.links_clickable_in_caption.value &&
    ((content.link && !r.link_button) || URL_RE.test(content.caption))
  ) {
    issues.push({
      severity: 'warning',
      code: 'link_not_clickable',
      message: `${r.label}: links in captions are not clickable.`,
      fix: r.link_advice ?? 'Move the link elsewhere.',
    });
  }

  issues.push(...validateOptions(platform, r, content));

  if (r.media_required && media.length === 0) {
    issues.push({
      severity: 'error',
      code: 'media_required',
      message: r.image
        ? `${r.label} posts need at least one image or video.`
        : `${r.label} posts need a video.`,
      fix: 'Add media_ids (import_media first), or remove this target.',
    });
  }
  if (!r.media_required && media.length === 0 && !content.caption.trim() && !content.link) {
    issues.push({
      severity: 'error',
      code: 'empty_post',
      message: `${r.label}: the post has no text, link or media.`,
      fix: 'Add a caption or media.',
    });
  }
  if (media.length > r.carousel.max.value) {
    issues.push({
      severity: 'error',
      code: 'too_many_media',
      message: `${r.label}: ${media.length} media items; the maximum is ${r.carousel.max.value}.`,
      fix: `Use at most ${r.carousel.max.value} media_ids for ${platform}.`,
    });
  }

  const videos = media.filter((m) => m.kind === 'video');
  let vr: VideoRules | undefined;
  if (videos.length) {
    const resolved = resolveVideoFormat(r, content.format, media.length);
    if ('error' in resolved) issues.push(resolved.error);
    else vr = resolved.rules;
    if (vr && media.length > 1 && !r.carousel.video_items.value) {
      issues.push({
        severity: 'error',
        code: 'video_must_be_alone',
        message: `${r.label}: a video post has exactly one video (no other images or videos).`,
        fix: `Post the video on its own, and the images as a separate post.`,
      });
    }
    if (vr && /reel/.test(vr.format) && media.length !== 1) {
      issues.push({
        severity: 'error',
        code: 'reel_single_video',
        message: `${vr.label}: a reel is exactly one video.`,
        fix: 'Use one video, or post the media as a carousel/feed post instead.',
      });
    }
  } else if (content.format && r.video && /reel/.test(content.format)) {
    issues.push({
      severity: 'error',
      code: 'reel_needs_video',
      message: `${r.label}: format "${content.format}" needs a video.`,
      fix: 'Add a video (import_media), or remove the format.',
    });
  }

  for (const m of media) {
    if (m.kind === 'video') {
      if (vr) issues.push(...validateVideo(vr, m, platform));
      continue;
    }
    const im = r.image;
    if (!im) {
      issues.push({
        severity: 'error',
        code: 'image_not_supported',
        media_id: m.id,
        message: `${r.label} publishes video only; ${m.id} is an image.`,
        fix: `Remove the image for ${platform} (make_video turns images into a video).`,
      });
      continue;
    }
    const ratio = m.width / m.height;
    const changes: string[] = [];
    if (!im.accepted_mimes.value.includes(m.mime)) changes.push(`convert ${m.mime} to JPEG`);
    if (im.min_ratio && ratio < im.min_ratio.value - 0.005) {
      changes.push(`crop to ${ratioLabel(im.min_ratio.value)} (image is ${ratio.toFixed(2)}:1)`);
    }
    if (im.max_ratio && ratio > im.max_ratio.value + 0.005) {
      changes.push(`crop to ${ratioLabel(im.max_ratio.value)} (image is ${ratio.toFixed(2)}:1)`);
    }
    if (m.width > im.max_width.value) changes.push(`resize to ${im.max_width.value}px wide`);
    if (im.max_pixels && m.width * m.height > im.max_pixels.value)
      changes.push('reduce resolution');
    if (m.bytes > im.max_bytes.value)
      changes.push(`compress below ${Math.floor(im.max_bytes.value / 1048576)} MB`);
    if (im.min_width && m.width < im.min_width.value) {
      issues.push({
        severity: 'error',
        code: 'image_too_small',
        media_id: m.id,
        message: `${r.label}: image ${m.id} is ${m.width}px wide; the minimum is ${im.min_width.value}px.`,
        fix: 'Use a larger image.',
      });
    }
    if (changes.length) {
      issues.push({
        severity: 'auto_fix',
        code: 'needs_rendition',
        media_id: m.id,
        message: `${r.label}: image ${m.id} needs: ${changes.join(', ')}.`,
        fix: `Call prepare_media with media_id=${m.id} and platforms=["${platform}"] to preview; otherwise it is done automatically at publish time.`,
      });
    }
  }
  return issues;
}

function validateOptions(platform: string, r: PlatformRules, c: ContentFacts): RuleIssue[] {
  const issues: RuleIssue[] = [];
  const privacy = Object.hasOwn(PRIVACY, platform) ? PRIVACY[platform] : undefined;
  if (c.privacy !== undefined && !privacy) {
    issues.push({
      severity: 'error',
      code: 'option_unsupported',
      message: `${r.label} has no privacy option.`,
      fix: `Remove per_platform.${platform}.privacy (it applies to ${Object.keys(PRIVACY).join(' and ')}).`,
    });
  } else if (privacy && c.privacy !== undefined && !privacy.values.includes(c.privacy)) {
    issues.push({
      severity: 'error',
      code: 'privacy_invalid',
      message: `${r.label} does not offer privacy "${c.privacy}".`,
      fix: `Set per_platform.${platform}.privacy to one of: ${privacy.values.join(', ')}.`,
    });
  } else if (privacy?.required && c.privacy === undefined) {
    issues.push({
      severity: 'error',
      code: 'privacy_required',
      message: `${r.label} needs the brand to choose who can see each post; there is no default.`,
      fix: `Set per_platform.${platform}.privacy to one of: ${privacy.values.join(', ')} (ask the client if unsure).`,
    });
  }
  for (const [option, only] of Object.entries(OPTION_PLATFORMS)) {
    if (c[option as keyof typeof OPTION_PLATFORMS] !== undefined && platform !== only) {
      issues.push({
        severity: 'error',
        code: 'option_unsupported',
        message: `per_platform.${platform}.${option} only applies to ${rulesFor(only).label}.`,
        fix: `Remove per_platform.${platform}.${option}.`,
      });
    }
  }
  if (platform === 'gbp' && c.call_to_action && c.call_to_action !== 'CALL' && !c.link) {
    issues.push({
      severity: 'error',
      code: 'cta_needs_link',
      message: `The ${c.call_to_action} button needs a link.`,
      fix: 'Set link, or use call_to_action CALL (it dials the number on the profile).',
    });
  }
  return issues;
}

function ratioLabel(r: number): string {
  if (Math.abs(r - 0.8) < 0.001) return '4:5';
  if (Math.abs(r - 9 / 16) < 0.001) return '9:16';
  if (Math.abs(r - 1) < 0.001) return '1:1';
  if (Math.abs(r - 16 / 9) < 0.001) return '16:9';
  if (Math.abs(r - 1.91) < 0.001) return '1.91:1';
  return `${r}:1`;
}

export function resolveVideoFormat(
  r: PlatformRules,
  format: string | undefined,
  mediaCount: number,
): { rules: VideoRules } | { error: RuleIssue } {
  if (!r.video) {
    return {
      error: {
        severity: 'error',
        code: 'video_not_supported',
        message: `${r.label} does not publish video.`,
        fix: `Remove the video for ${r.platform}, or remove this target.`,
      },
    };
  }
  const f =
    format ??
    (mediaCount > 1 && r.video.formats.carousel_item ? 'carousel_item' : r.video.default_format);
  const rules = r.video.formats[f];
  if (!rules) {
    return {
      error: {
        severity: 'error',
        code: 'unknown_video_format',
        message: `${r.label} has no video format "${f}".`,
        fix: `Use per_platform.${r.platform}.format = one of: ${Object.keys(r.video.formats).join(', ')}.`,
      },
    };
  }
  return { rules };
}

function validateVideo(v: VideoRules, m: MediaFacts, platform: string): RuleIssue[] {
  const issues: RuleIssue[] = [];
  // Unknown duration (not probed): the conversion step checks it instead.
  const seconds = m.durationMs ? m.durationMs / 1000 : null;
  if (seconds !== null && seconds < v.min_duration_s.value - 0.05) {
    issues.push({
      severity: 'error',
      code: 'video_too_short',
      media_id: m.id,
      message: `${v.label}: video ${m.id} is ${seconds.toFixed(1)} s; the minimum is ${v.min_duration_s.value} s.`,
      fix: 'Use a longer clip (make_video can extend stills into a clip).',
    });
  }
  if (seconds !== null && seconds > v.max_duration_s.value + 0.5) {
    issues.push({
      severity: 'error',
      code: 'video_too_long',
      media_id: m.id,
      message: `${v.label}: video ${m.id} is ${Math.round(seconds)} s; the maximum is ${v.max_duration_s.value} s.`,
      fix: `Trim it to ${v.max_duration_s.value} s or less, or choose another format.`,
    });
  }
  const ratio = m.width / m.height;
  const changes = ['transcode to H.264/AAC MP4 with normalised loudness'];
  if (!ratioOk(ratio, v.min_ratio.value, v.max_ratio.value)) {
    changes.push(`crop to ${ratioLabel(v.recommended_ratio)} (video is ${ratio.toFixed(2)}:1)`);
  }
  const longSide = Math.min(v.max_long_side.value, OUTPUT_LONG_SIDE_CAP);
  if (Math.max(m.width, m.height) > longSide)
    changes.push(`scale to ${longSide}px on the long side`);
  issues.push({
    severity: 'auto_fix',
    code: 'needs_rendition',
    media_id: m.id,
    message: `${v.label}: video ${m.id} needs: ${changes.join(', ')}.`,
    fix: `Call prepare_media with media_id=${m.id} and platforms=["${platform}"] to preview; otherwise it is done automatically before publishing.`,
  });
  return issues;
}

/** The video rules a post's video will be rendered for (throws on an unusable format). */
export function videoRulesForPost(
  platform: string,
  format: string | undefined,
  mediaCount: number,
): VideoRules {
  const r = resolveVideoFormat(rulesFor(platform), format, mediaCount);
  if ('error' in r) throw new ToolError(r.error.code, r.error.message, r.error.fix);
  return r.rules;
}

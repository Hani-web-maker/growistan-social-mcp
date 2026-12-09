import { rulesFor, type PlatformRules } from './platforms.js';

export interface MediaFacts {
  id: string;
  kind: 'image' | 'video';
  mime: string;
  width: number;
  height: number;
  bytes: number;
}

export interface ContentFacts {
  caption: string;
  title?: string;
  first_comment?: string;
  link?: string;
  alt_text?: string;
}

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
  if (!r.links_clickable_in_caption.value && (content.link || URL_RE.test(content.caption))) {
    issues.push({
      severity: 'warning',
      code: 'link_not_clickable',
      message: `${r.label}: links in captions are not clickable.`,
      fix: r.link_advice ?? 'Move the link elsewhere.',
    });
  }

  if (r.media_required && media.length === 0) {
    issues.push({
      severity: 'error',
      code: 'media_required',
      message: `${r.label} posts need at least one image.`,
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

  for (const m of media) {
    if (m.kind === 'video') {
      if (!r.video_publishing_supported) {
        issues.push({
          severity: 'error',
          code: 'video_not_supported_yet',
          media_id: m.id,
          message: `${r.label}: video publishing is not enabled on this server yet (Phase 1 hardening).`,
          fix: 'Use images for now, or save the post as a draft.',
        });
      }
      continue;
    }
    const ratio = m.width / m.height;
    const im = r.image;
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

function ratioLabel(r: number): string {
  if (Math.abs(r - 0.8) < 0.001) return '4:5';
  if (Math.abs(r - 1.91) < 0.001) return '1.91:1';
  return `${r}:1`;
}

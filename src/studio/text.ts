import sharp from 'sharp';
import { ToolError } from '../lib/errors.js';
import { parseHex } from './color.js';

/**
 * Text for generated video (captions, title cards) is drawn by libvips/Pango through sharp,
 * not by ffmpeg's drawtext: Pango shapes complex scripts (Urdu, Arabic: right-to-left, joined
 * letters; checked in test/unit/studio-text.test.ts), wraps by word, and falls back through
 * fontconfig for glyphs the brand font lacks. The text is plain data: it is escaped for Pango
 * markup, so a caption can never change styling or reach a file.
 */

/** The family used for all generated text. Installed in the image (fonts-inter, fonts-dejavu-core). */
export const FONT_FAMILY = 'Inter';

export type Weight = 'Regular' | 'Medium' | 'SemiBold' | 'Bold' | 'ExtraBold';

export function escapeMarkup(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strip control characters (except newline) that Pango would show as boxes. */
export function cleanText(s: string): string {
  return [...s.replace(/\r\n?/g, '\n')]
    .filter((ch) => {
      const c = ch.codePointAt(0)!;
      return ch === '\n' || (c >= 0x20 && c !== 0x7f);
    })
    .join('')
    .trim();
}

export interface TextOptions {
  text: string;
  /** Box the text must fit in. */
  width: number;
  maxHeight: number;
  /** Preferred size in pixels; shrunk step by step (never below minSizePx) until it fits. */
  sizePx: number;
  minSizePx: number;
  color: string;
  weight?: Weight;
  align?: 'left' | 'centre' | 'right';
  /** Extra space between lines, pixels. */
  lineSpacingPx?: number;
}

export interface TextImage {
  png: Buffer;
  width: number;
  height: number;
  sizePx: number;
}

async function renderAt(o: TextOptions, size: number): Promise<TextImage> {
  const [r, g, b] = parseHex(o.color);
  const markup = `<span foreground="#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}">${escapeMarkup(cleanText(o.text))}</span>`;
  const { data, info } = await sharp({
    text: {
      text: markup,
      font: `${FONT_FAMILY} ${o.weight ?? 'Bold'} ${size}`,
      width: o.width,
      dpi: 72,
      align: o.align ?? 'centre',
      rgba: true,
      wrap: 'word-char',
      spacing: Math.round(o.lineSpacingPx ?? size * 0.15),
    },
  })
    .png({ compressionLevel: 6 })
    .toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height, sizePx: size };
}

/**
 * Render `text` as a transparent PNG at the largest size ≤ sizePx that fits the box.
 * Throws text_too_long when even minSizePx does not fit.
 */
export async function textImage(o: TextOptions): Promise<TextImage> {
  if (!cleanText(o.text))
    throw new ToolError('invalid_text', 'The text is empty.', 'Write some text.');
  let size = Math.round(o.sizePx);
  for (;;) {
    const img = await renderAt(o, size);
    if (img.height <= o.maxHeight && img.width <= o.width) return img;
    if (size <= o.minSizePx) {
      throw new ToolError(
        'text_too_long',
        `"${cleanText(o.text).slice(0, 60)}…" does not fit even at the smallest size.`,
        'Shorten the text.',
      );
    }
    size = Math.max(o.minSizePx, Math.floor(size * 0.9));
  }
}

/**
 * A caption plate: the text on a rounded, semi-transparent box, as a PNG the size of the box.
 */
export async function captionPlate(
  o: TextOptions & { boxColor: string; boxOpacity: number; padding: number; radius: number },
): Promise<TextImage> {
  const t = await textImage({
    ...o,
    width: o.width - 2 * o.padding,
    maxHeight: o.maxHeight - 2 * o.padding,
  });
  const w = t.width + 2 * o.padding;
  const h = t.height + 2 * o.padding;
  const [r, g, b] = parseHex(o.boxColor);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="${o.radius}" ry="${o.radius}" fill="rgb(${r},${g},${b})" fill-opacity="${o.boxOpacity}"/></svg>`;
  const png = await sharp(Buffer.from(svg))
    .composite([{ input: t.png, left: o.padding, top: o.padding }])
    .png({ compressionLevel: 6 })
    .toBuffer();
  return { png, width: w, height: h, sizePx: t.sizePx };
}

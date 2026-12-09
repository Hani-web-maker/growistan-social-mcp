/**
 * Colour helpers for generated media: brand colours come from the brand kit, and text must stay
 * readable on whatever background a brand picked. Contrast follows WCAG 2.2 (relative luminance,
 * contrast ratio); https://www.w3.org/TR/WCAG22/#dfn-contrast-ratio
 */

export type Rgb = [number, number, number];

export function parseHex(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a #RRGGBB colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function toHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function luminance(c: Rgb): number {
  return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
}

export function contrast(a: string, b: string): number {
  const la = luminance(parseHex(a));
  const lb = luminance(parseHex(b));
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG AA for large text (≥ 24 px, or 18.66 px bold); everything we draw is at least that. */
export const MIN_CONTRAST = 3;
/** WCAG AA for normal text: used for small print (contact lines, footers). */
export const MIN_CONTRAST_SMALL = 4.5;

const WHITE = '#FFFFFF';
const NEAR_BLACK = '#111111';

/**
 * The text colour to use on `bg`: the brand's preferred colour if it is readable, otherwise
 * white or near-black, whichever contrasts more. `fallback` says whether the preference was
 * replaced (reported to the caller so the change is never silent).
 */
export function readableOn(
  bg: string,
  preferred: string | undefined,
  min = MIN_CONTRAST,
): { color: string; fallback: boolean } {
  if (preferred && contrast(preferred, bg) >= min)
    return { color: preferred.toUpperCase(), fallback: false };
  const color = contrast(WHITE, bg) >= contrast(NEAR_BLACK, bg) ? WHITE : NEAR_BLACK;
  return { color, fallback: Boolean(preferred) };
}

/** Mix two colours; t = 0 → a, t = 1 → b. */
export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex([0, 1, 2].map((i) => x[i]! + (y[i]! - x[i]!) * t) as Rgb);
}

/** ffmpeg colour syntax (0xRRGGBB). */
export function ffColor(hex: string): string {
  return `0x${toHex(parseHex(hex)).slice(1)}`;
}

export interface Palette {
  background: string;
  primary: string;
  accent: string;
  text: string;
  /** Text colours actually used, after the contrast check. */
  onBackground: string;
  onPrimary: string;
  onAccent: string;
  /** Human-readable notes about replaced colours. */
  notes: string[];
}

export const DEFAULT_COLORS = {
  primary: '#1E3A5F',
  secondary: '#3D5A80',
  accent: '#F4A259',
  text: '#111111',
  background: '#FFFFFF',
} as const;

/** The palette for a brand kit's colours, with every text colour checked for contrast. */
export function paletteFor(
  colors: Partial<Record<keyof typeof DEFAULT_COLORS, string>> = {},
): Palette {
  const c = { ...DEFAULT_COLORS, ...colors };
  const notes: string[] = [];
  const pick = (bg: string, where: string) => {
    const r = readableOn(bg, c.text);
    if (r.fallback)
      notes.push(
        `Brand text colour ${c.text} is hard to read on ${where} ${bg.toUpperCase()}; used ${r.color}.`,
      );
    return r.color;
  };
  return {
    background: c.background.toUpperCase(),
    primary: c.primary.toUpperCase(),
    accent: c.accent.toUpperCase(),
    text: c.text.toUpperCase(),
    onBackground: pick(c.background, 'the background'),
    onPrimary: pick(c.primary, 'the primary colour'),
    onAccent: pick(c.accent, 'the accent colour'),
    notes,
  };
}

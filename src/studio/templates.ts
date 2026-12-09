import { z } from 'zod';
import type { Palette } from './color.js';

/**
 * Graphic templates for render_graphic (#33). Each is HTML + CSS drawn by Chromium with
 * JavaScript off, no network and a CSP that allows only inline styles and data: images. Every
 * text value goes through `esc` (HTML-escaped); images are data: URIs we re-encoded with sharp.
 *
 * Auto-fit: every text element carries class "fit"; after layout the renderer shrinks the
 * font of any .fit element that overflows its box, step by step down to 45 % (see graphics.ts),
 * and refuses the text only if it still does not fit.
 */

export const SIZES = {
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1200, height: 675 },
} as const;
export type GraphicSize = keyof typeof SIZES;

const t = (max: number) => z.string().trim().min(1).max(max);

export const TEMPLATE_FIELDS = {
  tip: z
    .object({
      label: t(30).default('Pro tip'),
      headline: t(90),
      body: t(300).optional(),
      number: z.number().int().min(1).max(99).optional(),
    })
    .strict(),
  quote: z.object({ quote: t(280), author: t(80), role: t(80).optional() }).strict(),
  before_after: z
    .object({
      title: t(80).optional(),
      before_label: t(20).default('Before'),
      after_label: t(20).default('After'),
    })
    .strict(),
  showcase: z
    .object({ title: t(80), subtitle: t(160).optional(), location: t(60).optional() })
    .strict(),
  offer: z
    .object({
      headline: t(60),
      offer: t(40),
      details: t(200).optional(),
      valid_until: t(60).optional(),
      cta: t(40).optional(),
    })
    .strict(),
  review: z
    .object({
      text: t(300),
      reviewer: t(80),
      rating: z.number().int().min(1).max(5),
      source: t(40).optional(),
    })
    .strict(),
  faq: z.object({ question: t(140), answer: t(400) }).strict(),
  stat: z.object({ value: t(12), label: t(80), context: t(200).optional() }).strict(),
  event: z
    .object({
      title: t(80),
      date: t(60),
      time: t(40).optional(),
      place: t(120),
      cta: t(40).optional(),
    })
    .strict(),
  announcement: z
    .object({ headline: t(90), body: t(300).optional(), cta: t(40).optional() })
    .strict(),
  carousel: z
    .object({
      cover: z
        .object({ title: t(80), subtitle: t(160).optional() })
        .strict()
        .optional(),
      slides: z
        .array(
          z
            .object({
              title: t(80),
              body: t(300).optional(),
              media_id: z.string().uuid().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(10),
    })
    .strict()
    .refine(
      (c) => c.slides.length + (c.cover ? 1 : 0) <= 10,
      'A carousel has at most 10 slides, cover included.',
    ),
} as const;
export type TemplateName = keyof typeof TEMPLATE_FIELDS;
export const TEMPLATE_NAMES = Object.keys(TEMPLATE_FIELDS) as TemplateName[];

/** How many photos (media_ids) each template takes: [min, max]. Carousel photos go per slide. */
export const TEMPLATE_PHOTOS: Record<TemplateName, [number, number]> = {
  tip: [0, 1],
  quote: [0, 1],
  before_after: [2, 2],
  showcase: [1, 1],
  offer: [0, 1],
  review: [0, 0],
  faq: [0, 0],
  stat: [0, 1],
  event: [0, 1],
  announcement: [0, 1],
  carousel: [0, 0],
};

export const TEMPLATE_HELP: Record<TemplateName, string> = {
  tip: 'label?, headline, body?, number?; photo optional',
  quote: 'quote, author, role?; photo optional (author)',
  before_after: 'title?, before_label?, after_label?; exactly 2 photos (before, after)',
  showcase: 'title, subtitle?, location?; 1 photo',
  offer: 'headline, offer (e.g. "20% OFF"), details?, valid_until?, cta?; photo optional',
  review: 'text, reviewer, rating 1-5, source?',
  faq: 'question, answer',
  stat: 'value (e.g. "250+"), label, context?; photo optional',
  event: 'title, date, time?, place, cta?; photo optional',
  announcement: 'headline, body?, cta?; photo optional',
  carousel: 'cover? {title, subtitle?}, slides [{title, body?, media_id?}] (≤10 images in all)',
};

export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface Brandmark {
  name: string;
  contact?: string;
  /** data: URI of the logo. */
  logo?: string;
}

export interface PageInput {
  size: GraphicSize;
  palette: Palette;
  brand: Brandmark;
  /** data: URIs of the photos, in order. */
  photos: string[];
}

function css(p: PageInput): string {
  const { width, height } = SIZES[p.size];
  const u = Math.min(width, height) / 100; // 1 unit = 1 % of the short side
  const c = p.palette;
  return `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${width}px;height:${height}px;overflow:hidden}
body{font-family:Inter,'DejaVu Sans',sans-serif;background:${c.background};color:${c.onBackground};-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
.page{position:relative;width:${width}px;height:${height}px;display:flex;flex-direction:column;padding:${7 * u}px;gap:${3 * u}px}
.primary{background:${c.primary};color:${c.onPrimary}}
.accent{background:${c.accent};color:${c.onAccent}}
.fit{overflow:hidden;overflow-wrap:break-word;hyphens:auto;flex-shrink:0}
.label{font-weight:700;font-size:${3.4 * u}px;letter-spacing:.08em;text-transform:uppercase;opacity:.9}
.h1{font-weight:800;font-size:${8.2 * u}px;line-height:1.08;letter-spacing:-.01em}
.h2{font-weight:700;font-size:${5.6 * u}px;line-height:1.15}
.body{font-weight:500;font-size:${4.1 * u}px;line-height:1.4}
.small{font-weight:600;font-size:${3 * u}px;line-height:1.3}
.grow{flex:1 1 0;min-height:0}
.photo{background-size:cover;background-position:center;border-radius:${2.4 * u}px}
.bleed{position:absolute;inset:0;background-size:cover;background-position:center}
.scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.05) 0%,rgba(0,0,0,.15) 40%,rgba(0,0,0,.78) 100%)}
.on-photo{color:#FFFFFF;text-shadow:0 ${0.2 * u}px ${1 * u}px rgba(0,0,0,.45)}
.bar{display:flex;align-items:center;gap:${2 * u}px;min-height:${7 * u}px}
.bar img{height:${7 * u}px;max-width:${24 * u}px;object-fit:contain}
.bar .name{font-weight:700;font-size:${3.2 * u}px}
.bar .contact{margin-left:auto;font-weight:600;font-size:${2.8 * u}px;opacity:.9;text-align:right}
.pill.mega{font-size:${11 * u}px;padding:${2 * u}px ${5 * u}px}
.pill{display:inline-block;border-radius:999px;padding:${1.4 * u}px ${3.4 * u}px;font-weight:800;font-size:${3.6 * u}px}
.stars{font-size:${6 * u}px;letter-spacing:.1em;color:${c.accent}}
.num{font-weight:900;font-size:${22 * u}px;line-height:1}
.badge{width:${13 * u}px;height:${13 * u}px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:${6 * u}px}
.split{display:flex;gap:${2 * u}px}
.split>div{flex:1;position:relative}
.tag{position:absolute;left:${2 * u}px;top:${2 * u}px;border-radius:${1.2 * u}px;padding:${0.8 * u}px ${2 * u}px;font-weight:800;font-size:${3.2 * u}px;text-transform:uppercase}
.avatar{width:${20 * u}px;height:${20 * u}px;border-radius:50%;background-size:cover;background-position:center}
.counter{position:absolute;right:${5 * u}px;top:${5 * u}px;font-weight:700;font-size:${3 * u}px;opacity:.8}
.swipe{font-weight:700;font-size:${3.2 * u}px;opacity:.85}
`;
}

function bar(p: PageInput, onPhoto = false): string {
  const b = p.brand;
  return `<div class="bar${onPhoto ? ' on-photo' : ''}">${b.logo ? `<img src="${b.logo}" alt="">` : ''}<div class="name fit">${esc(b.name)}</div>${
    b.contact ? `<div class="contact fit">${esc(b.contact)}</div>` : ''
  }</div>`;
}

const bg = (uri: string) => `style="background-image:url('${uri}')"`;

/** The HTML document(s) for a template: one per image (several for a carousel). */
export function pages(
  template: TemplateName,
  fields: Record<string, unknown>,
  p: PageInput,
): string[] {
  const f = fields as Record<string, string | number | undefined> & {
    slides?: Array<{ title: string; body?: string; photo?: string }>;
    cover?: { title: string; subtitle?: string };
  };
  const s = (k: string) => (f[k] === undefined ? '' : esc(String(f[k])));
  const has = (k: string) => f[k] !== undefined && f[k] !== '';
  const photo = p.photos[0];
  const wrap = (cls: string, inner: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>${css(p)}</style></head><body><div class="page ${cls}">${inner}</div></body></html>`;

  switch (template) {
    case 'tip':
      return [
        wrap(
          'primary',
          `<div class="label fit">${s('label')}</div>${has('number') ? `<div class="badge accent">${s('number')}</div>` : ''}<div class="h1 fit">${s('headline')}</div>${
            has('body') ? `<div class="body fit${photo ? '' : ' grow'}">${s('body')}</div>` : ''
          }${photo ? `<div class="photo grow" ${bg(photo)}></div>` : has('body') ? '' : '<div class="grow"></div>'}${bar(p)}`,
        ),
      ];
    case 'quote':
      return [
        wrap(
          'primary',
          `<div class="num" style="opacity:.35">“</div><div class="h2 fit grow">${s('quote')}</div><div style="display:flex;align-items:center;gap:3%">${
            photo ? `<div class="avatar" ${bg(photo)}></div>` : ''
          }<div><div class="h2 fit">${s('author')}</div>${has('role') ? `<div class="small fit">${s('role')}</div>` : ''}</div></div>${bar(p)}`,
        ),
      ];
    case 'before_after':
      return [
        wrap(
          '',
          `${has('title') ? `<div class="h2 fit">${s('title')}</div>` : ''}<div class="split grow"><div class="photo" ${bg(p.photos[0]!)}><span class="tag primary">${s('before_label')}</span></div><div class="photo" ${bg(
            p.photos[1]!,
          )}><span class="tag accent">${s('after_label')}</span></div></div>${bar(p)}`,
        ),
      ];
    case 'showcase':
      return [
        wrap(
          '',
          `<div class="bleed" ${bg(photo!)}></div><div class="scrim"></div><div class="grow"></div><div class="on-photo" style="position:relative;display:flex;flex-direction:column;gap:1.5%">${
            has('location') ? `<div class="label fit">${s('location')}</div>` : ''
          }<div class="h1 fit">${s('title')}</div>${has('subtitle') ? `<div class="body fit">${s('subtitle')}</div>` : ''}</div><div style="position:relative">${bar(p, true)}</div>`,
        ),
      ];
    case 'offer':
      return [
        wrap(
          'primary',
          `${photo ? '' : '<div class="grow"></div>'}<div class="h2 fit">${s('headline')}</div><div><span class="pill accent fit${photo ? '' : ' mega'}">${s('offer')}</span></div>${
            has('details') ? `<div class="body fit">${s('details')}</div>` : ''
          }${photo ? `<div class="photo grow" ${bg(photo)}></div>` : '<div class="grow"></div>'}${has('valid_until') ? `<div class="small fit">${s('valid_until')}</div>` : ''}${
            has('cta') ? `<div><span class="pill accent fit">${s('cta')}</span></div>` : ''
          }${bar(p)}`,
        ),
      ];
    case 'review': {
      const n = Number(f.rating);
      return [
        wrap(
          '',
          `<div class="grow"></div><div class="stars" aria-label="${n} of 5">${'★'.repeat(n)}<span style="opacity:.25">${'★'.repeat(5 - n)}</span></div><div class="h1 fit">“${s('text')}”</div><div class="h2 fit">${s(
            'reviewer',
          )}</div>${has('source') ? `<div class="small fit">${s('source')}</div>` : ''}<div class="grow"></div>${bar(p)}`,
        ),
      ];
    }
    case 'faq':
      return [
        wrap(
          '',
          `<div class="label fit">FAQ</div><div class="h1 fit primary" style="padding:4%;border-radius:2%">${s('question')}</div><div class="body fit grow">${s('answer')}</div>${bar(p)}`,
        ),
      ];
    case 'stat':
      return [
        wrap(
          photo ? '' : 'primary',
          `${photo ? `<div class="bleed" ${bg(photo)}></div><div class="scrim" style="background:rgba(0,0,0,.62)"></div>` : ''}<div class="grow"></div><div class="${photo ? 'on-photo' : ''}" style="position:relative"><div class="num fit">${s(
            'value',
          )}</div><div class="h2 fit">${s('label')}</div>${has('context') ? `<div class="body fit" style="margin-top:2%">${s('context')}</div>` : ''}</div><div class="grow"></div><div style="position:relative">${bar(p, Boolean(photo))}</div>`,
        ),
      ];
    case 'event':
      return [
        wrap(
          'primary',
          `<div class="label fit">${s('date')}${has('time') ? ` · ${s('time')}` : ''}</div><div class="h1 fit">${s('title')}</div><div class="body fit">${s('place')}</div>${
            photo ? `<div class="photo grow" ${bg(photo)}></div>` : '<div class="grow"></div>'
          }${has('cta') ? `<div><span class="pill accent fit">${s('cta')}</span></div>` : ''}${bar(p)}`,
        ),
      ];
    case 'announcement':
      return [
        wrap(
          '',
          `<div class="label fit">${esc(p.brand.name)}</div>${photo ? '' : '<div class="grow"></div>'}<div class="h1 fit">${s('headline')}</div>${
            has('body') ? `<div class="body fit">${s('body')}</div>` : ''
          }${photo ? `<div class="photo grow" ${bg(photo)}></div>` : ''}${has('cta') ? `<div><span class="pill primary fit">${s('cta')}</span></div>` : ''}${photo ? '' : '<div class="grow"></div>'}${bar(p)}`,
        ),
      ];
    case 'carousel': {
      const slides = f.slides ?? [];
      const total = slides.length + (f.cover ? 1 : 0);
      const out: string[] = [];
      if (f.cover) {
        out.push(
          wrap(
            'primary',
            `<div class="counter">1/${total}</div><div class="grow"></div><div class="h1 fit">${esc(f.cover.title)}</div>${
              f.cover.subtitle ? `<div class="body fit">${esc(f.cover.subtitle)}</div>` : ''
            }<div class="swipe">Swipe →</div><div class="grow"></div>${bar(p)}`,
          ),
        );
      }
      slides.forEach((sl, i) => {
        const n = i + 1 + (f.cover ? 1 : 0);
        out.push(
          wrap(
            '',
            `<div class="counter">${n}/${total}</div><div class="badge primary">${i + 1}</div><div class="h2 fit">${esc(sl.title)}</div>${
              sl.body ? `<div class="body fit${sl.photo ? '' : ' grow'}">${esc(sl.body)}</div>` : ''
            }${sl.photo ? `<div class="photo grow" ${bg(sl.photo)}></div>` : sl.body ? '' : '<div class="grow"></div>'}${n < total ? '<div class="swipe">Swipe →</div>' : ''}${bar(p)}`,
          ),
        );
      });
      return out;
    }
  }
}

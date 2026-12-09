/**
 * render_graphic templates drawn by real Chromium (#33).
 *
 * Visual regression: each template is drawn with fixed content and compared with the baseline
 * in test/fixtures/graphics (stored at 270 px wide). A change of more than 1 % of pixels fails.
 * After an intended design change: UPDATE_GRAPHICS_BASELINES=1 pnpm vitest run studio-graphics
 * and review the new PNGs in the diff.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolError } from '../../src/lib/errors.js';
import { paletteFor } from '../../src/studio/color.js';
import {
  blockedRequests,
  closeGraphics,
  renderPages,
  renderPdf,
} from '../../src/studio/graphics.js';
import {
  esc,
  pages,
  TEMPLATE_FIELDS,
  TEMPLATE_HELP,
  TEMPLATE_NAMES,
  TEMPLATE_PHOTOS,
  type GraphicSize,
  type TemplateName,
} from '../../src/studio/templates.js';

const BASE = join(import.meta.dirname, '..', 'fixtures', 'graphics');
const UPDATE = process.env.UPDATE_GRAPHICS_BASELINES === '1';
const OPTS = { sandbox: false, timeoutMs: 20_000, concurrency: 2 };
const palette = paletteFor({ primary: '#0B6E4F', accent: '#F4A259', text: '#FFFFFF' });
let photo: string;
let logo: string;

const CONTENT: Record<TemplateName, Record<string, unknown>> = {
  tip: {
    headline: 'Seal your grout every 12 months',
    body: 'Moisture gets under unsealed tiles and lifts them.',
    number: 3,
  },
  quote: {
    quote: 'They finished our kitchen a week early and left the house cleaner than they found it.',
    author: 'Ayesha Khan',
    role: 'Homeowner, Lahore',
  },
  before_after: { title: 'Bathroom refit in 9 days' },
  showcase: {
    title: 'Open-plan kitchen, Gulberg',
    subtitle: 'Walnut cabinets and a quartz island',
    location: 'Lahore',
  },
  offer: {
    headline: 'Winter kitchen deal',
    offer: '20% OFF',
    details: 'Full refits booked before 31 January.',
    valid_until: 'Book by 31 Jan 2027',
    cta: 'Book a free survey',
  },
  review: {
    text: 'Professional from the first visit to the last screw. Would hire again.',
    reviewer: 'Imran S.',
    rating: 4,
    source: 'Google review',
  },
  faq: {
    question: 'How long does a kitchen refit take?',
    answer: 'Most kitchens take 2 to 3 weeks from strip-out to handover.',
  },
  stat: {
    value: '250+',
    label: 'kitchens fitted since 2019',
    context: 'Across Lahore, Islamabad and Karachi.',
  },
  event: {
    title: 'Open house: our new showroom',
    date: 'Sat 14 Dec',
    time: '11:00–17:00',
    place: '12 MM Alam Road, Lahore',
    cta: 'Free entry',
  },
  announcement: {
    headline: 'We now fit bathrooms too',
    body: 'Same team, same 10-year guarantee.',
    cta: 'Get a quote',
  },
  carousel: {
    cover: { title: '3 signs your roof needs work' },
    slides: [
      { title: 'Damp patches', body: 'Brown rings mean water is getting in.' },
      { title: 'Missing tiles' },
    ],
  },
};

function photosFor(t: TemplateName): string[] {
  return Array.from({ length: TEMPLATE_PHOTOS[t][1] }, () => photo);
}

function html(
  t: TemplateName,
  size: GraphicSize = '4:5',
  fields = CONTENT[t],
  extra: Partial<Parameters<typeof pages>[2]> = {},
) {
  const parsed = TEMPLATE_FIELDS[t].parse(fields) as Record<string, unknown>;
  return pages(t, parsed, {
    size,
    palette,
    brand: { name: 'Growistan Builders', contact: 'growistan.com', logo },
    photos: photosFor(t),
    ...extra,
  });
}

/** Share of pixels (at 270 px wide) that differ noticeably. */
async function diff(a: Buffer, b: Buffer): Promise<number> {
  const raw = async (x: Buffer) =>
    await sharp(x).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const [x, y] = await Promise.all([raw(a), raw(b)]);
  if (x.info.width !== y.info.width || x.info.height !== y.info.height) return 1;
  let bad = 0;
  for (let i = 0; i < x.data.length; i += 3) {
    const d =
      Math.abs(x.data[i]! - y.data[i]!) +
      Math.abs(x.data[i + 1]! - y.data[i + 1]!) +
      Math.abs(x.data[i + 2]! - y.data[i + 2]!);
    if (d > 48) bad++;
  }
  return bad / (x.data.length / 3);
}

beforeAll(async () => {
  const jpg = await sharp({
    create: { width: 900, height: 700, channels: 3, background: '#8E6E53' },
  })
    .composite([
      {
        input: await sharp({
          create: { width: 300, height: 300, channels: 3, background: '#E9C46A' },
        })
          .png()
          .toBuffer(),
        left: 300,
        top: 200,
      },
    ])
    .jpeg({ quality: 90 })
    .toBuffer();
  photo = `data:image/jpeg;base64,${jpg.toString('base64')}`;
  const lg = await sharp({
    create: {
      width: 300,
      height: 120,
      channels: 4,
      background: { r: 244, g: 162, b: 89, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  logo = `data:image/png;base64,${lg.toString('base64')}`;
  await mkdir(BASE, { recursive: true });
});
afterAll(async () => closeGraphics());

describe('templates', () => {
  it('has at least 10 templates, each with fields, photo rules and help', () => {
    expect(TEMPLATE_NAMES.length).toBeGreaterThanOrEqual(10);
    for (const t of TEMPLATE_NAMES) {
      expect(TEMPLATE_HELP[t]).toBeTruthy();
      expect(TEMPLATE_PHOTOS[t]).toHaveLength(2);
      expect(TEMPLATE_FIELDS[t].safeParse(CONTENT[t]).success).toBe(true);
    }
  });

  it('matches the visual baselines', async () => {
    const changed: string[] = [];
    for (const t of TEMPLATE_NAMES) {
      const drawn = await renderPages(html(t), '4:5', OPTS);
      for (const [i, d] of drawn.entries()) {
        const small = await sharp(d.png).resize(270).png({ compressionLevel: 9 }).toBuffer();
        const file = join(BASE, `${t}${drawn.length > 1 ? `-${i + 1}` : ''}.png`);
        if (UPDATE || !existsSync(file)) {
          await writeFile(file, small);
          continue;
        }
        const share = await diff(small, await readFile(file));
        if (share > 0.01)
          changed.push(`${t}#${i + 1}: ${(share * 100).toFixed(2)}% of pixels changed`);
      }
    }
    expect(changed).toEqual([]);
  }, 120_000);

  it('draws every size at its exact pixel size', async () => {
    for (const [size, w, h] of [
      ['1:1', 1080, 1080],
      ['4:5', 1080, 1350],
      ['9:16', 1080, 1920],
      ['16:9', 1200, 675],
    ] as const) {
      const [d] = await renderPages(html('announcement', size), size, OPTS);
      const m = await sharp(d!.png).metadata();
      expect([m.width, m.height]).toEqual([w, h]);
    }
  }, 60_000);

  it('the same input gives the same pixels', async () => {
    const [a] = await renderPages(html('stat'), '4:5', OPTS);
    const [b] = await renderPages(html('stat'), '4:5', OPTS);
    expect(await diff(a!.png, b!.png)).toBe(0);
  }, 60_000);

  it('a carousel is one image per slide, cover included, numbered', async () => {
    const docs = html('carousel');
    expect(docs).toHaveLength(3);
    expect(docs[0]).toContain('1/3');
    expect(docs[2]).toContain('3/3');
    expect(docs[2]).not.toContain('Swipe');
    const ten = { slides: Array.from({ length: 10 }, (_, i) => ({ title: `Slide ${i}` })) };
    expect(TEMPLATE_FIELDS.carousel.safeParse(ten).success).toBe(true);
    expect(TEMPLATE_FIELDS.carousel.safeParse({ ...ten, cover: { title: 'x' } }).success).toBe(
      false,
    );
  });
});

describe('isolation', () => {
  it('treats every text as text: markup, scripts and URLs are shown, never run or fetched', async () => {
    const before = blockedRequests();
    const evil = {
      headline: '<img src=//evil.example/x onerror=alert(1)></style><script>x()</script>',
      body: `url('https://evil.example/y') <link rel=stylesheet href=//evil.example/z.css> &amp;`,
    };
    const docs = html('announcement', '4:5', evil);
    expect(docs[0]).not.toContain('<img src="https://evil');
    expect(docs[0]).not.toContain('<script>');
    expect(docs[0]).toContain('&lt;script&gt;');
    expect(esc(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;');
    const [d] = await renderPages(docs, '4:5', OPTS);
    expect(d!.png.length).toBeGreaterThan(1000);
    expect(blockedRequests()).toBe(before);
  }, 60_000);

  it('a page that tries the network is refused by the browser (CSP and the request block)', async () => {
    const before = blockedRequests();
    const doc = html('faq')[0]!.replace(
      '<body>',
      '<body><img src="https://evil.example/pixel.png"><iframe src="https://evil.example/"></iframe>',
    );
    const [d] = await renderPages([doc], '4:5', OPTS);
    expect(d!.png.length).toBeGreaterThan(1000);
    // CSP stops the image and frame before they become requests; anything that got past it
    // would be counted (and aborted) by the request block.
    expect(blockedRequests() - before).toBe(0);
    const noCsp = doc.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
    await renderPages([noCsp], '4:5', OPTS);
    expect(blockedRequests() - before).toBeGreaterThan(0);
  }, 60_000);
});

describe('auto-fit and contrast', () => {
  it('shrinks long text to fit, and refuses text that cannot fit', async () => {
    const long = {
      question:
        'How long does a full kitchen refit take, and can we keep using the kitchen while the work is going on, at least for the sink and the fridge?',
      answer: 'Most kitchens take two to three weeks. '.repeat(10).trim().slice(0, 400),
    };
    const [d] = await renderPages(html('faq', '16:9', long), '16:9', OPTS);
    expect(d!.fit).toBeLessThan(1);
    expect(d!.fit).toBeGreaterThanOrEqual(0.45);
    // The field limits keep real content within 45 %: a page squeezed by CSS shows the refusal.
    const cramped = html('faq', '16:9', long)[0]!.replace(
      '</style>',
      '.page{padding:300px 40px !important}</style>',
    );
    const e = await renderPages([cramped], '16:9', OPTS).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as ToolError).code).toBe('text_too_long');
  }, 60_000);

  it('uses readable text on a light brand colour', () => {
    const light = paletteFor({ primary: '#FFE066', text: '#FFFFFF' });
    const doc = pages('tip', TEMPLATE_FIELDS.tip.parse(CONTENT.tip) as Record<string, unknown>, {
      size: '1:1',
      palette: light,
      brand: { name: 'B' },
      photos: [],
    })[0]!;
    expect(doc).toContain('.primary{background:#FFE066;color:#111111}');
    expect(light.notes.length).toBeGreaterThan(0);
  });
});

describe('failures', () => {
  it('reports a browser that cannot start', async () => {
    await closeGraphics();
    const e = await renderPages(html('faq'), '4:5', {
      ...OPTS,
      executablePath: '/nonexistent/chromium',
    }).catch((x: unknown) => x);
    expect((e as ToolError).code).toBe('graphics_unavailable');
    await closeGraphics();
  });

  it('stops a render that runs past its time limit and frees the slot', async () => {
    const e = await renderPages([html('faq')[0]!], '4:5', { ...OPTS, timeoutMs: 1 }).catch(
      (x: unknown) => x,
    );
    expect((e as ToolError).code).toBe('graphics_failed');
    expect((e as ToolError).message).toMatch(/Timeout/i);
    const [ok] = await renderPages(html('stat', '1:1'), '1:1', { ...OPTS, concurrency: 1 });
    expect(ok!.png.length).toBeGreaterThan(1000);
  }, 60_000);

  it('stops a PDF that prints past its time limit (page.pdf has no timeout of its own)', async () => {
    const huge = `<!doctype html><table>${'<tr><td>row</td><td>value</td></tr>'.repeat(200_000)}</table>`;
    const t0 = Date.now();
    const e = await renderPdf(huge, { ...OPTS, timeoutMs: 2000, concurrency: 1 }).catch(
      (x: unknown) => x,
    );
    expect((e as ToolError).code).toBe('report_render_failed');
    expect(Date.now() - t0).toBeLessThan(15_000);
    const pdf = await renderPdf('<!doctype html><p>ok</p>', { ...OPTS, concurrency: 1 });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  }, 60_000);

  it('runs at most `concurrency` renders at once and serves the rest in turn', async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        renderPages(html('stat', '1:1'), '1:1', { ...OPTS, concurrency: 1 }),
      ),
    );
    expect(results.every((r) => r.length === 1)).toBe(true);
  }, 120_000);
});

describe('resilience', () => {
  it('starts a new browser after the old one crashed', async () => {
    await renderPages(html('stat', '1:1'), '1:1', OPTS);
    // Kill the shared browser behind the module's back, as a crash would (only our own
    // children: other test files may be drawing at the same time).
    const kids = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(kids.length).toBeGreaterThan(0);
    for (const pid of kids) process.kill(Number(pid), 'SIGKILL');
    // No grace period: the render may still reach the dead browser, and must retry on a new one.
    const [d] = await renderPages(html('stat', '1:1'), '1:1', OPTS);
    expect(d!.png.length).toBeGreaterThan(1000);
  }, 60_000);

  it('refuses work beyond the waiting limit instead of queueing without end', async () => {
    const all = await Promise.allSettled(
      Array.from({ length: 30 }, () =>
        renderPages(html('faq', '1:1'), '1:1', { ...OPTS, concurrency: 1 }),
      ),
    );
    const busy = all.filter(
      (r) => r.status === 'rejected' && (r.reason as ToolError).code === 'graphics_busy',
    );
    expect(busy.length).toBe(30 - 1 - 20);
    expect(all.filter((r) => r.status === 'fulfilled').length).toBe(21);
  }, 120_000);
});

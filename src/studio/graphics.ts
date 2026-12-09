import { chromium, type Browser } from 'playwright-core';
import { ToolError } from '../lib/errors.js';
import { SIZES, type GraphicSize } from './templates.js';

/**
 * Draws template pages with headless Chromium (design: docs/design/studio.md).
 *
 * Isolation, for each render: a fresh browser context with JavaScript off, offline, no
 * service workers, every request aborted (the pages only use inline CSS and data: images, and
 * carry a CSP saying so), a hard timeout. The page HTML is ours: templates escape every value.
 * One browser process is shared and closed after a minute idle; at most GRAPHICS_CONCURRENCY
 * renders run at once.
 */

export interface GraphicsOptions {
  executablePath?: string;
  /** Chromium's own OS sandbox. Needs unprivileged user namespaces in the container. */
  sandbox: boolean;
  timeoutMs: number;
  concurrency: number;
}

const IDLE_CLOSE_MS = 60_000;
/** Renders allowed to wait for a slot; beyond this the caller is told to try again. */
const MAX_WAITING = 20;
/** Smallest auto-fit scale (45 % of the template's size) before the text is refused. */
const MIN_FIT = 0.45;

let browser: Promise<Browser> | null = null;
let idle: NodeJS.Timeout | null = null;
let active = 0;
let blocked = 0;

/** Requests the pages tried to make (all refused). Should stay 0: templates use only data: URIs. */
export function blockedRequests(): number {
  return blocked;
}
const waiting: Array<() => void> = [];

async function getBrowser(o: GraphicsOptions): Promise<Browser> {
  if (!browser) {
    const launched: Promise<Browser> = chromium
      .launch({
        ...(o.executablePath ? { executablePath: o.executablePath } : {}),
        chromiumSandbox: o.sandbox,
        // Nothing from our environment reaches the browser (no tokens, keys or DB URLs).
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C.UTF-8', HOME: '/tmp' },
        args: [
          '--disable-gpu',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-dev-shm-usage', // Docker's /dev/shm is 64 MB
          '--no-first-run',
          '--font-render-hinting=none',
        ],
      })
      .then((b) => {
        // A crashed browser must not stay cached: the next render starts a new one.
        b.on('disconnected', () => {
          if (browser === launched) browser = null;
        });
        return b;
      })
      .catch((err: unknown) => {
        if (browser === launched) browser = null;
        throw new ToolError(
          'graphics_unavailable',
          `The graphics renderer could not start (${(err as Error).message.split('\n')[0]}).`,
          'Tell a Growistan admin: Chromium is missing or cannot start on the server (RUNBOOK: graphics).',
        );
      });
    browser = launched;
  }
  return browser;
}

/** Close the shared browser (shutdown, tests). */
export async function closeGraphics(): Promise<void> {
  if (idle) clearTimeout(idle);
  idle = null;
  const b = browser;
  browser = null;
  if (b) await (await b.catch(() => null))?.close();
}

async function slot(o: GraphicsOptions): Promise<() => void> {
  if (active >= o.concurrency) {
    if (waiting.length >= MAX_WAITING) {
      throw new ToolError(
        'graphics_busy',
        'The graphics renderer is busy with other images.',
        'Try again in a minute.',
      );
    }
    await new Promise<void>((r) => waiting.push(r));
  }
  active += 1;
  if (idle) clearTimeout(idle);
  return () => {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
    else if (active === 0) {
      idle = setTimeout(() => void closeGraphics(), IDLE_CLOSE_MS);
      idle.unref();
    }
  };
}

export interface RenderedPage {
  png: Buffer;
  /** Smallest text scale auto-fit had to use (1 = as designed). */
  fit: number;
}

/**
 * Shrink every overflowing .fit element (font-size × 0.92 per step) until nothing overflows,
 * first the whole page evenly if its content is taller than the page. Runs in Playwright's
 * utility world (page scripts stay off). Kept as source text so no bundler helper is injected.
 * Returns the smallest scale used, or the text of an element that cannot fit.
 */
export const AUTO_FIT = `(min) => {
  const els = [...document.querySelectorAll('.fit')];
  const page = document.querySelector('.page') || document.body;
  // Sideways: any element (a long word). Downwards: only boxes whose height the layout fixes
  // (.grow); other text sets its own height, and the page check below catches it. (A heading's
  // glyphs overhang its tight line box by a few pixels; that is not overflow.)
  const over = (e) => e.scrollWidth > e.clientWidth + 1 ||
    (e.classList.contains('grow') && e.scrollHeight > e.clientHeight + 2);
  const pageOver = () => page.scrollHeight > page.clientHeight + 1;
  for (const e of els) e.dataset.base = String(parseFloat(getComputedStyle(e).fontSize));
  const apply = (e, s) => { e.style.fontSize = (Number(e.dataset.base) * s) + 'px'; };
  let scale = 1;
  while (pageOver() && scale > min) { scale *= 0.92; for (const e of els) apply(e, scale); }
  let least = scale;
  for (const e of els) {
    let s = scale;
    while (over(e) && s > min) { s *= 0.92; apply(e, s); }
    least = Math.min(least, s);
    if (over(e)) return { scale: s, overflow: (e.textContent || '').trim().slice(0, 60) };
  }
  if (pageOver()) return { scale: least, overflow: (page.textContent || '').trim().slice(0, 60) };
  return { scale: least, overflow: null };
}`;

export async function renderPages(
  html: string[],
  size: GraphicSize,
  o: GraphicsOptions,
): Promise<RenderedPage[]> {
  const release = await slot(o);
  try {
    try {
      return await drawPages(html, size, o);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Drawing has no side effects, so one retry is safe. A crashed browser is replaced first.
      const b = browser ? await browser.catch(() => null) : null;
      if (b && !b.isConnected() && browser) browser = null;
      return await drawPages(html, size, o);
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      'graphics_failed',
      `The graphic could not be drawn (${(err as Error).message.split('\n')[0]}).`,
      'Try again; if it repeats, tell a Growistan admin.',
    );
  } finally {
    release();
  }
}

async function drawPages(
  html: string[],
  size: GraphicSize,
  o: GraphicsOptions,
): Promise<RenderedPage[]> {
  const b = await getBrowser(o);
  const ctx = await b.newContext({
    viewport: SIZES[size],
    deviceScaleFactor: 1,
    javaScriptEnabled: false,
    offline: true,
    serviceWorkers: 'block',
    acceptDownloads: false,
    bypassCSP: false,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  ctx.setDefaultTimeout(o.timeoutMs);
  await ctx.route('**/*', (r) => {
    blocked += 1;
    return r.abort('blockedbyclient');
  });
  try {
    const out: RenderedPage[] = [];
    for (const doc of html) {
      const page = await ctx.newPage();
      await page.setContent(doc, { waitUntil: 'load', timeout: o.timeoutMs });
      const fit = (await page.evaluate(`(${AUTO_FIT})(${MIN_FIT})`)) as {
        scale: number;
        overflow: string | null;
      };
      if (fit.overflow !== null) {
        throw new ToolError(
          'text_too_long',
          `"${fit.overflow}…" does not fit the template even at the smallest text size.`,
          'Shorten that text, or use a taller size (4:5 or 9:16).',
        );
      }
      const png = await page.screenshot({
        type: 'png',
        animations: 'disabled',
        caret: 'hide',
        scale: 'css',
        timeout: o.timeoutMs,
      });
      out.push({ png, fit: Math.round(fit.scale * 100) / 100 });
      await page.close();
    }
    return out;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/**
 * Print one HTML document to an A4 PDF (monthly reports, #42) with the same isolation as
 * graphics: JavaScript off, offline, every request aborted, our HTML only (every value
 * escaped; images inline as data: URIs).
 */
export async function renderPdf(html: string, o: GraphicsOptions): Promise<Buffer> {
  const release = await slot(o);
  try {
    const b = await getBrowser(o);
    const ctx = await b.newContext({
      viewport: { width: 794, height: 1123 },
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
    });
    ctx.setDefaultTimeout(o.timeoutMs);
    await ctx.route('**/*', (r) => {
      blocked += 1;
      return r.abort('blockedbyclient');
    });
    try {
      const page = await ctx.newPage();
      const started = Date.now();
      await page.setContent(html, { waitUntil: 'load', timeout: o.timeoutMs });
      // page.pdf has no timeout of its own: past the deadline the context is closed, which
      // ends the print and frees the render slot.
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            void ctx.close().catch(() => undefined);
            reject(new Error(`Timeout ${o.timeoutMs}ms exceeded while printing.`));
          },
          Math.max(1, o.timeoutMs - (Date.now() - started)),
        );
      });
      try {
        return await Promise.race([
          page.pdf({
            format: 'A4',
            printBackground: true,
            margin: { top: '0', bottom: '0', left: '0', right: '0' },
          }),
          deadline,
        ]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await ctx.close();
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      'report_render_failed',
      `The PDF could not be made (${(err as Error).message.split('\n')[0]}).`,
      'Try again; if it repeats, tell a Growistan admin (RUNBOOK: graphics).',
    );
  } finally {
    release();
  }
}

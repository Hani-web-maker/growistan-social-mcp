import { esc } from '../studio/templates.js';

/**
 * The monthly client report as print HTML (A4), issue #42: cover, KPIs with the change on the
 * previous month, top posts with thumbnails, platform breakdown and next month's plan. Pure:
 * every value is escaped and every image is an inline data: URI, so the print browser needs
 * no network.
 */

export interface DeltaView {
  current: number | null;
  previous: number | null;
  change_pct: number | null;
}

export interface ReportView {
  brandName: string;
  monthLabel: string;
  timezone: string;
  color: string;
  logo: string | null;
  kpis: Array<{ label: string; delta: DeltaView; percent?: boolean }>;
  top: Array<{
    platform: string;
    caption: string;
    published: string;
    engagement: number;
    rate: number | null;
    url: string | null;
    thumb: string | null;
  }>;
  platforms: Array<{
    platform: string;
    published: number;
    failed: number;
    reach: number | null;
    engagement: number | null;
    change_pct: number | null;
  }>;
  plan: {
    scheduled: Array<{ platform: string; posts: number }>;
    focus: string[];
    bestTimes: Array<{ platform: string; hours: string; confidence: string }>;
  };
  notes: string[];
  generatedAt: string;
}

const PLATFORM: Record<string, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  threads: 'Threads',
  linkedin: 'LinkedIn',
  linkedin_org: 'LinkedIn Page',
  gbp: 'Google Business Profile',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  pinterest: 'Pinterest',
  x: 'X',
  mock: 'Test platform',
};
export const platformName = (p: string) => PLATFORM[p] ?? p;

export function num(n: number | null, percent = false): string {
  if (n === null) return '—';
  if (percent) return `${(n * 100).toFixed(1)}%`;
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return Math.round(n).toLocaleString('en-US');
}

export function change(pct: number | null): string {
  if (pct === null) return '<span class="flat">no earlier data</span>';
  const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  const sign = pct > 0 ? '▲' : pct < 0 ? '▼' : '■';
  return `<span class="${cls}">${sign} ${Math.abs(pct).toFixed(1)}%</span>`;
}

/** Only #rgb/#rrggbb reach the stylesheet; anything else falls back to the house colour. */
function safeColor(c: string): string {
  return /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(c) ? c : '#1f4e79';
}

/** Only image data: URIs reach an img src. */
function safeImg(src: string | null): string | null {
  return src && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : null;
}

export function monthlyReportHtml(r: ReportView): string {
  const color = safeColor(r.color);
  const logo = safeImg(r.logo);
  const kpis = r.kpis
    .map(
      (k) => `<div class="kpi"><div class="v">${esc(num(k.delta.current, k.percent))}</div>
        <div class="l">${esc(k.label)}</div><div class="c">${change(k.delta.change_pct)}</div></div>`,
    )
    .join('');
  const top = r.top.length
    ? r.top
        .map((t, i) => {
          const img = safeImg(t.thumb);
          return `<div class="post">
          ${img ? `<img src="${img}" alt="">` : '<div class="noimg">No image</div>'}
          <div class="pt"><div class="rank">#${i + 1} · ${esc(platformName(t.platform))} · ${esc(t.published)}</div>
          <div class="cap">${esc(t.caption)}</div>
          <div class="m">${esc(num(t.engagement))} interactions${t.rate === null ? '' : ` · ${esc(num(t.rate, true))} engagement rate`}</div>
          ${t.url ? `<div class="u">${esc(t.url)}</div>` : ''}</div></div>`;
        })
        .join('')
    : '<p class="muted">No published posts with metrics this month.</p>';
  const rows = r.platforms
    .map(
      (
        p,
      ) => `<tr><td>${esc(platformName(p.platform))}</td><td>${p.published}</td><td>${p.failed}</td>
        <td>${esc(num(p.reach))}</td><td>${esc(num(p.engagement))}</td><td>${change(p.change_pct)}</td></tr>`,
    )
    .join('');
  const scheduled = r.plan.scheduled.length
    ? `<ul>${r.plan.scheduled.map((s) => `<li>${esc(platformName(s.platform))}: ${s.posts} posts scheduled</li>`).join('')}</ul>`
    : '<p class="muted">Nothing scheduled yet for next month.</p>';
  const focus = r.plan.focus.length
    ? `<p>Focus on: <b>${r.plan.focus.map((f) => esc(f.replace(/_/g, ' '))).join(', ')}</b></p>`
    : '';
  const times = r.plan.bestTimes.length
    ? `<ul>${r.plan.bestTimes.map((b) => `<li>${esc(platformName(b.platform))}: ${esc(b.hours)} <span class="muted">(${esc(b.confidence)} confidence)</span></li>`).join('')}</ul>`
    : '';
  const notes = r.notes.length
    ? `<div class="notes">${r.notes.map((n) => `<p>${esc(n)}</p>`).join('')}</div>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${esc(r.brandName)} — ${esc(r.monthLabel)}</title>
<style>
@page { size: A4; margin: 0 }
* { box-sizing: border-box }
body { margin: 0; font-family: Inter, 'DejaVu Sans', 'Noto Nastaliq Urdu', sans-serif; color: #1d2430; font-size: 12px }
.page { width: 210mm; min-height: 297mm; padding: 18mm 16mm; page-break-after: always }
.page:last-child { page-break-after: auto }
.cover { background: ${color}; color: #fff; display: flex; flex-direction: column; justify-content: space-between }
.cover h1 { font-size: 34px; margin: 0 0 8px } .cover h2 { font-weight: 400; font-size: 20px; margin: 0 }
.cover img { max-height: 28mm; max-width: 70mm; background: #fff; padding: 4mm; border-radius: 3mm }
h3 { color: ${color}; font-size: 18px; margin: 0 0 6mm; border-bottom: 2px solid ${color}; padding-bottom: 2mm }
.kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5mm; margin-bottom: 10mm }
.kpi { border: 1px solid #d8dee8; border-radius: 3mm; padding: 5mm }
.kpi .v { font-size: 24px; font-weight: 700 } .kpi .l { color: #5a6472; margin: 1mm 0 }
.up { color: #187a3c } .down { color: #b3261e } .flat, .muted { color: #6b7280 }
.post { display: flex; gap: 5mm; border: 1px solid #d8dee8; border-radius: 3mm; padding: 4mm; margin-bottom: 4mm; break-inside: avoid }
.post img, .noimg { width: 38mm; height: 38mm; object-fit: cover; border-radius: 2mm; flex: none }
.noimg { background: #eef1f5; color: #6b7280; display: flex; align-items: center; justify-content: center }
.rank { font-weight: 700; margin-bottom: 1mm } .cap { margin-bottom: 2mm } .u { color: #5a6472; font-size: 10px; word-break: break-all }
table { width: 100%; border-collapse: collapse; margin-bottom: 8mm } th, td { text-align: left; padding: 2.5mm; border-bottom: 1px solid #e3e7ee }
th { background: #f4f6f9 } .notes { margin-top: 8mm; color: #5a6472; font-size: 10.5px }
.foot { color: #6b7280; font-size: 10px; margin-top: 10mm }
</style></head><body>
<section class="page cover">
  <div>${logo ? `<img src="${logo}" alt="">` : ''}</div>
  <div><h1>${esc(r.brandName)}</h1><h2>Social media report · ${esc(r.monthLabel)}</h2></div>
  <div>Prepared by Growistan · times in ${esc(r.timezone)}</div>
</section>
<section class="page">
  <h3>Results this month</h3>
  <div class="kpis">${kpis}</div>
  <h3>By platform</h3>
  <table><thead><tr><th>Platform</th><th>Published</th><th>Did not publish</th><th>Reach</th><th>Interactions</th><th>Interactions vs last month</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="6" class="muted">No platform activity this month.</td></tr>'}</tbody></table>
  ${notes}
</section>
<section class="page">
  <h3>Top posts</h3>
  ${top}
</section>
<section class="page">
  <h3>Next month</h3>
  ${scheduled}
  ${focus}
  ${times ? `<p>Best times to post:</p>${times}` : ''}
  <p class="foot">Generated ${esc(r.generatedAt)}. Numbers come from each platform's own statistics and can change as platforms update them.</p>
</section>
</body></html>`;
}

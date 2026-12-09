import { describe, expect, it } from 'vitest';
import {
  change,
  monthlyReportHtml,
  num,
  platformName,
  type ReportView,
} from '../../src/reports/monthly-html.js';

const base: ReportView = {
  brandName: 'Acme <script>alert(1)</script>',
  monthLabel: 'November 2026',
  timezone: 'Asia/Karachi',
  color: '#0b6e4f',
  logo: null,
  kpis: [
    { label: 'People reached', delta: { current: 12_345, previous: 10_000, change_pct: 23.5 } },
    {
      label: 'Engagement rate',
      delta: { current: 0.0512, previous: null, change_pct: null },
      percent: true,
    },
  ],
  top: [
    {
      platform: 'instagram',
      caption: 'Kitchen <img src=x onerror=alert(1)>',
      published: '2026-11-04 10:00 PKT',
      engagement: 96,
      rate: 0.096,
      url: 'https://example.com/p/1?a=1&b=2',
      thumb: 'data:image/jpeg;base64,AAAA',
    },
  ],
  platforms: [
    { platform: 'gbp', published: 3, failed: 1, reach: null, engagement: 40, change_pct: -12.5 },
  ],
  plan: {
    scheduled: [{ platform: 'facebook', posts: 8 }],
    focus: ['project_showcase'],
    bestTimes: [],
  },
  notes: ['Some platforms give no reach.'],
  generatedAt: '2026-12-05 14:00 PKT',
};

describe('monthly report HTML', () => {
  it('escapes every value and keeps only safe colours and data: images', () => {
    const html = monthlyReportHtml({
      ...base,
      color: 'red;} body{display:none',
      logo: 'https://evil.example/logo.png',
      top: [{ ...base.top[0]!, thumb: 'javascript:alert(1)' }],
    });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('#1f4e79');
    expect(html).toContain('No image');
    expect(html).toContain("default-src 'none'");
  });

  it('shows KPIs, changes, platforms and the plan', () => {
    const html = monthlyReportHtml(base);
    expect(html).toContain('12.3k');
    expect(html).toContain('▲ 23.5%');
    expect(html).toContain('5.1%');
    expect(html).toContain('no earlier data');
    expect(html).toContain('Google Business Profile');
    expect(html).toContain('▼ 12.5%');
    expect(html).toContain('8 posts scheduled');
    expect(html).toContain('project showcase');
    expect(html).toContain('data:image/jpeg;base64,AAAA');
    expect(html).toContain('a=1&amp;b=2');
    const empty = monthlyReportHtml({
      ...base,
      top: [],
      platforms: [],
      plan: { scheduled: [], focus: [], bestTimes: [] },
      notes: [],
    });
    expect(empty).toContain('No published posts with metrics this month.');
    expect(empty).toContain('Nothing scheduled yet');
  });

  it('formats numbers', () => {
    expect(num(null)).toBe('—');
    expect(num(2_500_000)).toBe('2.5M');
    expect(num(12_500)).toBe('12.5k');
    expect(num(0.1234, true)).toBe('12.3%');
    expect(change(0)).toContain('■');
    expect(platformName('unknown')).toBe('unknown');
  });
});

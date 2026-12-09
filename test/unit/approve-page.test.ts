/** What the approval page shows for each target before a person approves it. */
import { describe, expect, it } from 'vitest';

describe('approval page settings', () => {
  it('shows privacy, TikTok interactions, the button, and TikTok’s music notice', async () => {
    const { settingsLine, platformNotice } = await import('../../src/http/approve-routes.js');
    const t = (platform: string, content: Record<string, unknown>) =>
      ({ platform, content: { caption: 'x', ...content } }) as Parameters<typeof settingsLine>[0];
    expect(settingsLine(t('tiktok', { privacy: 'friends' }))).toBe(
      '<p class="muted">Who can see it: <b>Friends</b> · Allowed: <b>no comments, duets or stitches</b></p>',
    );
    expect(
      settingsLine(
        t('tiktok', { privacy: 'public', interactions: { comments: true, stitch: true } }),
      ),
    ).toContain('Allowed: <b>comments, stitch</b>');
    expect(settingsLine(t('youtube', { privacy: 'unlisted' }))).toContain('<b>Unlisted</b>');
    expect(settingsLine(t('gbp', { call_to_action: 'LEARN_MORE' }))).toContain(
      'Button: <b>learn more</b>',
    );
    expect(settingsLine(t('facebook', {}))).toBe('');
    expect(platformNotice('tiktok')).toContain('Music Usage Confirmation');
    expect(platformNotice('facebook')).toBe('');
  });
});

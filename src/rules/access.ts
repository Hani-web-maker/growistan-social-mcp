/**
 * Platform API access: where each platform stands with its approval, read from config only.
 *
 * Every adapter is complete and tested with recorded fixtures whatever its approval state.
 * What the approval changes is whether we may call the live API:
 *
 * - `awaiting_api_approval`: no live call at all. Connecting, scheduling and publishing return
 *   the typed error `awaiting_api_approval` with the platform's GitHub issue (the filing
 *   checklist). Drafts can still be saved.
 * - `development`: live calls work with the platform's own limits for unreviewed apps (Meta:
 *   only people with a role on the app; TikTok and YouTube: private posts; Pinterest Trial:
 *   pins visible only to the owner). get_connect_link and get_platform_rules say so in
 *   `access_notice`.
 * - `live`: approved; no restriction from our side.
 * - `disabled`: switched off on purpose (X is off unless X_ENABLED=true).
 *
 * Going live is setting one `.env` value and restarting: test/integration/go-live.test.ts
 * flips only the environment for every row below and checks the gate opens.
 */
import type { Config } from '../config.js';
import { ToolError } from '../lib/errors.js';

export type AccessLevel = 'awaiting_api_approval' | 'development' | 'live' | 'disabled';

export const ISSUES_URL = 'https://github.com/Hani-web-maker/growistan-social-mcp/issues';

interface Gate {
  /** The `.env` setting that records the approval; undefined when none is needed. */
  flag?: keyof Config;
  /** GitHub issue holding the filing checklist (docs/ACTIONS-FOR-HANZALA.md §1). */
  issue?: number;
  level(cfg: Config): AccessLevel;
  /** What `development` means on this platform. */
  limits?: string;
  /** The value that makes it live. */
  goLive?: string;
}

const LEVELS: Record<string, AccessLevel> = {
  pending: 'awaiting_api_approval',
  development: 'development',
  approved: 'live',
};

const meta: Gate = {
  flag: 'META_APP_REVIEW',
  issue: 1,
  level: (c) => LEVELS[c.META_APP_REVIEW]!,
  limits:
    'The Meta app is in Development mode: only people with a role on the app can connect, and posts are visible as usual.',
  goLive: 'META_APP_REVIEW=approved',
};

/** A platform whose approval state is one `.env` value: pending | development | approved. */
function approvalGate(flag: keyof Config, issue: number, limits: string): Gate {
  return {
    flag,
    issue,
    level: (c) => LEVELS[c[flag] as string]!,
    limits,
    goLive: `${String(flag)}=approved`,
  };
}

export const GATES: Record<string, Gate> = {
  facebook: meta,
  instagram: meta,
  // Member posting (w_member_social) is self-serve: no review. Company pages are linkedin_org.
  linkedin: { level: () => 'live' },
  linkedin_org: approvalGate(
    'LINKEDIN_CMA_ACCESS',
    4,
    'LinkedIn Community Management API, Development tier: 500 API calls per app and 100 per member a day; enough for a few pages.',
  ),
  gbp: approvalGate(
    'GBP_API_ACCESS',
    3,
    'Google Business Profile API access is granted per project; until then Google allows 0 requests.',
  ),
  youtube: approvalGate(
    'YOUTUBE_API_AUDIT',
    5,
    'YouTube default quota: 100 uploads and 10,000 other units a day per project; the audit raises it.',
  ),
  tiktok: approvalGate(
    'TIKTOK_AUDIT',
    2,
    'TikTok app not audited yet: every post is private (only the account owner sees it) and at most 5 accounts can post per 24 h.',
  ),
  pinterest: approvalGate(
    'PINTEREST_ACCESS',
    29,
    'Pinterest Trial access: pins are created in the Pinterest sandbox, not on the public board.',
  ),
  threads: approvalGate(
    'THREADS_APP_REVIEW',
    28,
    'Threads app not reviewed yet: only accounts added as Threads testers on the app can connect and post.',
  ),
  x: {
    flag: 'X_ENABLED',
    issue: 14,
    level: (c) => (c.X_ENABLED ? 'live' : 'disabled'),
    goLive: 'X_ENABLED=true',
  },
  google_drive: { level: () => 'live' },
  mock: { level: () => 'live' },
};

export interface PlatformAccess {
  platform: string;
  access: AccessLevel;
  issue_url?: string;
  access_notice?: string;
  go_live?: string;
}

export function platformAccess(cfg: Config, platform: string): PlatformAccess {
  const g = Object.hasOwn(GATES, platform) ? GATES[platform] : undefined;
  if (!g) return { platform, access: 'disabled' };
  const access = g.level(cfg);
  return {
    platform,
    access,
    ...(g.issue ? { issue_url: `${ISSUES_URL}/${g.issue}` } : {}),
    ...(access === 'development' && g.limits ? { access_notice: g.limits } : {}),
    ...(access !== 'live' && g.goLive ? { go_live: g.goLive } : {}),
  };
}

/**
 * Throws unless the platform's live API may be called. Returns the access record so callers
 * can pass `access_notice` on to Claude.
 */
export function requireLiveApi(cfg: Config, platform: string): PlatformAccess {
  const a = platformAccess(cfg, platform);
  if (a.access === 'awaiting_api_approval') {
    throw new ToolError(
      'awaiting_api_approval',
      `${platform} is waiting for the platform's API approval; nothing can be sent to it yet.`,
      `Save the post as a draft (when: {type:"draft"}) or remove ${platform}. The approval checklist is ${a.issue_url}; once approved an admin sets ${a.go_live} in the server .env.`,
      { platform, issue: a.issue_url },
    );
  }
  if (a.access === 'disabled') {
    throw new ToolError(
      'platform_disabled',
      `${platform} is switched off on this server.`,
      a.go_live
        ? `Remove ${platform}, or ask an admin to set ${a.go_live} in the server .env (${a.issue_url}).`
        : `Remove ${platform}, or ask an admin to enable it.`,
      { platform, ...(a.issue_url ? { issue: a.issue_url } : {}) },
    );
  }
  return a;
}

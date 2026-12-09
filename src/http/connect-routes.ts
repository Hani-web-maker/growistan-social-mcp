import express, { type Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import type { Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, one } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { LINK_PRINCIPAL } from './approve-routes.js';
import { DRIVE_SCOPES, GoogleClient } from '../connect/google.js';
import { LinkedInConnect, MetaConnect, type MetaPage } from '../connect/platforms.js';
import { sha256Hex } from '../lib/crypto.js';
import { upsertAccount } from '../services/accounts.js';
import { esc, page, putState, takeState } from './web.js';

interface LinkRow {
  id: string;
  brand_id: string;
  platform: string;
  expires_at: Date;
  used_at: Date | null;
}

interface ConnectState {
  link_id: string;
  brand_id: string;
  platform: string;
  verifier?: string;
}

const SYSTEM = { id: 'system:connect', type: 'system' as const };

/**
 * One-time "connect your account" flow, opened by the account owner (often a client, who has
 * no Growistan login). The link is a single-use, 24 h bearer capability; the GET only redirects
 * (link-preview bots do not consume it); it is consumed when the platform consent succeeds.
 */
export function connectRoutes(deps: Deps): Router {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: '50kb' }));
  const base = deps.cfg.PUBLIC_BASE_URL;
  const cb = {
    facebook: `${base}/connect/meta/callback`,
    linkedin: `${base}/connect/linkedin/callback`,
    google_drive: `${base}/connect/google/callback`,
  };

  const meta = () =>
    new MetaConnect(
      deps.cfg.META_APP_ID!,
      deps.cfg.META_APP_SECRET!,
      deps.cfg.META_GRAPH_VERSION,
      deps.cfg.META_LOGIN_CONFIG_ID,
      deps.fetchFn,
    );
  const linkedin = () =>
    new LinkedInConnect(
      deps.cfg.LINKEDIN_CLIENT_ID!,
      deps.cfg.LINKEDIN_CLIENT_SECRET!,
      deps.fetchFn,
    );
  const google = () =>
    new GoogleClient(deps.cfg.GOOGLE_CLIENT_ID!, deps.cfg.GOOGLE_CLIENT_SECRET!, deps.fetchFn);

  const fail = (res: express.Response, msg: string, status = 400, fix?: string) =>
    page(
      res,
      status,
      'Connection failed',
      `<h1>Connection failed</h1><p>${esc(msg)}</p>${fix ? `<div class="box">${esc(fix)}</div>` : ''}<p class="muted">Ask for a new link if this one expired.</p>`,
    );
  const failErr = (res: express.Response, err: unknown) => {
    const e = err as { message?: string; fix?: unknown };
    return fail(
      res,
      e.message ?? 'Unknown error',
      502,
      typeof e.fix === 'string' ? e.fix : undefined,
    );
  };

  /** RLS scope of one connect link: the page sees that link's brand only. */
  const inLinkScope = <T>(st: { link_id: string; brand_id: string }, fn: () => Promise<T>) =>
    withScope({ user: LINK_PRINCIPAL, link: `connect:${st.link_id}`, brandId: st.brand_id }, fn);

  async function consumeLink(c: Parameters<typeof one>[0], id: string): Promise<boolean> {
    const row = await one(
      c,
      'UPDATE connect_links SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND expires_at > $2 RETURNING id',
      [id, deps.now()],
    );
    return Boolean(row);
  }

  r.get('/connect/:token', async (req, res) => {
    if (!/^cl_[A-Za-z0-9_-]{20,80}$/.test(req.params.token))
      return fail(res, 'This link is not valid.', 404);
    const ref = await one<{ id: string; brand_id: string }>(
      deps.db,
      'SELECT id, brand_id FROM link_resolve_connect($1)',
      [sha256Hex(req.params.token)],
    );
    const link = ref
      ? await inLinkScope({ link_id: ref.id, brand_id: ref.brand_id }, () =>
          one<LinkRow>(deps.db, 'SELECT * FROM connect_links WHERE id = $1', [ref.id]),
        )
      : undefined;
    if (!link || link.used_at || link.expires_at.getTime() < deps.now().getTime())
      return fail(res, 'This link has expired or was already used.', 410);
    const st: ConnectState = { link_id: link.id, brand_id: link.brand_id, platform: link.platform };
    if (link.platform === 'facebook') {
      const state = await putState(deps, 'connect', { ...st });
      return res.redirect(302, meta().authUrl(state, cb.facebook));
    }
    if (link.platform === 'linkedin') {
      const state = await putState(deps, 'connect', { ...st });
      return res.redirect(302, linkedin().authUrl(state, cb.linkedin));
    }
    const verifier = randomBytes(32).toString('base64url');
    const state = await putState(deps, 'connect', { ...st, verifier });
    return res.redirect(
      302,
      google().authUrl({
        redirectUri: cb.google_drive,
        scopes: DRIVE_SCOPES,
        state,
        offline: true,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      }),
    );
  });

  r.get('/connect/meta/callback', async (req, res) => {
    const st = await takeState<ConnectState>(deps, 'connect', req.query.state);
    if (!st || st.platform !== 'facebook')
      return fail(res, 'This sign-in expired. Open the link again.');
    if (typeof req.query.code !== 'string')
      return fail(
        res,
        `Facebook did not grant access (${String(req.query.error_description ?? req.query.error ?? 'cancelled')}).`,
      );
    try {
      const m = meta();
      const userToken = await m.exchangeCode(req.query.code, cb.facebook);
      const pages = await m.listPages(userToken);
      if (pages.length === 0)
        return fail(
          res,
          'No Facebook Pages were shared. Open the link again and tick the Page (and its Instagram account).',
        );
      const sel = await putState(deps, 'meta_select', {
        ...st,
        pages: deps.enc.encrypt(JSON.stringify(pages), `meta_select:${st.link_id}`),
      });
      const brand = await inLinkScope(st, () =>
        one<{ name: string }>(deps.db, 'SELECT name FROM brands WHERE id = $1', [st.brand_id]),
      );
      const items = pages
        .map(
          (p, i) =>
            `<label><input type="checkbox" name="page" value="${i}" checked> <b>${esc(p.name)}</b> (Facebook Page)${p.instagram ? ` + Instagram <b>@${esc(p.instagram.username ?? p.instagram.id)}</b>` : ' <span class="muted">(no Instagram linked)</span>'}</label>`,
        )
        .join('');
      return page(
        res,
        200,
        'Choose Pages',
        `<h1>Connect to ${esc(brand?.name ?? 'brand')}</h1><p>Choose the Pages to connect. Linked Instagram accounts connect too.</p>
        <form method="post" action="/connect/meta/select"><input type="hidden" name="state" value="${esc(sel)}">${items}<p><button class="ok">Connect</button></p></form>`,
      );
    } catch (err) {
      deps.log.error({ err }, 'meta connect failed');
      return failErr(res, err);
    }
  });

  r.post('/connect/meta/select', async (req, res) => {
    const st = await takeState<ConnectState & { pages: string }>(
      deps,
      'meta_select',
      req.body?.state,
    );
    if (!st) return fail(res, 'This step expired. Open the link again.');
    const pages = JSON.parse(deps.enc.decrypt(st.pages, `meta_select:${st.link_id}`)) as MetaPage[];
    const chosen = ([] as string[])
      .concat(req.body?.page ?? [])
      .map(Number)
      .filter((i) => Number.isInteger(i) && pages[i])
      .map((i) => pages[i]!);
    if (chosen.length === 0) return fail(res, 'No Page was selected.');
    const connected: string[] = [];
    const ok = await inLinkScope(st, () =>
      tx(deps.db, async (c) => {
        if (!(await consumeLink(c, st.link_id))) return false;
        for (const p of chosen) {
          await upsertAccount(c, deps, {
            brandId: st.brand_id,
            platform: 'facebook',
            remoteId: p.id,
            displayName: p.name,
            token: p.accessToken,
            meta: { connected_via: 'meta' },
          });
          connected.push(`Facebook: ${p.name}`);
          if (p.instagram) {
            await upsertAccount(c, deps, {
              brandId: st.brand_id,
              platform: 'instagram',
              remoteId: p.instagram.id,
              displayName: p.instagram.username ? `@${p.instagram.username}` : p.name,
              username: p.instagram.username ?? null,
              token: p.accessToken,
              meta: { page_id: p.id },
            });
            connected.push(`Instagram: @${p.instagram.username ?? p.instagram.id}`);
          }
        }
        await audit(c, {
          brandId: st.brand_id,
          actor: SYSTEM,
          action: 'account.connect',
          target: 'facebook',
          result: 'ok',
          detail: { connected },
        });
        return true;
      }),
    );
    if (!ok) return fail(res, 'This link has expired or was already used.', 410);
    return page(
      res,
      200,
      'Connected',
      `<h1>Connected</h1><ul>${connected.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><p class="muted">You can close this page.</p>`,
    );
  });

  r.get('/connect/linkedin/callback', async (req, res) => {
    const st = await takeState<ConnectState>(deps, 'connect', req.query.state);
    if (!st || st.platform !== 'linkedin')
      return fail(res, 'This sign-in expired. Open the link again.');
    if (typeof req.query.code !== 'string')
      return fail(
        res,
        `LinkedIn did not grant access (${String(req.query.error_description ?? req.query.error ?? 'cancelled')}).`,
      );
    try {
      const t = await linkedin().exchangeCode(req.query.code, cb.linkedin);
      const ok = await inLinkScope(st, () =>
        tx(deps.db, async (c) => {
          if (!(await consumeLink(c, st.link_id))) return false;
          await upsertAccount(c, deps, {
            brandId: st.brand_id,
            platform: 'linkedin',
            remoteId: t.personUrn,
            displayName: t.name,
            token: t.token,
            tokenExpiresAt: t.expiresAt,
            refreshToken: t.refreshToken ?? null,
            refreshExpiresAt: t.refreshExpiresAt ?? null,
          });
          await audit(c, {
            brandId: st.brand_id,
            actor: SYSTEM,
            action: 'account.connect',
            target: 'linkedin',
            result: 'ok',
            detail: { name: t.name },
          });
          return true;
        }),
      );
      if (!ok) return fail(res, 'This link has expired or was already used.', 410);
      return page(
        res,
        200,
        'Connected',
        `<h1>LinkedIn connected</h1><p>${esc(t.name)}</p><p class="muted">LinkedIn asks you to reconnect about every 60 days; we will remind you.</p>`,
      );
    } catch (err) {
      deps.log.error({ err }, 'linkedin connect failed');
      return failErr(res, err);
    }
  });

  r.get('/connect/google/callback', async (req, res) => {
    const st = await takeState<ConnectState>(deps, 'connect', req.query.state);
    if (!st || st.platform !== 'google_drive')
      return fail(res, 'This sign-in expired. Open the link again.');
    if (typeof req.query.code !== 'string')
      return fail(res, `Google did not grant access (${String(req.query.error ?? 'cancelled')}).`);
    try {
      const g = google();
      const t = await g.exchangeCode(req.query.code, cb.google_drive, st.verifier);
      const claims = g.idClaims(t.id_token ?? '');
      if (!t.refresh_token)
        return fail(
          res,
          'Google did not return offline access. Remove the app at myaccount.google.com/permissions and try again.',
        );
      if (!t.scope?.includes('drive.readonly'))
        return fail(
          res,
          'Drive read access was not granted. Open the link again and tick Google Drive.',
        );
      const ok = await inLinkScope(st, () =>
        tx(deps.db, async (c) => {
          if (!(await consumeLink(c, st.link_id))) return false;
          await upsertAccount(c, deps, {
            brandId: st.brand_id,
            platform: 'google_drive',
            remoteId: claims.email ?? claims.sub,
            displayName: claims.email ?? 'Google Drive',
            token: t.access_token,
            tokenExpiresAt: new Date(deps.now().getTime() + t.expires_in * 1000),
            refreshToken: t.refresh_token,
            scopes: (t.scope ?? '').split(' '),
          });
          await audit(c, {
            brandId: st.brand_id,
            actor: SYSTEM,
            action: 'account.connect',
            target: 'google_drive',
            result: 'ok',
            detail: { email: claims.email },
          });
          return true;
        }),
      );
      if (!ok) return fail(res, 'This link has expired or was already used.', 410);
      return page(
        res,
        200,
        'Connected',
        `<h1>Google Drive connected</h1><p>${esc(claims.email ?? '')} (read-only)</p>`,
      );
    } catch (err) {
      deps.log.error({ err }, 'google drive connect failed');
      return failErr(res, err);
    }
  });

  return r;
}

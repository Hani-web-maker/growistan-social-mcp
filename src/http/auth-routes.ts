import express, { type Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import type { PgOAuthProvider } from '../auth/provider.js';
import { GoogleClient, LOGIN_SCOPES } from '../connect/google.js';
import type { Deps } from '../context.js';
import {
  createSession,
  csrfToken,
  csrfValid,
  esc,
  getSession,
  loginRedirect,
  page,
  peekState,
  putState,
  safeNext,
  takeState,
} from './web.js';

interface PendingAuthorize {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  scopes: string[];
}

/** Google sign-in for approvers, and the consent screen of the MCP OAuth flow. */
export function authRoutes(deps: Deps, provider: PgOAuthProvider): Router {
  const r = express.Router();
  // Scoped to this router's own form: an app-wide parser would cap every other page's form.
  r.use('/oauth/consent', express.urlencoded({ extended: false, limit: '20kb' }));
  const google = () => {
    if (!deps.cfg.GOOGLE_CLIENT_ID || !deps.cfg.GOOGLE_CLIENT_SECRET)
      throw new Error('GOOGLE_CLIENT_ID/SECRET are not set.');
    return new GoogleClient(deps.cfg.GOOGLE_CLIENT_ID, deps.cfg.GOOGLE_CLIENT_SECRET, deps.fetchFn);
  };
  const redirectUri = `${deps.cfg.PUBLIC_BASE_URL}/auth/google/callback`;

  r.get('/auth/google/start', async (req, res) => {
    const verifier = randomBytes(32).toString('base64url');
    const state = await putState(deps, 'google_login', {
      next: safeNext(req.query.next),
      verifier,
    });
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    res.redirect(
      302,
      google().authUrl({
        redirectUri,
        scopes: LOGIN_SCOPES,
        state,
        offline: false,
        codeChallenge: challenge,
      }),
    );
  });

  r.get('/auth/google/callback', async (req, res) => {
    const st = await takeState<{ next: string; verifier: string }>(
      deps,
      'google_login',
      req.query.state,
    );
    if (!st || typeof req.query.code !== 'string') {
      page(
        res,
        400,
        'Sign-in failed',
        '<h1>Sign-in failed</h1><p>The sign-in link expired or was already used. Go back and try again.</p>',
      );
      return;
    }
    try {
      const g = google();
      const tokens = await g.exchangeCode(req.query.code, redirectUri, st.verifier);
      const claims = g.idClaims(tokens.id_token ?? '');
      const email = claims.email?.toLowerCase();
      if (
        !email ||
        !claims.email_verified ||
        !deps.cfg.ALLOWED_GOOGLE_EMAILS.map((e) => e.toLowerCase()).includes(email)
      ) {
        deps.log.warn({ email }, 'sign-in refused: not allow-listed');
        page(
          res,
          403,
          'Not allowed',
          `<h1>This Google account is not allowed</h1><p>${esc(email ?? 'Unknown account')} cannot approve Growistan Social actions. Sign in with an approved Growistan account.</p>`,
        );
        return;
      }
      await createSession(deps, res, email);
      res.redirect(302, st.next);
    } catch (err) {
      deps.log.error({ err }, 'google sign-in failed');
      page(
        res,
        502,
        'Sign-in failed',
        '<h1>Sign-in failed</h1><p>Google sign-in did not complete. Please try again.</p>',
      );
    }
  });

  r.get('/oauth/consent', async (req, res) => {
    const pending = await peekState<PendingAuthorize>(deps, 'mcp_authorize', req.query.req);
    if (!pending) {
      page(
        res,
        400,
        'Expired',
        '<h1>This connection request expired</h1><p>Start again from Claude (Settings → Connectors).</p>',
      );
      return;
    }
    const session = await getSession(deps, req);
    if (!session) return loginRedirect(req, res);
    const host = new URL(pending.redirect_uri).host;
    const reqId = String(req.query.req);
    page(
      res,
      200,
      'Allow access',
      `
      <h1>Allow ${esc(pending.client_name)} to manage social media?</h1>
      <p>You are signed in as <b>${esc(session.email)}</b>.</p>
      <div class="box">${esc(pending.client_name)} will be able to create, schedule and publish posts, import media and read results for the brands you can access. Every action is checked against each brand's policy and written to the audit log.</div>
      <p class="muted">After you allow it, you will be sent to <b>${esc(host)}</b>. Only continue if you started this from Claude.</p>
      <form method="post" action="/oauth/consent">
        <input type="hidden" name="req" value="${esc(reqId)}">
        <input type="hidden" name="csrf" value="${esc(csrfToken(deps, session, `consent:${reqId}`))}">
        <button class="ok" name="decision" value="allow">Allow</button>
        <button class="no" name="decision" value="deny">Deny</button>
      </form>`,
    );
  });

  r.post('/oauth/consent', async (req, res) => {
    const session = await getSession(deps, req);
    const reqId = String(req.body?.req ?? '');
    if (!session || !csrfValid(deps, session, `consent:${reqId}`, req.body?.csrf)) {
      page(
        res,
        403,
        'Refused',
        '<h1>Request refused</h1><p>Your session expired. Start again from Claude.</p>',
      );
      return;
    }
    const pending = await takeState<PendingAuthorize>(deps, 'mcp_authorize', reqId);
    if (!pending) {
      page(
        res,
        400,
        'Expired',
        '<h1>This connection request expired</h1><p>Start again from Claude.</p>',
      );
      return;
    }
    if (req.body?.decision !== 'allow') {
      const u = new URL(pending.redirect_uri);
      u.searchParams.set('error', 'access_denied');
      if (pending.state !== null) u.searchParams.set('state', pending.state);
      res.redirect(302, u.toString());
      return;
    }
    const url = await provider.issueCode({
      clientId: pending.client_id,
      email: session.email,
      redirectUri: pending.redirect_uri,
      codeChallenge: pending.code_challenge,
      scopes: pending.scopes,
      state: pending.state,
    });
    res.redirect(302, url);
  });

  return r;
}

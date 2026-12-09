import { personAllowed } from '../auth/people.js';
import type { Request, Response } from 'express';
import type { Deps } from '../context.js';
import { one } from '../db/repo.js';
import { hmacHex, randomToken, safeEqual, sha256Hex } from '../lib/crypto.js';
import { scrubSecrets } from '../lib/secrets.js';

/** Escape for HTML text and attribute values. Every dynamic value in a page goes through this. */
export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};

export function page(res: Response, status: number, title: string, body: string): void {
  res
    .status(status)
    .set(SECURITY_HEADERS)
    .type('html')
    .send(
      scrubSecrets(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Growistan Social</title>
<style>
 body{font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f5f6f8;color:#1d2430}
 main{max-width:640px;margin:40px auto;background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
 h1{font-size:22px;margin:0 0 16px} .muted{color:#5b6472;font-size:14px}
 .box{background:#f5f6f8;border-radius:8px;padding:12px 16px;margin:12px 0;white-space:pre-wrap;word-break:break-word}
 button{font:inherit;padding:10px 18px;border-radius:8px;border:0;cursor:pointer;margin-right:8px}
 .ok{background:#1f7a4d;color:#fff} .no{background:#e8eaee;color:#1d2430} .warn{color:#9a4d00}
 img{max-width:100%;border-radius:8px} label{display:block;margin:8px 0} code{background:#eef0f3;padding:1px 5px;border-radius:4px}
 textarea{box-sizing:border-box;width:100%;font:inherit;padding:10px 12px;border:1px solid #cfd4dc;border-radius:8px;margin:4px 0 12px}
 input[name=note]{box-sizing:border-box;font:inherit;padding:8px 10px;border:1px solid #cfd4dc;border-radius:8px}
 .target{border-top:1px solid #e8eaee;padding-top:8px;margin-top:16px} .actions{margin-top:16px}
 @media (max-width:600px){main{margin:0;border-radius:0;padding:18px 16px;box-shadow:none} button{width:100%;margin:6px 0;padding:14px}}
</style></head><body><main>${body}</main></body></html>`),
    );
}

// ---------- sessions (human approvers) ----------

export const SESSION_COOKIE = 'gsm_sess';
export const SESSION_TTL_MS = 12 * 3_600_000;

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function createSession(deps: Deps, res: Response, email: string): Promise<void> {
  const id = randomToken();
  await deps.db.query('INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)', [
    sha256Hex(id),
    email.toLowerCase(),
    new Date(deps.now().getTime() + SESSION_TTL_MS),
  ]);
  res.cookie(SESSION_COOKIE, id, {
    httpOnly: true,
    secure: deps.cfg.PUBLIC_BASE_URL.startsWith('https://'),
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

export interface Session {
  id: string;
  email: string;
}

export async function getSession(deps: Deps, req: Request): Promise<Session | null> {
  const id = cookies(req)[SESSION_COOKIE];
  if (!id) return null;
  const row = await one<{ email: string }>(
    deps.db,
    'SELECT email FROM web_sessions WHERE id_hash = $1 AND expires_at > $2',
    [sha256Hex(id), deps.now()],
  );
  if (!row) return null;
  if (!(await personAllowed(deps, row.email))) return null;
  return { id, email: row.email };
}

/** CSRF token tied to the session and the purpose (e.g. the approval id). */
export function csrfToken(deps: Deps, session: Session, purpose: string): string {
  return hmacHex(deps.cfg.SESSION_SECRET, `${session.id}:${purpose}`);
}

export function csrfValid(deps: Deps, session: Session, purpose: string, token: unknown): boolean {
  return typeof token === 'string' && safeEqual(token, csrfToken(deps, session, purpose));
}

/** Only same-site relative paths may be used as post-login destinations. */
export function safeNext(next: unknown): string {
  const s = typeof next === 'string' ? next : '/';
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') ? s : '/';
}

export function loginRedirect(req: Request, res: Response): void {
  res.redirect(302, `/auth/google/start?next=${encodeURIComponent(req.originalUrl)}`);
}

// ---------- one-time flow state ----------

export async function putState(
  deps: Deps,
  kind: string,
  payload: Record<string, unknown>,
  ttlMs = 15 * 60_000,
): Promise<string> {
  const state = randomToken('st_');
  await deps.db.query(
    'INSERT INTO flow_states (state_hash, kind, payload, expires_at) VALUES ($1, $2, $3, $4)',
    [sha256Hex(state), kind, JSON.stringify(payload), new Date(deps.now().getTime() + ttlMs)],
  );
  return state;
}

/** Read and consume a state exactly once. */
export async function takeState<T = Record<string, unknown>>(
  deps: Deps,
  kind: string,
  state: unknown,
): Promise<T | null> {
  if (typeof state !== 'string' || state.length > 200) return null;
  const row = await one<{ payload: T }>(
    deps.db,
    'UPDATE flow_states SET consumed_at = $3 WHERE state_hash = $1 AND kind = $2 AND consumed_at IS NULL AND expires_at > $3 RETURNING payload',
    [sha256Hex(state), kind, deps.now()],
  );
  return row?.payload ?? null;
}

export async function peekState<T = Record<string, unknown>>(
  deps: Deps,
  kind: string,
  state: unknown,
): Promise<T | null> {
  if (typeof state !== 'string' || state.length > 200) return null;
  const row = await one<{ payload: T }>(
    deps.db,
    'SELECT payload FROM flow_states WHERE state_hash = $1 AND kind = $2 AND consumed_at IS NULL AND expires_at > $3',
    [sha256Hex(state), kind, deps.now()],
  );
  return row?.payload ?? null;
}

import express, { type Router } from 'express';
import type { Deps } from '../context.js';
import { readReportToken } from '../services/reports.js';
import { page } from './web.js';

/**
 * GET /reports/<signed token>: a stored monthly report PDF (issue #42). The token is an HMAC
 * over the storage key and expiry, so it cannot be forged or extended, and it names only a
 * report key, never an arbitrary path.
 */
export function reportRoutes(deps: Deps): Router {
  const r = express.Router();
  r.get('/reports/:token', async (req, res) => {
    const t = readReportToken(deps, req.params.token);
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if ('error' in t) {
      const expired = t.error === 'expired';
      return page(
        res,
        expired ? 410 : 404,
        expired ? 'Link expired' : 'Not found',
        expired
          ? '<h1>This report link has expired</h1><p>Ask your Growistan contact for a new link.</p>'
          : '<h1>Report not found</h1>',
      );
    }
    let pdf: Buffer;
    try {
      pdf = await deps.storage.getPrivate(t.key);
    } catch {
      return page(res, 404, 'Not found', '<h1>Report not found</h1>');
    }
    const name = t.key
      .split('/')
      .pop()!
      .replace(/-[\w-]{16}\.pdf$/, '.pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report-${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(pdf);
  });
  return r;
}

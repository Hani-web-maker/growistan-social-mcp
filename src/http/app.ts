import { safeEqual, sha256Hex } from '../lib/crypto.js';
import { HttpCounters, metricsText } from '../ops/metrics.js';
import { opsSnapshot, readiness } from '../ops/snapshot.js';
import { reportRoutes } from './report-routes.js';
import { callerFor } from '../auth/people.js';
import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  RateLimiterMemory,
  RateLimiterRedis,
  type RateLimiterAbstract,
} from 'rate-limiter-flexible';
import type { Redis } from 'ioredis';
import { PgOAuthProvider, SCOPE } from '../auth/provider.js';
import { mcpResourceUrl } from '../config.js';
import type { Caller, Deps } from '../context.js';
import { buildMcpServer } from '../mcp/server.js';
import { approveRoutes } from './approve-routes.js';
import { authRoutes } from './auth-routes.js';
import { legalRoutes } from './legal-routes.js';
import { connectRoutes } from './connect-routes.js';
import { esc, page, SECURITY_HEADERS } from './web.js';
import { VERSION } from '../version.js';

/** Secrets that appear in paths (approval and connect tokens) are cut from logs. */
export function redactPath(path: string): string {
  return path.replace(/\b(apv_|cl_|st_|req_)[A-Za-z0-9_-]+/g, '$1…').split('?')[0]!;
}

/** Paths that sign people in, mint tokens, register clients or carry one-time link tokens. */
export const AUTH_PATHS = /^\/(authorize|token|register|revoke|auth\/|connect\/|approve\/|oauth\/)/;
/** Paths under the general per-IP limit (everything except health checks). */
const LIMITED_PATHS =
  /^\/(mcp|authorize|token|register|revoke|auth\/|connect\/|approve\/|oauth\/|\.well-known\/)/;

function limiterFor(redis: Redis | null, prefix: string, points: number): RateLimiterAbstract {
  return redis
    ? new RateLimiterRedis({
        storeClient: redis,
        keyPrefix: prefix,
        points,
        duration: 60,
        insuranceLimiter: new RateLimiterMemory({ points, duration: 60 }),
      })
    : new RateLimiterMemory({ keyPrefix: prefix, points, duration: 60 });
}

/** Express middleware: general + stricter auth bucket per client IP (from Caddy's X-Forwarded-For). */
export function ipRateLimiter(deps: Deps, redis: Redis | null) {
  const general = limiterFor(redis, 'gsm_rl_ip', deps.cfg.IP_RATE_LIMIT_PER_MINUTE);
  const auth = limiterFor(redis, 'gsm_rl_ip_auth', deps.cfg.IP_AUTH_RATE_LIMIT_PER_MINUTE);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!LIMITED_PATHS.test(req.path)) return next();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    try {
      await general.consume(ip);
      if (AUTH_PATHS.test(req.path)) await auth.consume(ip);
      next();
    } catch (rej) {
      // With Redis down, rate-limiter-flexible falls back to the in-memory insurance limiter,
      // so a rejection here always means "over the limit".
      const ms = (rej as { msBeforeNext?: number }).msBeforeNext ?? 60_000;
      res.setHeader('Retry-After', String(Math.ceil(ms / 1000)));
      res
        .status(429)
        .set(SECURITY_HEADERS)
        .json({
          error: 'rate_limited',
          message: `Too many requests from your address. Wait ${Math.ceil(ms / 1000)} s.`,
        });
    }
  };
}

export interface AppOptions {
  redis?: Redis | null;
}

export function createApp(
  deps: Deps,
  opts: AppOptions = {},
): { app: Express; provider: PgOAuthProvider } {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const provider = new PgOAuthProvider(deps);
  const issuer = new URL(deps.cfg.PUBLIC_BASE_URL);
  const resource = new URL(mcpResourceUrl(deps.cfg));

  const httpCounters = new HttpCounters();

  // Request id + access log (no query strings, no tokens).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id =
      typeof req.headers['x-request-id'] === 'string' &&
      /^[\w-]{1,64}$/.test(req.headers['x-request-id'])
        ? req.headers['x-request-id']
        : randomUUID();
    res.locals.requestId = id;
    res.setHeader('X-Request-Id', id);
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      httpCounters.observe(
        req.method,
        req.path,
        res.statusCode,
        Number(process.hrtime.bigint() - start) / 1e6,
      );
      deps.log.info(
        {
          req: id,
          method: req.method,
          path: redactPath(req.originalUrl),
          status: res.statusCode,
          ms: Number((process.hrtime.bigint() - start) / 1_000_000n),
        },
        'http',
      );
    });
    next();
  });

  // Per-IP limits run before authentication and before any database work, so a flood of
  // unauthenticated requests (bad tokens, link guessing, DCR spam) costs one Redis call each.
  const ipLimit = ipRateLimiter(deps, opts.redis ?? null);
  app.use(ipLimit);

  app.get('/health', async (_req, res) => {
    const checks: Record<string, boolean> = {};
    checks.db = await deps.db.query('SELECT 1').then(
      () => true,
      () => false,
    );
    checks.storage = await deps.storage.healthy();
    if (opts.redis)
      checks.redis = await opts.redis.ping().then(
        (p) => p === 'PONG',
        () => false,
      );
    const okAll = Object.values(checks).every(Boolean);
    res.status(okAll ? 200 : 503).json({ ok: okAll, checks, version: VERSION });
  });

  // Readiness (#43): database, storage, Redis and every migration of this build applied.
  app.get('/ready', async (_req, res) => {
    const r = await readiness(
      deps,
      opts.redis ? () => opts.redis!.ping().then((p) => p === 'PONG') : undefined,
    );
    res.status(r.ready ? 200 : 503).json(r);
  });

  // Prometheus metrics (#43), behind a bearer token; 404 when METRICS_TOKEN is not set.
  app.get('/metrics', async (req, res) => {
    const want = deps.cfg.METRICS_TOKEN;
    if (!want) return void res.status(404).json({ error: 'not_found' });
    const got = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!safeEqual(sha256Hex(got), sha256Hex(want))) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return void res.status(401).json({ error: 'unauthorized' });
    }
    const mem = process.memoryUsage();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(
      metricsText(await opsSnapshot(deps), httpCounters, deps.now(), {
        uptimeS: process.uptime(),
        rssBytes: mem.rss,
        heapBytes: mem.heapUsed,
      }),
    );
  });

  app.get('/', (_req, res) =>
    page(
      res,
      200,
      'Growistan Social',
      `<h1>Growistan Social MCP</h1><p>This server is used by Claude as a custom connector at <code>${esc(resource.href)}</code>.</p>`,
    ),
  );

  // OAuth 2.1: metadata (RFC 8414 + RFC 9728), DCR, authorize, token, revoke.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      scopesSupported: [SCOPE],
      resourceName: 'Growistan Social',
      serviceDocumentationUrl: new URL(`${deps.cfg.PUBLIC_BASE_URL}/`),
    }),
  );
  app.use(authRoutes(deps, provider));
  app.use(approveRoutes(deps));
  app.use(reportRoutes(deps));
  app.use(connectRoutes(deps));
  app.use(legalRoutes(deps));

  if (deps.cfg.ENABLE_MOCK_PLATFORM) {
    app.get('/mock/:id', (req, res) =>
      page(
        res,
        200,
        'Mock post',
        `<h1>Mock post ${esc(req.params.id)}</h1><p>Published to the test platform.</p>`,
      ),
    );
  }

  // ---- /mcp (Streamable HTTP, stateless) ----
  const limiter: RateLimiterAbstract = opts.redis
    ? new RateLimiterRedis({
        storeClient: opts.redis,
        keyPrefix: 'gsm_rl_mcp',
        points: deps.cfg.MCP_RATE_LIMIT_PER_MINUTE,
        duration: 60,
        insuranceLimiter: new RateLimiterMemory({
          points: deps.cfg.MCP_RATE_LIMIT_PER_MINUTE,
          duration: 60,
        }),
      })
    : new RateLimiterMemory({ points: deps.cfg.MCP_RATE_LIMIT_PER_MINUTE, duration: 60 });

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });

  const rateLimit = async (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.auth?.clientId ?? 'anon'}:${String(req.auth?.extra?.email ?? '')}`;
    try {
      await limiter.consume(key);
      next();
    } catch (rej) {
      const ms = (rej as { msBeforeNext?: number }).msBeforeNext ?? 60_000;
      res.setHeader('Retry-After', String(Math.ceil(ms / 1000)));
      res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: `Rate limit: wait ${Math.ceil(ms / 1000)} s.` },
        id: null,
      });
    }
  };

  app.post(
    '/mcp',
    bearer,
    rateLimit,
    express.json({ limit: '20mb' }),
    async (req: Request, res: Response) => {
      const caller: Caller = await callerFor(deps, {
        id: req.auth!.clientId,
        type: 'claude',
        email: String(req.auth!.extra?.email ?? ''),
        requestId: String(res.locals.requestId),
      });
      const server = buildMcpServer(deps, caller);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        deps.log.error({ err, req: res.locals.requestId }, 'mcp request failed');
        if (!res.headersSent)
          res
            .status(500)
            .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    },
  );
  const notAllowed = (_req: Request, res: Response) => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: this server is stateless; use POST.' },
        id: null,
      });
  };
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  app.use((_req, res) => {
    res.status(404).set(SECURITY_HEADERS).json({ error: 'not_found' });
  });
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // Body-parser refusals (too large, malformed) are the client's mistake, not a server error.
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      deps.log.warn({ err: err.message, req: res.locals.requestId }, 'request refused');
      if (!res.headersSent)
        res
          .status(status)
          .set(SECURITY_HEADERS)
          .json({ error: status === 413 ? 'request_too_large' : 'bad_request' });
      return;
    }
    deps.log.error({ err, req: res.locals.requestId }, 'unhandled error');
    if (!res.headersSent)
      res.status(500).json({ error: 'internal_error', request_id: res.locals.requestId });
  });
  return { app, provider };
}

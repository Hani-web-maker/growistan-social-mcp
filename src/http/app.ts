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
import { connectRoutes } from './connect-routes.js';
import { esc, page, SECURITY_HEADERS } from './web.js';

/** Secrets that appear in paths (approval and connect tokens) are cut from logs. */
export function redactPath(path: string): string {
  return path.replace(/\b(apv_|cl_|st_|req_)[A-Za-z0-9_-]+/g, '$1…').split('?')[0]!;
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
    res.status(okAll ? 200 : 503).json({ ok: okAll, checks, version: '0.1.0' });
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
  app.use(connectRoutes(deps));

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
      res
        .status(429)
        .json({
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
      const caller: Caller = {
        actor: {
          id: req.auth!.clientId,
          type: 'claude',
          email: String(req.auth!.extra?.email ?? ''),
          requestId: String(res.locals.requestId),
        },
        brandAccess: 'all',
      };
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
    deps.log.error({ err, req: res.locals.requestId }, 'unhandled error');
    if (!res.headersSent)
      res.status(500).json({ error: 'internal_error', request_id: res.locals.requestId });
  });
  return { app, provider };
}

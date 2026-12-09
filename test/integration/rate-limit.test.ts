/**
 * Per-IP rate limits on public endpoints (#26): they answer 429 before authentication and
 * before any database work, in memory and with Redis (shared between app instances).
 */
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { makeDeps, type TestDeps } from '../helpers.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

let deps: TestDeps;
let redis: Redis;
let acquired = 0;

beforeAll(async () => {
  deps = await makeDeps({
    env: { IP_RATE_LIMIT_PER_MINUTE: '6', IP_AUTH_RATE_LIMIT_PER_MINUTE: '3' },
  });
  deps.db.on('acquire', () => {
    acquired += 1;
  });
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  await redis.del(
    ...(await redis.keys('gsm_rl_ip*')),
    'gsm_rl_ip_placeholder', // del needs at least one key
  );
});

afterAll(async () => {
  redis.disconnect();
  await deps.close();
});

const stores: Array<[string, () => Redis | null]> = [
  ['memory', () => null],
  ['redis', () => redis],
];
describe.each(stores)('per-IP limits (%s store)', (_name, store) => {
  it('limits link pages and sign-in endpoints at the auth budget, before touching the database', async () => {
    const app = createApp(deps, { redis: store() }).app;
    const ip = `198.51.100.${_name === 'memory' ? 1 : 2}`;
    for (let i = 0; i < 3; i += 1) {
      const r = await request(app)
        .get(`/connect/cl_${'x'.repeat(30)}${i}`)
        .set('X-Forwarded-For', ip);
      expect(r.status).not.toBe(429);
    }
    const before = acquired;
    const blocked = await request(app)
      .get(`/connect/cl_${'y'.repeat(30)}`)
      .set('X-Forwarded-For', ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.body.error).toBe('rate_limited');
    const token = await request(app)
      .post('/token')
      .set('X-Forwarded-For', ip)
      .type('form')
      .send({ grant_type: 'authorization_code', code: 'x' });
    expect(token.status).toBe(429);
    expect(acquired).toBe(before); // no database connection was checked out
  });

  it('limits /mcp per IP even with junk bearer tokens (no token lookup once limited)', async () => {
    const app = createApp(deps, { redis: store() }).app;
    const ip = `203.0.113.${_name === 'memory' ? 1 : 2}`;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await request(app)
        .post('/mcp')
        .set('X-Forwarded-For', ip)
        .set('Authorization', `Bearer junk-${i}`)
        .send({});
      statuses.push(r.status);
    }
    expect(statuses.every((s) => s === 401)).toBe(true);
    const before = acquired;
    const r = await request(app)
      .post('/mcp')
      .set('X-Forwarded-For', ip)
      .set('Authorization', 'Bearer junk-7')
      .send({});
    expect(r.status).toBe(429);
    expect(acquired).toBe(before);
  });

  it('counts each IP separately and never limits /health', async () => {
    const app = createApp(deps, { redis: store() }).app;
    const other = await request(app)
      .post('/mcp')
      .set('X-Forwarded-For', `192.0.2.${_name === 'memory' ? 10 : 20}`)
      .send({});
    expect(other.status).toBe(401);
    for (let i = 0; i < 10; i += 1) {
      const h = await request(app)
        .get('/health')
        .set('X-Forwarded-For', `203.0.113.${_name === 'memory' ? 1 : 2}`);
      expect(h.status).not.toBe(429);
    }
  });
});

it('shares the budget across app instances through Redis', async () => {
  const a = createApp(deps, { redis }).app;
  const b = createApp(deps, { redis }).app;
  const ip = '198.51.100.77';
  for (let i = 0; i < 3; i += 1) {
    await request(i % 2 ? a : b)
      .get('/approve/apv_' + 'z'.repeat(30))
      .set('X-Forwarded-For', ip);
  }
  const r = await request(a)
    .get('/approve/apv_' + 'z'.repeat(30))
    .set('X-Forwarded-For', ip);
  expect(r.status).toBe(429);
});

it('keeps limiting with the in-memory insurance limiter when Redis is down', async () => {
  const broken = new Redis('redis://127.0.0.1:1', {
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  broken.on('error', () => undefined);
  const app = createApp(deps, { redis: broken }).app;
  const statuses: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    const r = await request(app).post('/mcp').set('X-Forwarded-For', '192.0.2.99').send({});
    statuses.push(r.status);
  }
  expect(statuses.slice(0, 6).every((s) => s === 401)).toBe(true);
  expect(statuses[6]).toBe(429);
  broken.disconnect();
});

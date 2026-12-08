import { setTimeout as sleep } from 'node:timers/promises';
import type { Deps } from '../context.js';
import type { Alerter } from '../lib/alerts.js';
import { collectDueMetrics } from '../services/metrics.js';
import { checkAccounts, cleanup } from './maintenance.js';
import { Publisher } from './publisher.js';
import { RenditionWorker } from './renditions.js';

export const DUE_CHANNEL = 'gsm_due';

/**
 * The worker loop: wake on pg NOTIFY (something became due now) or every WORKER_POLL_MS.
 * Runs as its own process (`node dist/worker-main.js`), independent of Claude and the web server.
 * Video conversions run in a second loop beside it, so a long conversion never delays a publish.
 */
export async function runWorker(deps: Deps, alert: Alerter, signal: AbortSignal): Promise<void> {
  const publisher = new Publisher(deps, alert);
  const listener = await deps.db.connect();
  let wake: (() => void) | null = null;
  listener.on('notification', () => wake?.());
  await listener.query(`LISTEN ${DUE_CHANNEL}`);
  // One abort listener for the process lifetime (not one per poll).
  signal.addEventListener('abort', () => wake?.(), { once: true });
  let lastHourly = 0;
  deps.log.info({ worker: publisher.workerId }, 'worker started');
  const video = videoLoop(deps, signal);
  try {
    while (!signal.aborted) {
      try {
        let n: number;
        do {
          n = await publisher.tick();
        } while (n > 0 && !signal.aborted);
        await collectDueMetrics(deps);
        if (Date.now() - lastHourly > 3_600_000) {
          lastHourly = Date.now();
          await checkAccounts(deps, alert);
          await cleanup(deps);
        }
      } catch (err) {
        deps.log.error({ err }, 'worker tick failed');
      }
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.cfg.WORKER_POLL_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  } finally {
    await listener.query(`UNLISTEN ${DUE_CHANNEL}`).catch(() => undefined);
    listener.release();
    await video;
    deps.log.info('worker stopped');
  }
}

async function videoLoop(deps: Deps, signal: AbortSignal): Promise<void> {
  const worker = new RenditionWorker(deps);
  while (!signal.aborted) {
    let n = 0;
    try {
      n = await worker.tick();
    } catch (err) {
      deps.log.error({ err }, 'video tick failed');
    }
    if (n > 0 || signal.aborted) continue;
    await sleep(deps.cfg.WORKER_POLL_MS, undefined, { signal }).catch(() => undefined);
  }
}

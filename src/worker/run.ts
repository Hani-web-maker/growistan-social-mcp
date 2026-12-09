import { setTimeout as sleep } from 'node:timers/promises';
import type { Deps } from '../context.js';
import type { Alerter } from '../lib/alerts.js';
import { sendApprovalEmails } from '../services/approvals.js';
import { sendQueuedReplies, syncEngagement } from '../services/engagement.js';
import { backfillMetrics, collectDueMetrics } from '../services/metrics.js';
import { backfillPhashes, checkAccounts, cleanup } from './maintenance.js';
import { sendDailyOps } from '../ops/daily.js';
import { beat } from '../ops/snapshot.js';
import { Publisher } from './publisher.js';
import { RenditionWorker } from './renditions.js';
import { StudioWorker } from './studio.js';

export const DUE_CHANNEL = 'gsm_due';

/**
 * The worker loop: wake on pg NOTIFY (something became due now) or every WORKER_POLL_MS.
 * Runs as its own process (`node dist/worker-main.js`), independent of Claude and the web server.
 * Video conversions and studio jobs run in their own loops beside it, so a long conversion never delays a publish.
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
  const video = jobLoop(deps, signal, new RenditionWorker(deps), 'video');
  const studio = jobLoop(deps, signal, new StudioWorker(deps), 'studio');
  try {
    while (!signal.aborted) {
      try {
        let n: number;
        do {
          n = await publisher.tick();
        } while (n > 0 && !signal.aborted);
        await collectDueMetrics(deps);
        await sendApprovalEmails(deps);
        await sendQueuedReplies(deps);
        await syncEngagement(deps);
        await sendDailyOps(deps);
        await beat(deps);
        if (Date.now() - lastHourly > 3_600_000) {
          lastHourly = Date.now();
          await checkAccounts(deps, alert);
          await cleanup(deps);
          await backfillPhashes(deps);
          await backfillMetrics(deps);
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
    await Promise.all([video, studio]);
    deps.log.info('worker stopped');
  }
}

/**
 * A background job loop (video renditions; studio jobs). Each has its own loop so a long
 * render never delays a platform conversion, and neither delays publishing.
 */
async function jobLoop(
  deps: Deps,
  signal: AbortSignal,
  worker: { tick(): Promise<number> },
  name: string,
): Promise<void> {
  while (!signal.aborted) {
    let n = 0;
    try {
      n = await worker.tick();
    } catch (err) {
      deps.log.error({ err }, `${name} tick failed`);
    }
    if (n > 0 || signal.aborted) continue;
    await sleep(deps.cfg.WORKER_POLL_MS, undefined, { signal }).catch(() => undefined);
  }
}

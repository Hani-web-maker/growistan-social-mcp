import { bootstrap } from './bootstrap.js';
import { createAlerter } from './lib/alerts.js';
import { runWorker } from './worker/run.js';

const rt = await bootstrap();
const ctrl = new AbortController();
const alert = createAlerter(rt.deps.cfg, rt.deps.log);
const done = runWorker(rt.deps, alert, ctrl.signal);

async function stop(signal: string): Promise<void> {
  rt.deps.log.info({ signal }, 'worker shutting down (finishing current publishes)');
  ctrl.abort();
  setTimeout(() => process.exit(1), 60_000).unref();
  await done;
  await rt.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

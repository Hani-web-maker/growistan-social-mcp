import { bootstrap } from './bootstrap.js';
import { createApp } from './http/app.js';
import { closeGraphics } from './studio/graphics.js';

const rt = await bootstrap();
const { app } = createApp(rt.deps, { redis: rt.redis });
const server = app.listen(rt.deps.cfg.PORT, () => {
  rt.deps.log.info(
    { port: rt.deps.cfg.PORT, mcp: `${rt.deps.cfg.PUBLIC_BASE_URL}/mcp` },
    'server listening',
  );
});
server.headersTimeout = 65_000;
server.requestTimeout = 300_000;

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  rt.deps.log.info({ signal }, 'shutting down');
  server.close();
  setTimeout(() => process.exit(1), 25_000).unref();
  await closeGraphics().catch(() => undefined);
  await rt.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

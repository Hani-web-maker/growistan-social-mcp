import { loadConfig } from '../config.js';
import { createPool } from './pool.js';
import { migrate } from './migrate.js';

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
migrate(db)
  .then((applied) => {
    process.stdout.write(`Migrations applied: ${applied.length ? applied.join(', ') : 'none'}\n`);
    return db.end();
  })
  .catch(async (err: unknown) => {
    process.stderr.write(`${(err as Error).message}\n`);
    await db.end();
    process.exit(1);
  });

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Import this module before AppModule: ConfigModule reads the environment when
// AppModule is first loaded. Suites share one process (runInBand), so the
// previous values are restored afterwards.
const previous = {
  MAIL_DELIVERY: process.env.MAIL_DELIVERY,
  LOCAL_MAIL_DIR: process.env.LOCAL_MAIL_DIR,
};

export const outbox = mkdtempSync(join(tmpdir(), 'thought-diary-local-mail-'));
process.env.MAIL_DELIVERY = 'local';
process.env.LOCAL_MAIL_DIR = outbox;

export function restoreMailEnvironment() {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(outbox, { recursive: true, force: true });
}

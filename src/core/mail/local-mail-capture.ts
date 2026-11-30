import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { renderMail } from './mail-content';
import { MailDelivery, type MailMessage } from './mail-delivery';

// Development/test-only outbox. Messages, including their actionable links,
// are written as private files on the local machine and are never sent, logged,
// returned by the API, or stored in the database. Only the operator CLI
// (`npm run mail:local`) reads them; there is no HTTP route.

export type CapturedMail = {
  id: string;
  purpose: MailMessage['purpose'];
  to: string;
  subject: string;
  text: string;
  link: string;
  createdAt: string;
  expiresAt: string;
  organizationName?: string;
  invitationType?: 'CLIENT' | 'COUNSELOR';
};

export type CapturedMailFilter = {
  to?: string;
  purpose?: MailMessage['purpose'];
  limit?: number;
};

// <UTC timestamp>-<monotonic counter>-<message id>.json: names sort by capture
// order even within one millisecond.
const recordName =
  /^\d{8}T\d{9}Z-\d{20}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const normalize = (email: string) => email.trim().toLowerCase();

export function localMailDirectory(env: NodeJS.ProcessEnv = process.env) {
  return resolve(env.LOCAL_MAIL_DIR || '.local-mail');
}

async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory())
    throw new Error('The local mail path is not a directory');
  await chmod(directory, 0o700);
}

export class LocalMailCapture extends MailDelivery {
  constructor(
    readonly directory: string,
    private readonly origin: string,
  ) {
    super();
  }

  async send(message: MailMessage, signal: AbortSignal) {
    signal.throwIfAborted();
    const now = new Date();
    const record: CapturedMail = {
      id: randomUUID(),
      purpose: message.purpose,
      to: normalize(message.to),
      ...renderMail(message, this.origin),
      createdAt: now.toISOString(),
      expiresAt: message.expiresAt.toISOString(),
      ...(message.purpose === 'ORGANIZATION_INVITATION' && {
        organizationName: message.organizationName,
        invitationType: message.invitationType,
      }),
    };
    await privateDirectory(this.directory);
    const sequence = process.hrtime.bigint().toString().padStart(20, '0');
    const name = `${record.createdAt.replace(/[-:.]/g, '')}-${sequence}-${record.id}.json`;
    const temporary = join(this.directory, `.${name}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(record, null, 2), {
        mode: 0o600,
        flag: 'wx',
        signal,
      });
      signal.throwIfAborted();
      await rename(temporary, join(this.directory, name));
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

async function recordNames(directory: string) {
  try {
    return (await readdir(directory))
      .filter((name) => recordName.test(name))
      .sort()
      .reverse();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function matches(record: CapturedMail, filter: CapturedMailFilter) {
  return (
    (filter.to === undefined || record.to === normalize(filter.to)) &&
    (filter.purpose === undefined || record.purpose === filter.purpose)
  );
}

// Newest first.
export async function listCapturedMail(
  directory: string,
  filter: CapturedMailFilter = {},
) {
  const records: CapturedMail[] = [];
  for (const name of await recordNames(directory)) {
    const record = JSON.parse(
      await readFile(join(directory, name), 'utf8'),
    ) as CapturedMail;
    if (!matches(record, filter)) continue;
    records.push(record);
    if (filter.limit !== undefined && records.length >= filter.limit) break;
  }
  return records;
}

export async function findCapturedMail(directory: string, id: string) {
  const name = (await recordNames(directory)).find((candidate) =>
    candidate.endsWith(`-${id.toLowerCase()}.json`),
  );
  if (!name) return undefined;
  return JSON.parse(
    await readFile(join(directory, name), 'utf8'),
  ) as CapturedMail;
}

// Removes only captured-message files (never other files or the directory).
// Challenges and invitations in the database are unaffected.
export async function clearCapturedMail(
  directory: string,
  filter: Pick<CapturedMailFilter, 'to'> = {},
) {
  let removed = 0;
  for (const name of await recordNames(directory)) {
    const path = join(directory, name);
    if (filter.to !== undefined) {
      const record = JSON.parse(await readFile(path, 'utf8')) as CapturedMail;
      if (!matches(record, filter)) continue;
    }
    await rm(path, { force: true });
    removed += 1;
  }
  return removed;
}

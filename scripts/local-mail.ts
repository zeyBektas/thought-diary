import { isEmail, isUUID } from 'class-validator';
import {
  clearCapturedMail,
  findCapturedMail,
  listCapturedMail,
  localMailDirectory,
  type CapturedMail,
} from '../src/core/mail/local-mail-capture';

// Operator-only viewer for the development/test mail outbox. Never imported by
// the application and never exposed over HTTP. Prints actionable links only on
// explicit `show`/`latest`; `list` prints metadata only.

export type LocalMailCommand =
  | {
      name: 'list';
      to?: string;
      purpose?: CapturedMail['purpose'];
      limit: number;
    }
  | { name: 'show'; id: string }
  | { name: 'latest'; to: string; purpose?: CapturedMail['purpose'] }
  | { name: 'clear'; to?: string };

export const USAGE = [
  'Usage: npm run mail:local -- <command>',
  '  list   [--to <email>] [--purpose verification|invitation] [--limit <n>]',
  '  show   <message-id>',
  '  latest --to <email> [--purpose verification|invitation]',
  '  clear  [--to <email>]',
].join('\n');

export class LocalMailUsageError extends Error {}

const purposes = {
  verification: 'EMAIL_VERIFICATION',
  invitation: 'ORGANIZATION_INVITATION',
} as const;

export function parseLocalMailArguments(
  argv: readonly string[],
): LocalMailCommand {
  const [name, ...rest] = argv;
  const options: Record<string, string> = {};
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith('--')) {
      positional.push(argument);
      continue;
    }
    const key = argument.slice(2);
    const value = rest[++index];
    if (
      !['to', 'purpose', 'limit'].includes(key) ||
      value === undefined ||
      key in options
    )
      throw new LocalMailUsageError(USAGE);
    options[key] = value;
  }
  if (options.to !== undefined && !isEmail(options.to.trim()))
    throw new LocalMailUsageError(USAGE);
  let purpose: CapturedMail['purpose'] | undefined;
  if (options.purpose !== undefined) {
    if (!Object.hasOwn(purposes, options.purpose))
      throw new LocalMailUsageError(USAGE);
    purpose = purposes[options.purpose as keyof typeof purposes];
  }
  const allowed = (keys: string[], count = 0) => {
    if (
      positional.length !== count ||
      Object.keys(options).some((key) => !keys.includes(key))
    )
      throw new LocalMailUsageError(USAGE);
  };
  switch (name) {
    case 'list': {
      allowed(['to', 'purpose', 'limit']);
      const limit = options.limit === undefined ? 20 : Number(options.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new LocalMailUsageError(USAGE);
      return { name, to: options.to, purpose, limit };
    }
    case 'show':
      allowed([], 1);
      if (!isUUID(positional[0])) throw new LocalMailUsageError(USAGE);
      return { name, id: positional[0] };
    case 'latest':
      allowed(['to', 'purpose']);
      if (options.to === undefined) throw new LocalMailUsageError(USAGE);
      return { name, to: options.to, purpose };
    case 'clear':
      allowed(['to']);
      return { name, to: options.to };
    default:
      throw new LocalMailUsageError(USAGE);
  }
}

export function assertLocalMailEnabled(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
    throw new LocalMailUsageError(
      'Local mail capture is only available when NODE_ENV is development or test.',
    );
  if (env.MAIL_DELIVERY !== 'local')
    throw new LocalMailUsageError(
      'Local mail capture is not enabled. Set MAIL_DELIVERY=local in .env and restart the API.',
    );
}

const tokenOf = (link: string) =>
  decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

function describe(message: CapturedMail, apiOrigin: string) {
  const token = tokenOf(message.link);
  const verification = message.purpose === 'EMAIL_VERIFICATION';
  const endpoint = verification
    ? '/auth/email-verification/confirm'
    : '/organizations/invitations/accept';
  return [
    `Message ${message.id}`,
    `Type:    ${verification ? 'Email verification' : `Organization invitation (${message.invitationType}, ${message.organizationName})`}`,
    `To:      ${message.to}`,
    `Subject: ${message.subject}`,
    `Created: ${message.createdAt}`,
    `Expires: ${message.expiresAt}`,
    `Link:    ${message.link}`,
    `Token:   ${token}`,
    '',
    `The web app has no page for this link yet. To complete it, sign in as ${message.to}`,
    `and send the token in a JSON body (never in a URL), using that account's access token:`,
    `  curl -X POST ${apiOrigin}${endpoint} \\`,
    `    -H "Authorization: Bearer <access-token>" -H "Content-Type: application/json" \\`,
    `    -d '{"token":"${token}"}'`,
  ].join('\n');
}

export async function runLocalMail(
  command: LocalMailCommand,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  assertLocalMailEnabled(env);
  const directory = localMailDirectory(env);
  const apiOrigin = `http://127.0.0.1:${env.PORT || '5000'}`;
  switch (command.name) {
    case 'list': {
      const messages = await listCapturedMail(directory, command);
      if (!messages.length) return 'No captured messages.';
      return messages
        .map(
          (m) =>
            `${m.id}  ${m.createdAt}  ${m.purpose === 'EMAIL_VERIFICATION' ? 'verification' : 'invitation  '}  ${m.to}  ${m.subject}`,
        )
        .join('\n');
    }
    case 'show': {
      const message = await findCapturedMail(directory, command.id);
      if (!message)
        throw new LocalMailUsageError('No captured message has that ID.');
      return describe(message, apiOrigin);
    }
    case 'latest': {
      const [message] = await listCapturedMail(directory, {
        ...command,
        limit: 1,
      });
      if (!message)
        throw new LocalMailUsageError('No captured message matches.');
      return describe(message, apiOrigin);
    }
    case 'clear': {
      const removed = await clearCapturedMail(directory, command);
      return `Removed ${removed} captured message(s). Verification challenges and invitations are unchanged.`;
    }
  }
}

async function main() {
  // Same `.env` the API uses; quiet so nothing about the environment is printed.
  (await import('dotenv')).config({ quiet: true });
  const command = parseLocalMailArguments(process.argv.slice(2));
  console.log(await runLocalMail(command, process.env));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof LocalMailUsageError
        ? error.message
        : 'Could not read the local mail outbox.',
    );
    process.exitCode = 1;
  });
}

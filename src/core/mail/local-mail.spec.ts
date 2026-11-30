import { ServiceUnavailableException } from '@nestjs/common';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertLocalMailEnabled,
  LocalMailUsageError,
  parseLocalMailArguments,
  runLocalMail,
} from '../../../scripts/local-mail';
import { validationSchema } from '../../config/env.validation';
import {
  clearCapturedMail,
  findCapturedMail,
  listCapturedMail,
  LocalMailCapture,
} from './local-mail-capture';
import { frontendOrigin, renderMail } from './mail-content';
import {
  createMailDelivery,
  deliver,
  LOCAL_MAIL_REFUSAL,
  UnconfiguredMailDelivery,
  type MailMessage,
} from './mail-delivery.module';

const token = 'A'.repeat(21) + '_' + 'b'.repeat(21);
const otherToken = 'C'.repeat(21) + '-' + 'd'.repeat(21);
const expiresAt = new Date('2030-01-01T00:00:00.000Z');
const verification = (to: string, value = token): MailMessage => ({
  purpose: 'EMAIL_VERIFICATION',
  to,
  token: value,
  expiresAt,
});
const invitation = (to: string, value = token): MailMessage => ({
  purpose: 'ORGANIZATION_INVITATION',
  to,
  token: value,
  organizationName: 'Synthetic Clinic',
  invitationType: 'COUNSELOR',
  expiresAt,
});

let directory: string;
beforeEach(() => {
  directory = join(mkdtempSync(join(tmpdir(), 'local-mail-spec-')), 'outbox');
});
afterEach(() =>
  rmSync(join(directory, '..'), { recursive: true, force: true }),
);

describe('shared mail content', () => {
  it('renders subjects, bodies and fragment links without the token in the subject', () => {
    const rendered = renderMail(
      verification('a@example.test'),
      'http://localhost:3000',
    );
    expect(rendered.link).toBe(
      `http://localhost:3000/verify-email#token=${token}`,
    );
    expect(rendered.subject).toBe('Verify your Thought Diary email address');
    expect(rendered.subject).not.toContain(token);
    expect(rendered.text).toContain(rendered.link);
    expect(rendered.text).toContain(expiresAt.toISOString());
    const invite = renderMail(
      invitation('a@example.test'),
      'https://app.example.test',
    );
    expect(invite.link).toBe(
      `https://app.example.test/invitations/accept#token=${token}`,
    );
    expect(invite.subject).toBe(
      'Invitation to join Synthetic Clinic on Thought Diary',
    );
    expect(invite.text).toContain('as a counselor');
  });

  it('derives links from the trusted web origin only', () => {
    expect(frontendOrigin({})).toBe('http://localhost:3000');
    expect(
      frontendOrigin({ CORS_ORIGIN: 'https://app.example.test/some/path' }),
    ).toBe('https://app.example.test');
    expect(() =>
      frontendOrigin({ CORS_ORIGIN: 'javascript:alert(1)' }),
    ).toThrow();
  });
});

describe('local mail capture', () => {
  const capture = () =>
    new LocalMailCapture(directory, 'http://localhost:3000');

  it('stores private message files with recipient, subject, type, time and link, and never logs', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation();
    const error = jest.spyOn(console, 'error').mockImplementation();
    const write = jest.spyOn(process.stdout, 'write');
    try {
      await capture().send(
        verification(' Mixed@Example.TEST '),
        new AbortController().signal,
      );
    } finally {
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      jest.restoreAllMocks();
    }
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    const [file] = readdirSync(directory);
    expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
    const [message] = await listCapturedMail(directory);
    expect(message).toMatchObject({
      purpose: 'EMAIL_VERIFICATION',
      to: 'mixed@example.test',
      subject: 'Verify your Thought Diary email address',
      link: `http://localhost:3000/verify-email#token=${token}`,
      expiresAt: expiresAt.toISOString(),
    });
    expect(Date.parse(message.createdAt)).not.toBeNaN();
    expect(await findCapturedMail(directory, message.id)).toEqual(message);
  });

  it('keeps recipients apart, filters by type, and lists newest first', async () => {
    const mail = capture();
    const signal = new AbortController().signal;
    await mail.send(verification('a@example.test', token), signal);
    await mail.send(verification('b@example.test', otherToken), signal);
    await mail.send(invitation('a@example.test', otherToken), signal);
    const forA = await listCapturedMail(directory, { to: 'A@example.test' });
    expect(forA.map((m) => m.purpose)).toEqual([
      'ORGANIZATION_INVITATION',
      'EMAIL_VERIFICATION',
    ]);
    expect(forA.every((m) => m.to === 'a@example.test')).toBe(true);
    const [forB] = await listCapturedMail(directory, { to: 'b@example.test' });
    expect(forB.link).toContain(otherToken);
    expect(forB.link).not.toContain(token);
    expect(
      await listCapturedMail(directory, {
        to: 'a@example.test',
        purpose: 'EMAIL_VERIFICATION',
      }),
    ).toHaveLength(1);
    expect(await listCapturedMail(directory, { limit: 2 })).toHaveLength(2);
  });

  it('clears only captured-message files, optionally for one recipient', async () => {
    const mail = capture();
    const signal = new AbortController().signal;
    await mail.send(verification('a@example.test'), signal);
    await mail.send(verification('b@example.test'), signal);
    writeFileSync(join(directory, 'notes.txt'), 'unrelated');
    expect(await clearCapturedMail(directory, { to: 'a@example.test' })).toBe(
      1,
    );
    expect((await listCapturedMail(directory)).map((m) => m.to)).toEqual([
      'b@example.test',
    ]);
    expect(await clearCapturedMail(directory)).toBe(1);
    expect(readdirSync(directory)).toEqual(['notes.txt']);
    expect(await listCapturedMail(join(directory, 'missing'))).toEqual([]);
  });

  it('honors cancellation without leaving files behind', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      capture().send(verification('a@example.test'), controller.signal),
    ).rejects.toThrow();
    expect(await listCapturedMail(directory)).toEqual([]);
  });
});

describe('mail delivery selection', () => {
  it('fails closed by default and when explicitly unconfigured', async () => {
    for (const env of [
      {},
      { MAIL_DELIVERY: 'none' },
      { NODE_ENV: 'production' },
    ]) {
      const mail = createMailDelivery(env);
      expect(mail).toBeInstanceOf(UnconfiguredMailDelivery);
      await expect(
        deliver(mail, verification('a@example.test')),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    }
  });

  it('selects local capture only in development or test', () => {
    for (const NODE_ENV of ['development', 'test'])
      expect(
        createMailDelivery({
          NODE_ENV,
          MAIL_DELIVERY: 'local',
          LOCAL_MAIL_DIR: directory,
        }),
      ).toBeInstanceOf(LocalMailCapture);
    for (const NODE_ENV of ['production', 'staging', undefined])
      expect(() =>
        createMailDelivery({ NODE_ENV, MAIL_DELIVERY: 'local' }),
      ).toThrow(LOCAL_MAIL_REFUSAL);
    expect(() =>
      createMailDelivery({ NODE_ENV: 'development', MAIL_DELIVERY: 'smtp' }),
    ).toThrow('Unsupported MAIL_DELIVERY value.');
  });

  it('rejects local capture in configuration unless NODE_ENV is explicitly development or test', () => {
    const base = {
      DATABASE_URL: 'x',
      JWT_ACCESS_SECRET: 'a',
      JWT_REFRESH_SECRET: 'b',
    };
    const check = (env: Record<string, string>) =>
      validationSchema.validate(
        { ...base, ...env },
        { allowUnknown: true, abortEarly: false },
      );
    expect(
      check({ NODE_ENV: 'production', MAIL_DELIVERY: 'local' }).error?.message,
    ).toMatch(/only allowed when NODE_ENV is explicitly development or test/);
    expect(check({ MAIL_DELIVERY: 'local' }).error).toBeDefined();
    expect(
      check({ NODE_ENV: 'development', MAIL_DELIVERY: 'smtp' }).error,
    ).toBeDefined();
    expect(check({ NODE_ENV: 'production' }).value).toMatchObject({
      MAIL_DELIVERY: 'none',
    });
    expect(check({}).value).toMatchObject({ MAIL_DELIVERY: 'none' });
    for (const NODE_ENV of ['development', 'test'])
      expect(check({ NODE_ENV, MAIL_DELIVERY: 'local' }).error).toBeUndefined();
  });
});

describe('local mail operator command', () => {
  const env = () => ({
    NODE_ENV: 'development',
    MAIL_DELIVERY: 'local',
    LOCAL_MAIL_DIR: directory,
  });

  it('parses explicit commands and rejects anything else', () => {
    expect(parseLocalMailArguments(['list'])).toEqual({
      name: 'list',
      limit: 20,
    });
    expect(
      parseLocalMailArguments([
        'latest',
        '--to',
        'a@example.test',
        '--purpose',
        'verification',
      ]),
    ).toEqual({
      name: 'latest',
      to: 'a@example.test',
      purpose: 'EMAIL_VERIFICATION',
    });
    for (const argv of [
      [],
      ['send'],
      ['show'],
      ['show', 'not-an-id'],
      ['latest'],
      ['list', '--to', 'not-an-email'],
      ['list', '--purpose', 'other'],
      ['list', '--limit', '0'],
      ['clear', '--purpose', 'verification'],
      ['list', '--to', 'a@example.test', '--to', 'b@example.test'],
    ])
      expect(() => parseLocalMailArguments(argv)).toThrow(LocalMailUsageError);
  });

  it('refuses to run outside development/test or when capture is disabled', () => {
    expect(() =>
      assertLocalMailEnabled({
        NODE_ENV: 'production',
        MAIL_DELIVERY: 'local',
      }),
    ).toThrow(LocalMailUsageError);
    expect(() => assertLocalMailEnabled({ MAIL_DELIVERY: 'local' })).toThrow(
      LocalMailUsageError,
    );
    expect(() => assertLocalMailEnabled({ NODE_ENV: 'development' })).toThrow(
      /not enabled/,
    );
  });

  it('lists metadata only, shows the link on request, and clears', async () => {
    await new LocalMailCapture(directory, 'http://localhost:3000').send(
      verification('a@example.test'),
      new AbortController().signal,
    );
    const listing = await runLocalMail({ name: 'list', limit: 20 }, env());
    expect(listing).toContain('a@example.test');
    expect(listing).toContain('verification');
    expect(listing).not.toContain(token);
    const id = listing.split(/\s+/)[0];
    const shown = await runLocalMail({ name: 'show', id }, env());
    expect(shown).toContain(
      `Link:    http://localhost:3000/verify-email#token=${token}`,
    );
    expect(shown).toContain('/auth/email-verification/confirm');
    expect(
      await runLocalMail({ name: 'latest', to: 'a@example.test' }, env()),
    ).toBe(shown);
    expect(await runLocalMail({ name: 'clear' }, env())).toMatch(/^Removed 1 /);
    expect(await runLocalMail({ name: 'list', limit: 20 }, env())).toBe(
      'No captured messages.',
    );
  });
});

describe('local mail wiring', () => {
  const root = join(__dirname, '../../..');
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory()
        ? sources(path)
        : path.endsWith('.ts')
          ? [path]
          : [];
    });

  it('is reachable only through the delivery factory and the operator command, never a route', () => {
    const appFiles = sources(join(root, 'src')).filter(
      (path) => !path.endsWith('.spec.ts'),
    );
    const importers = appFiles
      .filter((path) =>
        /local-mail-capture|scripts\/local-mail/.test(
          readFileSync(path, 'utf8'),
        ),
      )
      .map((path) => path.slice(root.length + 1));
    expect(importers).toEqual(['src/core/mail/mail-delivery.module.ts']);
    const controllers = appFiles.filter((path) =>
      readFileSync(path, 'utf8').includes('@Controller('),
    );
    for (const path of controllers)
      expect(readFileSync(path, 'utf8')).not.toMatch(
        /local-mail|listCapturedMail|LocalMailCapture/,
      );
  });
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Boots the real AppModule in a child process from an empty directory, so no
// `.env` can influence the result. The database connection is stubbed.
const root = join(__dirname, '../../..');
const token = 'T'.repeat(43);
const script = `
  const root = process.env.REPO_ROOT;
  require('reflect-metadata');
  let NestFactory, AppModule, mail;
  try {
    const { PrismaService } = require(root + '/src/core/prisma/prisma.service');
    PrismaService.prototype.$connect = async function () {};
    PrismaService.prototype.$disconnect = async function () {};
    ({ NestFactory } = require('@nestjs/core'));
    ({ AppModule } = require(root + '/src/app.module'));
    mail = require(root + '/src/core/mail/mail-delivery.module');
  } catch (error) {
    console.log('STARTUP_REFUSED ' + error.message);
    process.exit(3);
  }
  NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false })
    .then(async (app) => {
      const adapter = app.get(mail.MailDelivery);
      console.log('ADAPTER ' + adapter.constructor.name);
      try {
        await mail.deliver(adapter, { purpose: 'EMAIL_VERIFICATION', to: 'boot@example.test', token: '${token}', expiresAt: new Date() });
        console.log('DELIVERED');
      } catch (error) {
        console.log('DELIVERY ' + error.getStatus());
      }
      await app.close();
    })
    .catch((error) => {
      console.log('STARTUP_REFUSED ' + error.message);
      process.exit(3);
    });
`;

function boot(env: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mail-boot-'));
  try {
    const result = spawnSync(
      process.execPath,
      ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register', '-e', script],
      {
        cwd,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_PATH: join(root, 'node_modules'),
          TS_NODE_PROJECT: join(root, 'tsconfig.json'),
          TS_NODE_TRANSPILE_ONLY: 'true',
          REPO_ROOT: root,
          DATABASE_URL: 'postgresql://localhost:1/unused',
          JWT_ACCESS_SECRET: 'test-only-access-secret',
          JWT_REFRESH_SECRET: 'test-only-refresh-secret',
          ...env,
        },
      },
    );
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('mail delivery at application startup', () => {
  it.each([
    ['production', { NODE_ENV: 'production', MAIL_DELIVERY: 'local' }],
    ['an unset NODE_ENV', { MAIL_DELIVERY: 'local' }],
  ])(
    'refuses to start with local capture in %s',
    (_label, env) => {
      const { status, output } = boot(env);
      expect(status).toBe(3);
      expect(output).toMatch(
        /STARTUP_REFUSED .*MAIL_DELIVERY=local is only allowed when NODE_ENV is explicitly development or test/,
      );
    },
    60_000,
  );

  it('starts in production without a provider and fails closed on delivery', () => {
    const { status, output } = boot({ NODE_ENV: 'production' });
    expect(status).toBe(0);
    expect(output).toContain('ADAPTER UnconfiguredMailDelivery');
    expect(output).toContain('DELIVERY 503');
    expect(output).not.toContain(token);
  }, 60_000);

  it('captures locally in development without writing the token to output', () => {
    const outbox = mkdtempSync(join(tmpdir(), 'mail-boot-outbox-'));
    try {
      const { status, output } = boot({
        NODE_ENV: 'development',
        MAIL_DELIVERY: 'local',
        LOCAL_MAIL_DIR: outbox,
      });
      expect(status).toBe(0);
      expect(output).toContain('ADAPTER LocalMailCapture');
      expect(output).toContain('DELIVERED');
      expect(output).not.toContain(token);
      const [file] = readdirSync(outbox);
      expect(readFileSync(join(outbox, file), 'utf8')).toContain(token);
    } finally {
      rmSync(outbox, { recursive: true, force: true });
    }
  }, 60_000);
});

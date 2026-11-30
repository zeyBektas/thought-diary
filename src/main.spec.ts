import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HOST, validationSchema } from './config/env.validation';

const required = {
  DATABASE_URL: 'postgresql://localhost:1/unused',
  JWT_ACCESS_SECRET: 'test-only-access-secret',
  JWT_REFRESH_SECRET: 'test-only-refresh-secret',
};

describe('HOST configuration', () => {
  const validate = (env: Record<string, string>) =>
    validationSchema.validate({ ...required, ...env }) as {
      error?: Error;
      value: { HOST: string };
    };

  it('defaults to IPv4 loopback in development', () => {
    expect(DEFAULT_HOST).toBe('127.0.0.1');
    const { error, value } = validate({ NODE_ENV: 'development' });
    expect(error).toBeUndefined();
    expect(value.HOST).toBe('127.0.0.1');
  });

  it.each([
    '0.0.0.0',
    '::',
    '::1',
    '192.168.1.20',
    'localhost',
    'api.internal',
  ])('respects an explicitly configured host (%s)', (host) => {
    const { error, value } = validate({ NODE_ENV: 'production', HOST: host });
    expect(error).toBeUndefined();
    expect(value.HOST).toBe(host);
  });

  it.each([
    '',
    ' ',
    ' 127.0.0.1',
    '127.0.0.1:5001',
    '[::1]',
    'http://127.0.0.1',
    '0.0.0.0/0',
    '256.1.1.1',
    'not a host',
    'localhost,0.0.0.0',
  ])('rejects an invalid host instead of falling back (%j)', (host) => {
    const { error } = validate({ NODE_ENV: 'development', HOST: host });
    expect(error?.message).toMatch(/"HOST"/);
  });
});

// Boots the real bootstrap() in a child process from an empty directory, so no
// `.env` can influence the result. Only the database connection is stubbed.
const root = join(__dirname, '..');
const script = `
  require('reflect-metadata');
  let bootstrap;
  try {
    const { PrismaService } = require(process.env.REPO_ROOT + '/src/core/prisma/prisma.service');
    PrismaService.prototype.$connect = async function () {};
    PrismaService.prototype.$disconnect = async function () {};
    ({ bootstrap } = require(process.env.REPO_ROOT + '/src/main'));
  } catch (error) {
    console.log('STARTUP_REFUSED ' + error.message);
    process.exit(3);
  }
  bootstrap()
    .then(async (app) => {
      const { address, family } = app.getHttpServer().address();
      console.log('LISTENING ' + JSON.stringify({ address, family }));
      await app.close();
    })
    .catch((error) => {
      console.log('STARTUP_FAILED ' + error.message);
      process.exit(4);
    });
`;

function boot(env: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'host-boot-'));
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
          PORT: '0',
          ...required,
          ...env,
        },
      },
    );
    const output = `${result.stdout}${result.stderr}`;
    const listening = /LISTENING (.*)/.exec(output)?.[1];
    return {
      status: result.status,
      output,
      address: listening
        ? (JSON.parse(listening) as { address: string; family: string })
        : undefined,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('HTTP server binding', () => {
  it('binds the development server to 127.0.0.1 when HOST is unset', () => {
    const { status, address } = boot({ NODE_ENV: 'development' });
    expect(status).toBe(0);
    expect(address).toEqual({ address: '127.0.0.1', family: 'IPv4' });
  }, 60_000);

  it('binds to the explicitly configured host', () => {
    const { status, address } = boot({ NODE_ENV: 'production', HOST: '::1' });
    expect(status).toBe(0);
    expect(address).toEqual({ address: '::1', family: 'IPv6' });
  }, 60_000);

  it('refuses to start with an invalid host', () => {
    const { status, output, address } = boot({
      NODE_ENV: 'development',
      HOST: '127.0.0.1:5001',
    });
    // Nest aborts startup on the config validation error (exit code 1).
    expect(status).toBe(1);
    expect(output).toContain(
      'Config validation error: "HOST" must be a valid hostname',
    );
    expect(address).toBeUndefined();
  }, 60_000);
});

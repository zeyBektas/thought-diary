import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  BootstrapRefusal,
  parseBootstrapArguments,
  refusalMessages,
} from '../../../prisma/bootstrap-platform-admin';

const root = join(__dirname, '../../..');
const id = '3f2c1a9e-8b7d-4c6e-9f10-2a3b4c5d6e7f';

function refusalCode(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof BootstrapRefusal) return error.code;
    throw error;
  }
  return undefined;
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('platform admin bootstrap arguments', () => {
  it('accepts exactly one explicit identifier and a reason', () => {
    expect(
      parseBootstrapArguments([
        '--user-id',
        id.toUpperCase(),
        '--reason',
        ' First admin ',
      ]),
    ).toEqual({ userId: id, reason: 'First admin' });
    expect(
      parseBootstrapArguments(['--email=Admin@Example.COM', '--reason=a=b']),
    ).toEqual({ email: 'admin@example.com', reason: 'a=b' });
  });

  it.each([
    [[]],
    [['--reason', 'No target']],
    [['--user-id', id]],
    [['--user-id', id, '--email', 'admin@example.com', '--reason', 'Both']],
    [['--user-id', id, '--user-id', id, '--reason', 'Duplicate']],
    [['--user-id', id, '--reason']],
    [['--user-id', id, '--reason', 'x', '--force']],
    [['--role', 'ADMIN', '--user-id', id, '--reason', 'x']],
    [['--user-id', 'not-a-uuid', '--reason', 'x']],
    [['--email', 'not-an-email', '--reason', 'x']],
    [['--user-id', id, '--reason', '   ']],
    [['--user-id', id, '--reason', 'two\nlines']],
    [['--user-id', id, '--reason', 'a<b']],
    [['--user-id', id, '--reason', 'a'.repeat(501)]],
    [['positional', '--user-id', id, '--reason', 'x']],
  ])('refuses invalid arguments %j', (argv) => {
    expect(refusalCode(() => parseBootstrapArguments(argv))).toBe(
      'INVALID_ARGUMENTS',
    );
  });

  it('never echoes supplied identifiers or reasons in refusal messages', () => {
    const secretish = 'operator-supplied@example.com';
    try {
      parseBootstrapArguments(['--email', secretish]);
    } catch (error) {
      expect((error as Error).message).not.toContain(secretish);
    }
    for (const message of Object.values(refusalMessages))
      expect(message).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}/i);
  });
});

describe('platform admin bootstrap wiring', () => {
  const sources = files(join(root, 'src')).filter(
    (path) => path.endsWith('.ts') && !path.endsWith('.spec.ts'),
  );

  it('is not imported by application code, so no route or startup path can run it', () => {
    const importers = sources.filter((path) =>
      readFileSync(path, 'utf8').includes('bootstrap-platform-admin'),
    );
    expect(importers.map((path) => relative(root, path))).toEqual([]);
  });

  it('is only reachable through its explicit operator script', () => {
    const { scripts } = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    const callers = Object.entries(scripts)
      .filter(([, command]) => command.includes('bootstrap-platform-admin'))
      .map(([name]) => name);
    expect(callers).toEqual(['bootstrap:platform-admin']);
    const seed = files(join(root, 'prisma'))
      .filter((path) => /seed/.test(path) && path.endsWith('.ts'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    expect(seed).not.toMatch(/bootstrap|userRole|user_roles|roleAssignments/);
  });

  it('runs only when executed directly', () => {
    const source = readFileSync(
      join(root, 'prisma/bootstrap-platform-admin.ts'),
      'utf8',
    );
    expect(source).toContain('if (require.main === module)');
    expect(source).not.toMatch(/process\.env\.[A-Z_]*(USER|EMAIL|ADMIN)/);
  });
});

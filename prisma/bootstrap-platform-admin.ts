import type { INestApplicationContext } from '@nestjs/common';
import { Prisma, RoleCode } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { IsEmail, IsOptional, IsUUID, validateSync } from 'class-validator';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { PrismaService } from '../src/core/prisma/prisma.service';
import { OrganizationDecisionDto } from '../src/modules/organizations/dto/organization.dto';

// Operator-only command that establishes the FIRST Platform Admin after all
// migrations are applied. It is never imported by the application, exposed over
// HTTP, or run by startup or seeding. Reasons follow the governance reason rules.
// Nest's ConfigModule loads `.env` when the command runs; importing this module
// has no side effects.
class BootstrapArguments extends OrganizationDecisionDto {
  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsEmail()
  email?: string;
}

export type BootstrapInput =
  | { userId: string; email?: undefined; reason: string }
  | { email: string; userId?: undefined; reason: string };

export type BootstrapRefusalCode =
  | 'INVALID_ARGUMENTS'
  | 'SCHEMA_NOT_READY'
  | 'ROLE_NOT_DEFINED'
  | 'USER_NOT_FOUND'
  | 'ACCOUNT_UNUSABLE'
  | 'EMAIL_UNVERIFIED'
  | 'PREVIOUSLY_REVOKED'
  | 'PLATFORM_ADMIN_EXISTS';

export const refusalMessages: Record<BootstrapRefusalCode, string> = {
  INVALID_ARGUMENTS:
    'Usage: npm run bootstrap:platform-admin -- (--user-id <uuid> | --email <address>) --reason "<single-line reason>"',
  SCHEMA_NOT_READY:
    'The database schema is not ready. Apply every migration before bootstrapping.',
  ROLE_NOT_DEFINED:
    'The PLATFORM_ADMIN role is not defined. Run the standard role seed first.',
  USER_NOT_FOUND: 'No account matches the supplied identifier.',
  ACCOUNT_UNUSABLE:
    'The account is not active (it is suspended, inactive, or deleted).',
  EMAIL_UNVERIFIED: 'The account email address has not been verified.',
  PREVIOUSLY_REVOKED:
    'The account has a revoked Platform Admin assignment; restoring it requires review.',
  PLATFORM_ADMIN_EXISTS:
    'An effective Platform Admin already exists. This command only establishes the first one.',
};

export class BootstrapRefusal extends Error {
  constructor(readonly code: BootstrapRefusalCode) {
    super(refusalMessages[code]);
    this.name = 'BootstrapRefusal';
  }
}

export type BootstrapResult =
  | {
      status: 'bootstrapped';
      userId: string;
      userRoleId: string;
      auditLogId: string;
    }
  | { status: 'already-platform-admin'; userId: string };

export const BOOTSTRAP_AUDIT_ACTION = 'PLATFORM_ADMIN_BOOTSTRAPPED';

const flags = new Map([
  ['--user-id', 'userId'],
  ['--email', 'email'],
  ['--reason', 'reason'],
] as const);

export function parseBootstrapArguments(
  argv: readonly string[],
): BootstrapInput {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inline] = argv[index].split(/=(.*)/s, 2);
    const key = flags.get(flag as never);
    const value = inline ?? argv[++index];
    if (!key || value === undefined || key in values)
      throw new BootstrapRefusal('INVALID_ARGUMENTS');
    values[key] = value;
  }
  if ('userId' in values === 'email' in values)
    throw new BootstrapRefusal('INVALID_ARGUMENTS');
  const parsed = plainToInstance(BootstrapArguments, values);
  if (validateSync(parsed, { forbidUnknownValues: true }).length)
    throw new BootstrapRefusal('INVALID_ARGUMENTS');
  return parsed.userId !== undefined
    ? { userId: parsed.userId.toLowerCase(), reason: parsed.reason }
    : { email: parsed.email!.trim().toLowerCase(), reason: parsed.reason };
}

export function repositoryMigrations(
  directory = join(__dirname, 'migrations'),
) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{14}_\w+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

type Transactional = Pick<PrismaService, '$transaction'>;

async function assertSchemaReady(
  tx: Prisma.TransactionClient,
  migrations: readonly string[],
) {
  const [objects] = await tx.$queryRaw<
    { ready: boolean; platformAdminEnum: boolean }[]
  >`
    SELECT to_regclass('public._prisma_migrations') IS NOT NULL
        AND to_regclass('public.users') IS NOT NULL
        AND to_regclass('public.roles') IS NOT NULL
        AND to_regclass('public.user_roles') IS NOT NULL
        AND to_regclass('public.audit_logs') IS NOT NULL
        AND to_regclass('public.user_roles_active_user_role_key') IS NOT NULL AS ready,
      EXISTS (
        SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'RoleCode' AND e.enumlabel = 'PLATFORM_ADMIN'
      ) AS "platformAdminEnum"`;
  if (!objects?.ready || !objects.platformAdminEnum || !migrations.length)
    throw new BootstrapRefusal('SCHEMA_NOT_READY');
  const applied = await tx.$queryRaw<{ name: string }[]>`
    SELECT migration_name AS name FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  const done = new Set(applied.map(({ name }) => name));
  if (migrations.some((name) => !done.has(name)))
    throw new BootstrapRefusal('SCHEMA_NOT_READY');
}

/**
 * Assigns PLATFORM_ADMIN to one explicitly identified, eligible account when no
 * effective Platform Admin exists. Idempotent for the same account. Locks the
 * PLATFORM_ADMIN role row (serializing bootstraps), then the account row (the
 * lock account suspension and deletion also take), in that order.
 */
export async function bootstrapPlatformAdmin(
  prisma: Transactional,
  input: BootstrapInput,
  migrations: readonly string[] = repositoryMigrations(),
): Promise<BootstrapResult> {
  return prisma.$transaction(
    async (tx) => {
      await assertSchemaReady(tx, migrations);

      const [role] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM roles
        WHERE code = ${RoleCode.PLATFORM_ADMIN}::"RoleCode" AND "deletedAt" IS NULL
        FOR NO KEY UPDATE`;
      if (!role) throw new BootstrapRefusal('ROLE_NOT_DEFINED');

      const identifier =
        input.userId !== undefined
          ? Prisma.sql`id = ${input.userId}`
          : Prisma.sql`email = ${input.email}`;
      const [account] = await tx.$queryRaw<
        {
          id: string;
          status: string;
          deletedAt: Date | null;
          emailVerifiedAt: Date | null;
        }[]
      >`
        SELECT id, status, "deletedAt", "emailVerifiedAt" FROM users
        WHERE ${identifier} FOR NO KEY UPDATE`;
      if (!account) throw new BootstrapRefusal('USER_NOT_FOUND');
      if (account.deletedAt || account.status !== 'ACTIVE')
        throw new BootstrapRefusal('ACCOUNT_UNUSABLE');
      if (!account.emailVerifiedAt)
        throw new BootstrapRefusal('EMAIL_UNVERIFIED');

      const assignments = await tx.userRole.findMany({
        where: { userId: account.id, roleId: role.id },
        select: { revokedAt: true },
      });
      if (assignments.some(({ revokedAt }) => revokedAt === null))
        return { status: 'already-platform-admin', userId: account.id };
      if (assignments.length) throw new BootstrapRefusal('PREVIOUSLY_REVOKED');

      const effective = await tx.userRole.count({
        where: {
          roleId: role.id,
          revokedAt: null,
          userId: { not: account.id },
          user: { status: 'ACTIVE', deletedAt: null },
        },
      });
      if (effective > 0) throw new BootstrapRefusal('PLATFORM_ADMIN_EXISTS');

      // assignedById stays NULL: no application user granted this assignment.
      const assignment = await tx.userRole.create({
        data: { userId: account.id, roleId: role.id },
        select: { id: true },
      });
      // audit_logs.actorUserId is a required user reference and no Platform Admin
      // exists yet. Rather than inventing an account, the event names the
      // bootstrapped account as both actor and target and states explicitly
      // that an operator command, not that user, performed the action.
      const audit = await tx.auditLog.create({
        data: {
          actorUserId: account.id,
          action: BOOTSTRAP_AUDIT_ACTION,
          targetType: 'USER',
          targetId: account.id,
          result: 'SUCCESS',
          metadata: {
            authority: 'OPERATOR_BOOTSTRAP',
            performedBy: 'OPERATOR_COMMAND',
            actorIsTarget: true,
            role: RoleCode.PLATFORM_ADMIN,
            userRoleId: assignment.id,
            identifiedBy: input.userId !== undefined ? 'USER_ID' : 'EMAIL',
            reason: input.reason,
          },
        },
        select: { id: true },
      });
      return {
        status: 'bootstrapped',
        userId: account.id,
        userRoleId: assignment.id,
        auditLogId: audit.id,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

async function main() {
  const input = parseBootstrapArguments(process.argv.slice(2));
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = createRequire(__filename)(
    '../src/app.module',
  ) as typeof import('../src/app.module');
  const { PrismaService: PrismaServiceToken } = createRequire(__filename)(
    '../src/core/prisma/prisma.service',
  ) as typeof import('../src/core/prisma/prisma.service');

  let app: INestApplicationContext | undefined;
  try {
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: false,
      abortOnError: false,
    });
    const result = await bootstrapPlatformAdmin(
      app.get<PrismaService>(PrismaServiceToken),
      input,
    );
    console.log(
      result.status === 'bootstrapped'
        ? `Platform Admin bootstrapped for user ${result.userId}. Audit event ${result.auditLogId} recorded.`
        : `User ${result.userId} is already a Platform Admin; no changes made.`,
    );
  } finally {
    if (app) await app.close();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Never print connection details, stack traces, or account data.
    console.error(
      error instanceof BootstrapRefusal
        ? error.message
        : 'Platform Admin bootstrap did not complete. Check database availability and configuration, then rerun; the command is safe to repeat.',
    );
    process.exitCode = 1;
  });
}

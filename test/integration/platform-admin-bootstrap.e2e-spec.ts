import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { RoleCode, UserStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Server } from 'node:http';
import request from 'supertest';
import { listenOnIntegrationHost } from './http-server';
import {
  BOOTSTRAP_AUDIT_ACTION,
  BootstrapRefusal,
  bootstrapPlatformAdmin,
  repositoryMigrations,
  type BootstrapInput,
} from '../../prisma/bootstrap-platform-admin';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/core/prisma/prisma.service';

type Account = { id: string; email: string; token: string };

describe('operator Platform Admin bootstrap', () => {
  let app: INestApplication;
  let db: PrismaService;
  const roles = new Map<RoleCode, string>();
  const http = () => request(app.getHttpServer() as Server);
  const auth = (account: Account) =>
    ['Authorization', `Bearer ${account.token}`] as const;
  const reason = 'Synthetic first administrator';

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await listenOnIntegrationHost(app);
    db = app.get(PrismaService);
    for (const code of Object.values(RoleCode)) {
      const role = await db.role.upsert({
        where: { code },
        update: {},
        create: { code },
      });
      roles.set(code, role.id);
    }
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  // Other suites leave their own Platform Admins behind in the shared disposable
  // database. Each test here starts from "no effective Platform Admin".
  beforeEach(async () => {
    await db.userRole.updateMany({
      where: { roleId: roles.get(RoleCode.PLATFORM_ADMIN), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });

  async function account(
    options: {
      role?: RoleCode;
      status?: UserStatus;
      verified?: boolean;
      deleted?: boolean;
    } = {},
  ): Promise<Account> {
    const roleId = roles.get(options.role ?? RoleCode.CLIENT)!;
    const email = `${randomUUID()}@example.test`;
    const { id } = await db.user.create({
      data: {
        email,
        firstName: 'Synthetic',
        lastName: 'Operator',
        passwordHash: 'fixture',
        status: options.status ?? UserStatus.ACTIVE,
        emailVerifiedAt: options.verified === false ? null : new Date(),
        deletedAt: options.deleted ? new Date() : null,
        roleId,
        roleAssignments: { create: { roleId } },
      },
    });
    return { id, email, token: app.get(JwtService).sign({ sub: id }) };
  }

  const run = (input: BootstrapInput, migrations?: readonly string[]) =>
    bootstrapPlatformAdmin(db, input, migrations);
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof BootstrapRefusal) return error.code;
      throw error;
    }
    throw new Error('Expected a refusal');
  };
  const platformAssignments = (userId: string) =>
    db.userRole.findMany({
      where: { userId, roleId: roles.get(RoleCode.PLATFORM_ADMIN) },
    });
  const bootstrapAudits = (userId: string) =>
    db.auditLog.findMany({
      where: { action: BOOTSTRAP_AUDIT_ACTION, targetId: userId },
    });
  const sideEffects = async (userId: string) => ({
    profiles: await db.counselorProfile.count({ where: { userId } }),
    memberships: await db.organizationMembership.count({ where: { userId } }),
    relationships: await db.careRelationship.count({
      where: { OR: [{ clientId: userId }, { counselorId: userId }] },
    }),
    shares: await db.journalShare.count({
      where: {
        relationship: { OR: [{ clientId: userId }, { counselorId: userId }] },
      },
    }),
    otherRoles: (
      await db.userRole.findMany({
        where: {
          userId,
          roleId: { not: roles.get(RoleCode.PLATFORM_ADMIN) },
        },
        orderBy: { id: 'asc' },
      })
    ).map(({ roleId, revokedAt, assignedById }) => ({
      roleId,
      revokedAt,
      assignedById,
    })),
  });

  it('assigns PLATFORM_ADMIN to an eligible verified account with an explicit operator audit event', async () => {
    const target = await account();
    const before = await sideEffects(target.id);
    await http()
      .get('/admin/organizations')
      .set(...auth(target))
      .expect(403);

    const result = await run({ userId: target.id, reason });

    expect(result).toMatchObject({ status: 'bootstrapped', userId: target.id });
    const [assignment, ...extra] = await platformAssignments(target.id);
    expect(extra).toEqual([]);
    expect(assignment).toMatchObject({
      assignedById: null,
      revokedAt: null,
      assignedAt: expect.any(Date) as Date,
    });
    const [audit, ...extraAudits] = await bootstrapAudits(target.id);
    expect(extraAudits).toEqual([]);
    expect(audit).toMatchObject({
      actorUserId: target.id,
      targetType: 'USER',
      targetId: target.id,
      organizationId: null,
      result: 'SUCCESS',
      metadata: {
        authority: 'OPERATOR_BOOTSTRAP',
        performedBy: 'OPERATOR_COMMAND',
        actorIsTarget: true,
        role: 'PLATFORM_ADMIN',
        userRoleId: assignment.id,
        identifiedBy: 'USER_ID',
        reason,
      },
    });
    // No membership, counselor profile or approval, relationship, or share,
    // and existing role assignments are untouched.
    expect(await sideEffects(target.id)).toEqual(before);

    // The assignment is effective through the ordinary guards; it grants no
    // counselor or diary access.
    const me = await http()
      .get('/auth/me')
      .set(...auth(target))
      .expect(200);
    expect(me.body).toMatchObject({ counselorEligible: false });
    expect((me.body as { roles: string[] }).roles.sort()).toEqual([
      'CLIENT',
      'PLATFORM_ADMIN',
    ]);
    await http()
      .get('/admin/organizations')
      .set(...auth(target))
      .expect(200);
    await http()
      .get('/counselor/diaries')
      .set(...auth(target))
      .expect(403);
  });

  it('identifies an account by its exact normalized email', async () => {
    const target = await account();
    expect(await run({ email: target.email, reason })).toMatchObject({
      status: 'bootstrapped',
      userId: target.id,
    });
    expect((await bootstrapAudits(target.id))[0].metadata).toMatchObject({
      identifiedBy: 'EMAIL',
    });
  });

  it.each([
    ['an unknown id', () => ({ userId: randomUUID(), reason })],
    ['an unknown email', () => ({ email: 'nobody@example.test', reason })],
  ])('refuses %s', async (_label, input) => {
    expect(await refusal(run(input()))).toBe('USER_NOT_FOUND');
  });

  it.each([
    ['suspended', { status: UserStatus.SUSPENDED }, 'ACCOUNT_UNUSABLE'],
    ['inactive', { status: UserStatus.INACTIVE }, 'ACCOUNT_UNUSABLE'],
    ['soft-deleted', { deleted: true }, 'ACCOUNT_UNUSABLE'],
    ['unverified', { verified: false }, 'EMAIL_UNVERIFIED'],
  ] as const)(
    'refuses a %s account without any change',
    async (_label, options, code) => {
      const target = await account(options);
      const before = await sideEffects(target.id);
      expect(await refusal(run({ userId: target.id, reason }))).toBe(code);
      expect(await platformAssignments(target.id)).toEqual([]);
      expect(await bootstrapAudits(target.id)).toEqual([]);
      expect(await sideEffects(target.id)).toEqual(before);
    },
  );

  it('never treats legacy ADMIN as Platform Admin and leaves its assignment unchanged', async () => {
    const legacy = await account({ role: RoleCode.ADMIN });
    const legacyRoles = await sideEffects(legacy.id);
    await http()
      .get('/admin/organizations')
      .set(...auth(legacy))
      .expect(403);

    const other = await account();
    await run({ userId: other.id, reason });
    expect(await platformAssignments(legacy.id)).toEqual([]);
    expect(await sideEffects(legacy.id)).toEqual(legacyRoles);
    await http()
      .get('/admin/organizations')
      .set(...auth(legacy))
      .expect(403);

    // Even when explicitly targeted, the ADMIN assignment is neither promoted
    // nor modified; a separate PLATFORM_ADMIN assignment is added.
    await db.userRole.updateMany({
      where: { userId: other.id, roleId: roles.get(RoleCode.PLATFORM_ADMIN) },
      data: { revokedAt: new Date() },
    });
    await run({ userId: legacy.id, reason });
    expect(await sideEffects(legacy.id)).toEqual(legacyRoles);
    expect(await platformAssignments(legacy.id)).toHaveLength(1);
  });

  it('is idempotent for the same account and records no further audit events', async () => {
    const target = await account();
    await run({ userId: target.id, reason });
    for (const input of [
      { userId: target.id, reason: 'Repeated' },
      { email: target.email, reason: 'Repeated by email' },
    ])
      expect(await run(input)).toEqual({
        status: 'already-platform-admin',
        userId: target.id,
      });
    expect(await platformAssignments(target.id)).toHaveLength(1);
    expect(await bootstrapAudits(target.id)).toHaveLength(1);
  });

  it('establishes only the first effective Platform Admin, allowing recovery when none remains', async () => {
    const first = await account();
    const second = await account();
    await run({ userId: first.id, reason });
    expect(await refusal(run({ userId: second.id, reason }))).toBe(
      'PLATFORM_ADMIN_EXISTS',
    );
    expect(await platformAssignments(second.id)).toEqual([]);

    // An unusable account is not an effective Platform Admin.
    await db.user.update({
      where: { id: first.id },
      data: { status: UserStatus.SUSPENDED },
    });
    expect(await run({ userId: second.id, reason })).toMatchObject({
      status: 'bootstrapped',
    });
  });

  it('does not silently restore a revoked Platform Admin assignment', async () => {
    const target = await account();
    await run({ userId: target.id, reason });
    await db.userRole.updateMany({
      where: { userId: target.id, roleId: roles.get(RoleCode.PLATFORM_ADMIN) },
      data: { revokedAt: new Date() },
    });
    expect(await refusal(run({ userId: target.id, reason }))).toBe(
      'PREVIOUSLY_REVOKED',
    );
    expect(
      (await platformAssignments(target.id)).filter((row) => !row.revokedAt),
    ).toEqual([]);
    expect(await bootstrapAudits(target.id)).toHaveLength(1);
  });

  it('serializes concurrent invocations without duplicate assignments or audit events', async () => {
    const target = await account();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => run({ userId: target.id, reason })),
    );
    expect(results.filter((r) => r.status === 'bootstrapped')).toHaveLength(1);
    expect(
      results.filter((r) => r.status === 'already-platform-admin'),
    ).toHaveLength(5);
    expect(await platformAssignments(target.id)).toHaveLength(1);
    expect(await bootstrapAudits(target.id)).toHaveLength(1);

    await db.userRole.updateMany({
      where: { roleId: roles.get(RoleCode.PLATFORM_ADMIN), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const [a, b] = [await account(), await account()];
    const outcomes = await Promise.allSettled([
      run({ userId: a.id, reason }),
      run({ userId: b.id, reason }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter(
      (o): o is PromiseRejectedResult => o.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as BootstrapRefusal).code).toBe(
      'PLATFORM_ADMIN_EXISTS',
    );
    expect(
      (await platformAssignments(a.id)).length +
        (await platformAssignments(b.id)).length,
    ).toBe(1);
  });

  it('rolls back the assignment when the audit event cannot be written', async () => {
    const target = await account();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE FUNCTION integration_fail_bootstrap_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.action = 'PLATFORM_ADMIN_BOOTSTRAPPED' THEN
            RAISE EXCEPTION 'Synthetic bootstrap audit failure';
          END IF;
          RETURN NEW;
        END $$`;
      await tx.$executeRaw`CREATE TRIGGER integration_fail_bootstrap_audit BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION integration_fail_bootstrap_audit()`;
    });
    try {
      await expect(run({ userId: target.id, reason })).rejects.toThrow(
        /Synthetic bootstrap audit failure/,
      );
    } finally {
      await db.$executeRaw`DROP FUNCTION integration_fail_bootstrap_audit() CASCADE`;
    }
    expect(await platformAssignments(target.id)).toEqual([]);
    expect(await bootstrapAudits(target.id)).toEqual([]);
    expect(await run({ userId: target.id, reason })).toMatchObject({
      status: 'bootstrapped',
    });
  });

  it('fails closed when migrations are pending or the role definition is missing', async () => {
    const target = await account();
    expect(
      await refusal(
        run({ userId: target.id, reason }, [
          ...repositoryMigrations(),
          '29991231000000_not_applied',
        ]),
      ),
    ).toBe('SCHEMA_NOT_READY');
    expect(await refusal(run({ userId: target.id, reason }, []))).toBe(
      'SCHEMA_NOT_READY',
    );

    const roleId = roles.get(RoleCode.PLATFORM_ADMIN)!;
    await db.role.update({
      where: { id: roleId },
      data: { deletedAt: new Date() },
    });
    try {
      expect(await refusal(run({ userId: target.id, reason }))).toBe(
        'ROLE_NOT_DEFINED',
      );
    } finally {
      await db.role.update({
        where: { id: roleId },
        data: { deletedAt: null },
      });
    }
    expect(await platformAssignments(target.id)).toEqual([]);
  });

  it('exposes no HTTP route and does nothing during application startup', async () => {
    const instance = app.getHttpAdapter().getInstance() as {
      router?: { stack: { route?: { path: string } }[] };
      _router?: { stack: { route?: { path: string } }[] };
    };
    const paths = (instance.router ?? instance._router)!.stack
      .map((layer) => layer.route?.path)
      .filter((path): path is string => typeof path === 'string');
    expect(paths).toContain('/admin/organizations/:organizationId/memberships');
    expect(paths.filter((path) => /bootstrap/i.test(path))).toEqual([]);
    const target = await account();
    for (const path of [
      '/admin/platform-admin/bootstrap',
      '/admin/bootstrap',
      '/platform-admin/bootstrap',
    ])
      await http()
        .post(path)
        .set(...auth(target))
        .send({ userId: target.id, reason })
        .expect(404);

    const assignments = () =>
      db.userRole.count({
        where: { roleId: roles.get(RoleCode.PLATFORM_ADMIN) },
      });
    const before = await assignments();
    const context = await NestFactory.createApplicationContext(AppModule, {
      logger: false,
    });
    await context.close();
    expect(await assignments()).toBe(before);
    expect(await platformAssignments(target.id)).toEqual([]);
  });
});

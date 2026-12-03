import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma, RoleCode } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { listenOnIntegrationHost } from './http-server';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/core/prisma/prisma.service';
import { AuthService } from '../../src/modules/auth/auth.service';

type Identity = { id: string; token: string };
type Sharing = {
  shareVersion: string;
  recipients: { relationshipId: string }[];
};

describe('isolated organization lifecycle and scoped authorization', () => {
  let app: INestApplication;
  let db: PrismaService;
  let admin: Identity;
  const roles = new Map<RoleCode, string>();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await listenOnIntegrationHost(app);
    db = app.get(PrismaService);
    for (const code of [
      RoleCode.ADMIN,
      RoleCode.PLATFORM_ADMIN,
      RoleCode.CLIENT,
      RoleCode.COUNSELOR,
    ]) {
      const role = await db.role.upsert({
        where: { code },
        update: {},
        create: { code },
      });
      roles.set(code, role.id);
    }
    admin = await user(RoleCode.PLATFORM_ADMIN);
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const http = () => request(app.getHttpServer() as Server);
  const auth = (identity: Identity) =>
    ['Authorization', `Bearer ${identity.token}`] as const;
  const org = (id: string) => `/organizations/${id}`;
  const adminOrg = (id: string) => `/admin/organizations/${id}`;
  const decision = { reason: 'Isolated lifecycle fixture' };

  async function user(code: RoleCode, verified = true): Promise<Identity> {
    const roleId = roles.get(code)!;
    const { id } = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        firstName: 'Synthetic',
        lastName: 'Fixture',
        passwordHash: 'fixture',
        emailVerifiedAt: verified ? new Date() : null,
        roleId,
        roleAssignments: { create: { roleId } },
      },
    });
    // A privileged legacy claim must never override current assignments.
    return {
      id,
      token: app
        .get(JwtService)
        .sign({ sub: id, role: RoleCode.PLATFORM_ADMIN }),
    };
  }

  async function organization() {
    const response = await http()
      .post('/admin/organizations')
      .set(...auth(admin))
      .send({ name: `Synthetic ${randomUUID()}` })
      .expect(201);
    return (response.body as { id: string }).id;
  }

  function admit(
    organizationId: string,
    member: Identity,
    body: Record<string, unknown> = { userId: member.id, ...decision },
  ) {
    return http()
      .post(`${adminOrg(organizationId)}/memberships`)
      .set(...auth(admin))
      .send(body);
  }

  async function membership(organizationId: string, member: Identity) {
    const response = await admit(organizationId, member).expect(201);
    return (response.body as { id: string }).id;
  }

  function permission(
    organizationId: string,
    membershipId: string,
    actor: Identity,
    value: 'ORG_ADMIN' | 'MEMBER',
    expectedRevision = 1,
  ) {
    return http()
      .patch(
        `${adminOrg(organizationId)}/memberships/${membershipId}/permission`,
      )
      .set(...auth(actor))
      .send({ permission: value, expectedRevision, ...decision });
  }

  function lifecycle(
    organizationId: string,
    action: 'suspend' | 'reactivate',
    actor = admin,
  ) {
    return http()
      .post(`${adminOrg(organizationId)}/${action}`)
      .set(...auth(actor))
      .send(decision);
  }

  it('exposes only scoped lifecycle history to current platform administrators', async () => {
    const id = await organization();
    const other = await organization();
    const member = await user(RoleCode.CLIENT);
    await promote(id, member);
    await lifecycle(id, 'suspend').expect(200);
    await lifecycle(id, 'reactivate').expect(200);
    await lifecycle(other, 'suspend').expect(200);
    await db.auditLog.updateMany({
      where: { organizationId: id, action: 'ORGANIZATION_CREATED' },
      data: {
        metadata: {
          to: 'ACTIVE',
          token: 'synthetic-secret',
          content: 'synthetic-journal-content',
        },
      },
    });
    await db.auditLog.create({
      data: {
        actorUserId: admin.id,
        organizationId: id,
        targetId: id,
        targetType: 'ORGANIZATION',
        action: 'UNRELATED',
        result: 'SUCCESS',
        metadata: { secret: 'synthetic-secret' },
      },
    });
    await http()
      .get(`${adminOrg(id)}/history`)
      .expect(401);
    await http()
      .get(`${adminOrg(id)}/history`)
      .set(...auth(member))
      .expect(403);
    const response = await http()
      .get(`${adminOrg(id)}/history`)
      .set(...auth(admin))
      .expect(200);
    const events = response.body as {
      action: string;
      actorUserId: string;
      reason: string | null;
    }[];
    expect(events.map((event) => event.action).sort()).toEqual([
      'ORGANIZATION_CREATED',
      'ORGANIZATION_REACTIVATED',
      'ORGANIZATION_SUSPENDED',
    ]);
    expect(events.every((event) => event.actorUserId === admin.id)).toBe(true);
    expect(
      events.filter((event) => event.reason === decision.reason),
    ).toHaveLength(2);
    expect(JSON.stringify(response.body)).not.toContain('synthetic-secret');
    expect(JSON.stringify(response.body)).not.toContain(
      'synthetic-journal-content',
    );
    await http()
      .get(`${adminOrg(randomUUID())}/history`)
      .set(...auth(admin))
      .expect(404);
  });

  it('serializes duplicate lifecycle decisions without duplicate audit events', async () => {
    const id = await organization();
    const outcomes = await Promise.all([
      lifecycle(id, 'suspend'),
      lifecycle(id, 'suspend'),
    ]);
    expect(outcomes.map((item) => item.status).sort()).toEqual([200, 409]);
    expect(
      await db.auditLog.count({
        where: { organizationId: id, action: 'ORGANIZATION_SUSPENDED' },
      }),
    ).toBe(1);
    const reactivations = await Promise.all([
      lifecycle(id, 'reactivate'),
      lifecycle(id, 'reactivate'),
    ]);
    expect(reactivations.map((item) => item.status).sort()).toEqual([200, 409]);
    expect(
      await db.auditLog.count({
        where: { organizationId: id, action: 'ORGANIZATION_REACTIVATED' },
      }),
    ).toBe(1);
  });

  function membershipAction(
    organizationId: string,
    membershipId: string,
    action: 'suspend' | 'remove',
    actor = admin,
    expectedRevision = 1,
  ) {
    return http()
      .post(`${org(organizationId)}/memberships/${membershipId}/${action}`)
      .set(...auth(actor))
      .send({ ...decision, expectedRevision });
  }

  function leave(
    organizationId: string,
    member: Identity,
    membershipId: string,
    expectedRevision = 1,
  ) {
    return http()
      .post(`${org(organizationId)}/memberships/me/leave`)
      .set(...auth(member))
      .send({ membershipId, expectedRevision });
  }

  async function promote(organizationId: string, member: Identity) {
    const id = await membership(organizationId, member);
    await permission(organizationId, id, admin, 'ORG_ADMIN').expect(200);
    return id;
  }

  async function fixture() {
    const client = await user(RoleCode.CLIENT);
    const counselor = await user(RoleCode.COUNSELOR);
    await db.counselorProfile.create({
      data: { userId: counselor.id, approvalStatus: 'APPROVED' },
    });
    const organizationId = await organization();
    const clientMembership = await membership(organizationId, client);
    const counselorMembership = await membership(organizationId, counselor);
    async function createRelationship(organizationId: string | null) {
      return db.careRelationship.create({
        data: {
          clientId: client.id,
          counselorId: counselor.id,
          organizationId,
          status: 'ACTIVE',
        },
      });
    }
    const scoped = await createRelationship(organizationId);
    const independent = await createRelationship(null);
    const otherOrganizationId = await organization();
    await membership(otherOrganizationId, client);
    await membership(otherOrganizationId, counselor);
    const other = await createRelationship(otherOrganizationId);
    const journal = await db.journal.create({
      data: {
        userId: client.id,
        entryType: 'FREE_JOURNAL',
        visibility: 'COUNSELOR',
        content: { text: 'Synthetic organization fixture' },
        shares: {
          create: [scoped, independent, other].map(({ id }) => ({
            relationshipId: id,
          })),
        },
      },
    });
    return {
      organizationId,
      client,
      counselor,
      clientMembership,
      counselorMembership,
      scoped,
      independent,
      other,
      otherOrganizationId,
      journal,
    };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function readSharing({ client, journal }: Fixture) {
    const response = await http()
      .get(`/diaries/${journal.id}/shares`)
      .set(...auth(client))
      .expect(200);
    return response.body as Sharing;
  }
  const recipients = (shares: Sharing) =>
    shares.recipients.map(({ relationshipId }) => relationshipId).sort();
  const replace = (
    { client, journal }: Fixture,
    shareVersion: string,
    recipientRelationshipIds: string[],
  ) =>
    http()
      .put(`/diaries/${journal.id}/shares`)
      .set(...auth(client))
      .send({ shareVersion, recipientRelationshipIds });
  const relationshipStatus = async (id: string) =>
    (await db.careRelationship.findUniqueOrThrow({ where: { id } })).status;

  const episode = (id: string) =>
    db.organizationMembership.findUniqueOrThrow({ where: { id } });
  const history = (organizationId: string, id: string, actor = admin) =>
    http()
      .get(`${adminOrg(organizationId)}/memberships/${id}/history`)
      .set(...auth(actor));
  const audits = (id: string) =>
    db.auditLog.count({
      where: { targetType: 'ORGANIZATION_MEMBERSHIP', targetId: id },
    });

  it('admits verified accounts once without assigning roles, consuming invitations, or creating grants', async () => {
    const organizationId = await organization();
    const target = await user(RoleCode.CLIENT, false);
    await admit(organizationId, target)
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'MEMBERSHIP_EMAIL_UNVERIFIED' });
      });
    for (const data of [
      { status: 'INACTIVE' },
      { status: 'SUSPENDED' },
      { status: 'ACTIVE', deletedAt: new Date() },
    ] as const) {
      await db.user.update({ where: { id: target.id }, data });
      await admit(organizationId, target).expect(404);
    }
    const account = await db.user.update({
      where: { id: target.id },
      data: { status: 'ACTIVE', deletedAt: null, emailVerifiedAt: new Date() },
    });
    const invitation = await db.organizationInvitation.create({
      data: {
        organizationId,
        email: account.email,
        type: 'CLIENT',
        tokenHash: randomUUID(),
        invitedById: admin.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    for (const invalid of [
      { userId: target.id },
      { userId: target.id, ...decision, permission: 'ORG_ADMIN' },
      { userId: target.id, ...decision, status: 'SUSPENDED' },
      { userId: target.id, ...decision, acceptedAt: null },
    ]) {
      await admit(organizationId, target, invalid).expect(400);
    }
    const replies = await Promise.all([
      admit(organizationId, target),
      admit(organizationId, target),
    ]);
    expect(replies.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(replies.find(({ status }) => status === 409)?.body).toMatchObject({
      code: 'MEMBERSHIP_ALREADY_CURRENT',
    });
    const [{ id }] = await db.organizationMembership.findMany({
      where: { organizationId, userId: target.id },
    });
    const admitted = await episode(id);
    expect(admitted).toMatchObject({
      permission: 'MEMBER',
      status: 'ACTIVE',
      revision: 1,
    });
    expect(admitted.acceptedAt).toEqual(admitted.joinedAt);
    expect(
      await db.auditLog.findFirstOrThrow({ where: { targetId: id } }),
    ).toMatchObject({
      actorUserId: admin.id,
      metadata: {
        reason: decision.reason,
        revision: 1,
        authority: 'PLATFORM_ADMIN',
      },
    });
    expect(
      await db.organizationInvitation.findUniqueOrThrow({
        where: { id: invitation.id },
      }),
    ).toEqual(invitation);
    expect(await db.userRole.count({ where: { userId: target.id } })).toBe(1);
    expect(await db.careRelationship.count({ where: { organizationId } })).toBe(
      0,
    );
    expect(
      await db.journalShare.count({
        where: { relationship: { organizationId } },
      }),
    ).toBe(0);
  });

  it.each(['leave', 'suspend', 'remove', 'demote'] as const)(
    'protects the last effective Org Admin from %s',
    async (action) => {
      const organizationId = await organization();
      const actor = await user(RoleCode.CLIENT);
      const id = await promote(organizationId, actor);
      const other = await user(RoleCode.CLIENT);
      const otherId = await promote(organizationId, other);
      await db.user.update({
        where: { id: other.id },
        data: { status: 'INACTIVE' },
      });
      const mutate = () =>
        action === 'leave'
          ? leave(organizationId, actor, id, 2)
          : action === 'demote'
            ? permission(organizationId, id, admin, 'MEMBER', 2)
            : membershipAction(organizationId, id, action, admin, 2);
      const count = await audits(id);
      const denied = await mutate().expect(409);
      expect(denied.body).toMatchObject({ code: 'LAST_EFFECTIVE_ORG_ADMIN' });
      expect(await episode(id)).toMatchObject({
        revision: 2,
        status: 'ACTIVE',
        permission: 'ORG_ADMIN',
      });
      expect(await audits(id)).toBe(count);
      await db.user.update({
        where: { id: other.id },
        data: { status: 'ACTIVE' },
      });
      await mutate().expect(200);
      expect(await episode(id)).toMatchObject({ revision: 3 });
      expect(await episode(otherId)).toMatchObject({
        status: 'ACTIVE',
        permission: 'ORG_ADMIN',
        revision: 2,
      });
    },
  );

  it('serializes different last-admin mutations so only one of the final two can succeed', async () => {
    const organizationId = await organization();
    const actor = await user(RoleCode.CLIENT);
    const first = await promote(organizationId, actor);
    const second = await promote(organizationId, await user(RoleCode.CLIENT));
    const replies = await Promise.all([
      leave(organizationId, actor, first, 2),
      permission(organizationId, second, admin, 'MEMBER', 2),
    ]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(replies.find(({ status }) => status === 409)?.body).toMatchObject({
      code: 'LAST_EFFECTIVE_ORG_ADMIN',
    });
    expect(
      await db.organizationMembership.count({
        where: { organizationId, status: 'ACTIVE', permission: 'ORG_ADMIN' },
      }),
    ).toBe(1);
  });

  it('rejects stale and missing preconditions, including changed-back permissions and a replacement leave episode', async () => {
    const f = await fixture();
    const { organizationId, client, clientMembership: id } = f;
    const sharing = await readSharing(f);
    await promote(organizationId, await user(RoleCode.CLIENT));
    await permission(organizationId, id, admin, 'ORG_ADMIN').expect(200);
    await permission(organizationId, id, admin, 'MEMBER', 2).expect(200);
    const count = await audits(id);
    await permission(organizationId, id, admin, 'MEMBER', 3).expect(200);
    expect(await audits(id)).toBe(count);
    for (const call of [
      () => leave(organizationId, client, id),
      () => permission(organizationId, id, admin, 'ORG_ADMIN'),
      () => membershipAction(organizationId, id, 'suspend'),
      () => membershipAction(organizationId, id, 'remove'),
    ]) {
      expect((await call().expect(409)).body).toMatchObject({
        code: 'MEMBERSHIP_STALE',
      });
    }
    for (const [path, actor, body, method] of [
      [
        `${org(organizationId)}/memberships/me/leave`,
        client,
        { membershipId: id },
        'post',
      ],
      [
        `${org(organizationId)}/memberships/${id}/suspend`,
        admin,
        decision,
        'post',
      ],
      [
        `${org(organizationId)}/memberships/${id}/remove`,
        admin,
        decision,
        'post',
      ],
      [
        `${adminOrg(organizationId)}/memberships/${id}/permission`,
        admin,
        { permission: 'ORG_ADMIN', expectedRevision: 3 },
        'patch',
      ],
    ] as const)
      await http()
        [method](path)
        .set(...auth(actor))
        .send(body)
        .expect(400);
    expect(await audits(id)).toBe(count);
    expect(await episode(id)).toMatchObject({
      revision: 3,
      permission: 'MEMBER',
      status: 'ACTIVE',
    });
    expect(await readSharing(f)).toEqual(sharing);
    expect(await relationshipStatus(f.scoped.id)).toBe('ACTIVE');
    await leave(organizationId, client, id, 3).expect(200);
    const replacement = await membership(organizationId, client);
    expect(
      (await leave(organizationId, client, id).expect(409)).body,
    ).toMatchObject({ code: 'MEMBERSHIP_STALE' });
    expect(await episode(replacement)).toMatchObject({
      revision: 1,
      status: 'ACTIVE',
    });
  });

  it('treats same-value permission requests as no-ops only after authority, identity and revision checks', async () => {
    const f = await fixture();
    const { organizationId, clientMembership, counselorMembership } = f;
    await promote(organizationId, await user(RoleCode.CLIENT));
    await permission(
      organizationId,
      counselorMembership,
      admin,
      'ORG_ADMIN',
    ).expect(200);
    const snapshot = async () => ({
      episodes: await db.organizationMembership.findMany({
        where: { id: { in: [clientMembership, counselorMembership] } },
        orderBy: { id: 'asc' },
      }),
      audits:
        (await audits(clientMembership)) + (await audits(counselorMembership)),
      grants: await db.journalShare.findMany({ orderBy: { id: 'asc' } }),
      relationships: await db.careRelationship.findMany({
        where: { id: { in: [f.scoped.id, f.independent.id, f.other.id] } },
        orderBy: { id: 'asc' },
      }),
    });
    const before = await snapshot();
    const expectUnchanged = async () =>
      expect(await snapshot()).toEqual(before);

    // 1-2: same value on usable accounts.
    expect(
      (
        await permission(
          organizationId,
          clientMembership,
          admin,
          'MEMBER',
        ).expect(200)
      ).body,
    ).toMatchObject({
      id: clientMembership,
      revision: 1,
      permission: 'MEMBER',
    });
    expect(
      (
        await permission(
          organizationId,
          counselorMembership,
          admin,
          'ORG_ADMIN',
          2,
        ).expect(200)
      ).body,
    ).toMatchObject({
      id: counselorMembership,
      revision: 2,
      permission: 'ORG_ADMIN',
    });
    await expectUnchanged();

    // 4: a stale revision is not hidden by the same-value path.
    expect(
      (
        await permission(
          organizationId,
          counselorMembership,
          admin,
          'ORG_ADMIN',
          1,
        ).expect(409)
      ).body,
    ).toMatchObject({ code: 'MEMBERSHIP_STALE' });
    // 5: unauthorized actors are refused before any no-op.
    const orgAdmin = await user(RoleCode.CLIENT);
    await promote(organizationId, orgAdmin);
    const before5 = await snapshot();
    for (const actor of [orgAdmin, await user(RoleCode.ADMIN), f.client])
      await permission(
        organizationId,
        counselorMembership,
        actor,
        'ORG_ADMIN',
        2,
      ).expect(403);
    // Episode identity and organization ownership still apply.
    await permission(
      f.otherOrganizationId,
      counselorMembership,
      admin,
      'ORG_ADMIN',
      2,
    ).expect(404);
    expect(await snapshot()).toEqual(before5);

    // 3: same value on an unusable account.
    await db.user.update({
      where: { id: f.counselor.id },
      data: { status: 'SUSPENDED' },
    });
    const before3 = await snapshot();
    expect(
      (
        await permission(
          organizationId,
          counselorMembership,
          admin,
          'ORG_ADMIN',
          2,
        ).expect(200)
      ).body,
    ).toMatchObject({ revision: 2, permission: 'ORG_ADMIN' });
    expect(await snapshot()).toEqual(before3);

    // 7: actual demotion of an unusable account is allowed and changes only the permission.
    expect(
      (
        await permission(
          organizationId,
          counselorMembership,
          admin,
          'MEMBER',
          2,
        ).expect(200)
      ).body,
    ).toMatchObject({ revision: 3, permission: 'MEMBER', status: 'ACTIVE' });
    const after7 = await snapshot();
    expect(after7.grants).toEqual(before3.grants);
    expect(after7.relationships).toEqual(before3.relationships);
    expect(after7.audits).toBe(before3.audits + 1);

    // 6: actual promotion of an unusable account is refused without side effects.
    expect(
      (
        await permission(
          organizationId,
          counselorMembership,
          admin,
          'ORG_ADMIN',
          3,
        ).expect(409)
      ).body,
    ).toMatchObject({ code: 'MEMBERSHIP_ACCOUNT_UNUSABLE' });
    expect(await snapshot()).toEqual(after7);
  });

  it('audits authorized suspended-organization history without recording or exposing account data', async () => {
    const organizationId = await organization();
    const actor = await user(RoleCode.CLIENT);
    const id = await promote(organizationId, actor);
    const legacy = await user(RoleCode.ADMIN);
    await history(organizationId, id, legacy).expect(403);
    await history(organizationId, id, actor).expect(403);
    await history(await organization(), id).expect(404);
    const count = await audits(id);
    await lifecycle(organizationId, 'suspend').expect(200);
    const response = await history(organizationId, id).expect(200);
    expect(response.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'ORGANIZATION_ADMIN_ASSIGNED',
          actorUserId: admin.id,
          targetId: id,
          organizationId,
          metadata: {
            from: 'MEMBER',
            to: 'ORG_ADMIN',
            reason: decision.reason,
            revision: 2,
            authority: 'PLATFORM_ADMIN',
          },
        }),
      ]),
    );
    expect(response.body).toHaveLength(count);
    expect(
      await db.auditLog.findFirstOrThrow({
        where: {
          targetId: id,
          action: 'ORGANIZATION_MEMBERSHIP_HISTORY_VIEWED',
        },
      }),
    ).toMatchObject({
      actorUserId: admin.id,
      organizationId,
      metadata: { authority: 'PLATFORM_ADMIN' },
    });
    expect(await audits(id)).toBe(count + 1);
  });

  it.each(['SUSPENDED', 'DELETED'] as const)(
    'records emergency staffing loss (%s) without ending membership; suspension retains grants and deletion revokes them',
    async (cause) => {
      const f = await fixture();
      const id = f.counselorMembership;
      const service = app.get(AuthService);
      await permission(f.organizationId, id, admin, 'ORG_ADMIN').expect(200);
      const grantCount = await db.journalShare.count({
        where: { journalId: f.journal.id },
      });
      await (cause === 'SUSPENDED'
        ? service.suspendAccount(f.counselor.id, admin.id)
        : service.softDeleteAccount(f.counselor.id, admin.id));
      expect(await episode(id)).toMatchObject({
        revision: 2,
        permission: 'ORG_ADMIN',
        status: 'ACTIVE',
      });
      expect(
        await db.auditLog.findFirstOrThrow({
          where: {
            targetId: id,
            action: 'ORGANIZATION_ADMIN_ACCOUNT_INEFFECTIVE',
          },
        }),
      ).toMatchObject({
        actorUserId: admin.id,
        organizationId: f.organizationId,
        metadata: { cause, lastEffectiveAdmin: true, revision: 2 },
      });
      // Suspension keeps grants (unusable); soft deletion revokes them permanently.
      const remaining = cause === 'SUSPENDED' ? grantCount : 0;
      expect(grantCount).toBeGreaterThan(0);
      expect(
        await db.journalShare.count({ where: { journalId: f.journal.id } }),
      ).toBe(remaining);
      await http()
        .get(`/counselor/diaries/${f.journal.id}`)
        .set(...auth(f.counselor))
        .expect(401);
      // Same-value ORG_ADMIN on an unusable account is a documented no-op.
      const audited = await audits(id);
      expect(
        (
          await permission(f.organizationId, id, admin, 'ORG_ADMIN', 2).expect(
            200,
          )
        ).body,
      ).toMatchObject({ id, revision: 2, permission: 'ORG_ADMIN' });
      expect(await audits(id)).toBe(audited);
      await permission(f.organizationId, id, admin, 'MEMBER', 2).expect(200);
      // An actual promotion of an unusable account is still refused.
      expect(
        (
          await permission(f.organizationId, id, admin, 'ORG_ADMIN', 3).expect(
            409,
          )
        ).body,
      ).toMatchObject({ code: 'MEMBERSHIP_ACCOUNT_UNUSABLE' });
      await permission(
        f.organizationId,
        f.clientMembership,
        admin,
        'ORG_ADMIN',
      ).expect(200);
      expect(
        await db.journalShare.count({ where: { journalId: f.journal.id } }),
      ).toBe(remaining);
    },
  );

  describe('account soft deletion and journal grants', () => {
    async function approvedCounselor() {
      const counselor = await user(RoleCode.COUNSELOR);
      await db.counselorProfile.create({
        data: { userId: counselor.id, approvalStatus: 'APPROVED' },
      });
      return counselor;
    }
    function relate(client: Identity, counselor: Identity) {
      return db.careRelationship.create({
        data: {
          clientId: client.id,
          counselorId: counselor.id,
          status: 'ACTIVE',
        },
      });
    }
    function sharedJournal(
      owner: Identity,
      relationshipIds: string[],
      text: string,
    ) {
      return db.journal.create({
        data: {
          userId: owner.id,
          entryType: 'FREE_JOURNAL',
          visibility: 'COUNSELOR',
          content: { text },
          shares: {
            create: relationshipIds.map((relationshipId) => ({
              relationshipId,
            })),
          },
        },
      });
    }
    const grants = (journalId: string) =>
      db.journalShare.findMany({
        where: { journalId },
        select: { id: true, relationshipId: true },
        orderBy: { id: 'asc' },
      });
    const read = (counselor: Identity, journalId: string) =>
      http()
        .get(`/counselor/diaries/${journalId}`)
        .set(...auth(counselor));
    const relationshipStates = (ids: string[]) =>
      db.careRelationship.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, endedAt: true },
        orderBy: { id: 'asc' },
      });

    it('revokes every grant on journals owned by the deleted account and keeps the journals and unrelated grants', async () => {
      const f = await fixture();
      const secondCounselor = await approvedCounselor();
      const second = await relate(f.client, secondCounselor);
      const owned = await sharedJournal(
        f.client,
        [second.id, f.independent.id],
        'Second owned entry',
      );
      const otherClient = await user(RoleCode.CLIENT);
      const unrelatedRelationship = await relate(otherClient, f.counselor);
      const unrelated = await sharedJournal(
        otherClient,
        [unrelatedRelationship.id],
        'Unrelated entry',
      );
      const unrelatedGrants = await grants(unrelated.id);
      const relationshipIds = [
        f.scoped.id,
        f.independent.id,
        f.other.id,
        second.id,
      ];
      const relationshipsBefore = await relationshipStates(relationshipIds);
      await read(f.counselor, f.journal.id).expect(200);

      await app.get(AuthService).softDeleteAccount(f.client.id, admin.id);

      expect(await grants(f.journal.id)).toEqual([]);
      expect(await grants(owned.id)).toEqual([]);
      expect(await grants(unrelated.id)).toEqual(unrelatedGrants);
      for (const journal of [f.journal, owned])
        expect(
          await db.journal.findUniqueOrThrow({ where: { id: journal.id } }),
        ).toMatchObject({
          userId: f.client.id,
          content: journal.content,
          deletedAt: null,
        });
      // Relationship lifecycle is not rewritten; only grants are removed.
      expect(await relationshipStates(relationshipIds)).toEqual(
        relationshipsBefore,
      );
      expect(
        await db.user.findUniqueOrThrow({ where: { id: f.client.id } }),
      ).toMatchObject({
        deletedAt: expect.any(Date) as Date,
      });
      await read(f.counselor, f.journal.id).expect(404);
      await read(secondCounselor, owned.id).expect(404);
      await read(f.counselor, unrelated.id).expect(200);
    });

    it('revokes every grant received by a deleted counselor across independent and organization relationships only', async () => {
      const f = await fixture();
      const otherCounselor = await approvedCounselor();
      const kept = await relate(f.client, otherCounselor);
      await db.journalShare.create({
        data: { journalId: f.journal.id, relationshipId: kept.id },
      });
      const secondClient = await user(RoleCode.CLIENT);
      const secondRelationship = await relate(secondClient, f.counselor);
      const secondJournal = await sharedJournal(
        secondClient,
        [secondRelationship.id],
        'Second client entry',
      );
      const contentBefore = await db.journal.findUniqueOrThrow({
        where: { id: f.journal.id },
      });
      expect((await grants(f.journal.id)).length).toBe(4);

      await app.get(AuthService).softDeleteAccount(f.counselor.id, admin.id);

      expect(await grants(f.journal.id)).toEqual([
        expect.objectContaining({ relationshipId: kept.id }),
      ]);
      expect(await grants(secondJournal.id)).toEqual([]);
      expect(
        await db.journal.findUniqueOrThrow({ where: { id: f.journal.id } }),
      ).toEqual(contentBefore);
      expect(
        await db.journal.findUniqueOrThrow({ where: { id: secondJournal.id } }),
      ).toMatchObject({
        userId: secondClient.id,
        deletedAt: null,
      });
      expect(
        (
          await relationshipStates([
            f.scoped.id,
            f.independent.id,
            f.other.id,
            secondRelationship.id,
          ])
        ).map(({ status }) => status),
      ).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE']);
      await read(otherCounselor, f.journal.id).expect(200);
      await read(f.counselor, f.journal.id).expect(401);
    });

    it('retains grants for an inactive account, blocks their use, and leaves them unchanged when the status returns to active', async () => {
      // There is no deactivation service; the status is set directly to exercise the existing query-time rules.
      const f = await fixture();
      const before = await grants(f.journal.id);
      await db.user.update({
        where: { id: f.client.id },
        data: { status: 'INACTIVE' },
      });
      expect(await grants(f.journal.id)).toEqual(before);
      await read(f.counselor, f.journal.id).expect(404);
      await db.user.update({
        where: { id: f.client.id },
        data: { status: 'ACTIVE' },
      });
      expect(await grants(f.journal.id)).toEqual(before);
      await read(f.counselor, f.journal.id).expect(200);
    });

    it.each([
      ['during grant revocation', 'BEFORE DELETE ON journal_shares'],
      ['after grant revocation', 'BEFORE UPDATE ON refresh_tokens'],
    ])(
      'commits neither the deletion nor the revocation when the transaction fails %s',
      async (_label, target) => {
        const f = await fixture();
        const before = await grants(f.journal.id);
        await db.refreshToken.create({
          data: {
            userId: f.client.id,
            tokenHash: randomUUID(),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`CREATE FUNCTION integration_fail_account_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'Synthetic account deletion failure'; END $$`;
          await tx.$executeRawUnsafe(
            `CREATE TRIGGER integration_fail_account_deletion ${target} FOR EACH ROW EXECUTE FUNCTION integration_fail_account_deletion()`,
          );
        });
        try {
          await expect(
            app.get(AuthService).softDeleteAccount(f.client.id, admin.id),
          ).rejects.toThrow();
        } finally {
          await db.$executeRaw`DROP FUNCTION integration_fail_account_deletion() CASCADE`;
        }
        expect(
          await db.user.findUniqueOrThrow({ where: { id: f.client.id } }),
        ).toMatchObject({ deletedAt: null });
        expect(await grants(f.journal.id)).toEqual(before);
        expect(
          await db.refreshToken.count({
            where: { userId: f.client.id, revokedAt: null },
          }),
        ).toBe(1);
        await read(f.counselor, f.journal.id).expect(200);
      },
    );
  });

  it('isolates organization administration from platform authority and diary access', async () => {
    const f = await fixture();
    const legacy = await user(RoleCode.ADMIN);
    const orgAdmin = await user(RoleCode.CLIENT);
    const membershipId = await membership(f.organizationId, orgAdmin);
    await permission(
      f.organizationId,
      membershipId,
      orgAdmin,
      'ORG_ADMIN',
    ).expect(403);
    await permission(f.organizationId, membershipId, admin, 'ORG_ADMIN').expect(
      200,
    );
    for (const actor of [legacy, f.client, orgAdmin]) {
      await http()
        .post('/admin/organizations')
        .set(...auth(actor))
        .send({ name: 'Unauthorized' })
        .expect(403);
      await lifecycle(f.organizationId, 'suspend', actor).expect(403);
    }
    await http()
      .get('/admin/organizations')
      .set(...auth(admin))
      .expect(200);
    await http()
      .get(adminOrg(f.organizationId))
      .set(...auth(admin))
      .expect(200);
    await http()
      .get(org(f.organizationId))
      .set(...auth(orgAdmin))
      .expect(200);
    await http()
      .get(`${org(f.organizationId)}/memberships`)
      .set(...auth(orgAdmin))
      .expect(200);
    await http()
      .get(`${org(f.otherOrganizationId)}/memberships`)
      .set(...auth(orgAdmin))
      .expect(403);
    await http()
      .get(`${org(f.organizationId)}/memberships/${membershipId}`)
      .set(...auth(orgAdmin))
      .expect(200);
    await permission(
      f.organizationId,
      f.clientMembership,
      orgAdmin,
      'ORG_ADMIN',
    ).expect(403);
    await permission(f.organizationId, membershipId, orgAdmin, 'MEMBER').expect(
      403,
    );
    await http()
      .get(`/diaries/${f.journal.id}`)
      .set(...auth(orgAdmin))
      .expect(404);
    await http()
      .get(`/diaries/${f.journal.id}/shares`)
      .set(...auth(orgAdmin))
      .expect(404);
    await http()
      .get(`/counselor/diaries/${f.journal.id}`)
      .set(...auth(orgAdmin))
      .expect(404);
    await permission(
      f.organizationId,
      f.clientMembership,
      admin,
      'ORG_ADMIN',
    ).expect(200);
    await permission(f.organizationId, membershipId, admin, 'MEMBER', 2).expect(
      200,
    );
    await http()
      .get(org(f.organizationId))
      .set(...auth(orgAdmin))
      .expect(200);
    await http()
      .get(`${org(f.organizationId)}/memberships`)
      .set(...auth(orgAdmin))
      .expect(403);
    const history = await http()
      .get(`${adminOrg(f.organizationId)}/memberships/${membershipId}/history`)
      .set(...auth(admin))
      .expect(200);
    expect(
      (history.body as { action: string }[]).map(({ action }) => action),
    ).toEqual(
      expect.arrayContaining([
        'ORGANIZATION_ADMIN_ASSIGNED',
        'ORGANIZATION_ADMIN_REVOKED',
      ]),
    );
    const formerAdmin = await user(RoleCode.PLATFORM_ADMIN);
    await lifecycle(f.organizationId, 'suspend', formerAdmin).expect(200);
    await db.userRole.updateMany({
      where: { userId: formerAdmin.id },
      data: { revokedAt: new Date() },
    });
    await lifecycle(f.organizationId, 'reactivate', formerAdmin).expect(403);
    await lifecycle(f.organizationId, 'reactivate').expect(200);
  });

  it.each(['suspend', 'leave', 'remove'] as const)(
    'preserves membership history and scope on %s',
    async (action) => {
      const f = await fixture();
      const before = await readSharing(f);
      const list = await http()
        .get('/organizations/memberships/me')
        .set(...auth(f.client))
        .expect(200);
      expect(list.body).toHaveLength(2);
      await admit(f.organizationId, f.client).expect(409);
      if (action === 'leave') {
        await http()
          .post(`${org(f.organizationId)}/memberships/me/leave`)
          .set(...auth(f.client))
          .send({ membershipId: f.clientMembership, expectedRevision: 1 })
          .expect(200);
      } else {
        await membershipAction(
          f.organizationId,
          f.clientMembership,
          action,
        ).expect(200);
      }
      await http()
        .get(org(f.organizationId))
        .set(...auth(f.client))
        .expect(403);
      await http()
        .get(org(f.otherOrganizationId))
        .set(...auth(f.client))
        .expect(200);
      await permission(
        f.organizationId,
        f.clientMembership,
        admin,
        'ORG_ADMIN',
      ).expect(409);
      expect(await relationshipStatus(f.scoped.id)).toBe('REVOKED');
      expect(await relationshipStatus(f.independent.id)).toBe('ACTIVE');
      expect(await relationshipStatus(f.other.id)).toBe('ACTIVE');
      const surviving = [f.independent.id, f.other.id].sort();
      const updated = await readSharing(f);
      expect(recipients(updated)).toEqual(surviving);
      await replace(f, before.shareVersion, surviving).expect(409);
      if (action === 'suspend') {
        await admit(f.organizationId, f.client).expect(409);
        await membershipAction(
          f.organizationId,
          f.clientMembership,
          'remove',
          admin,
          2,
        ).expect(200);
      }
      expect(await membership(f.organizationId, f.client)).not.toBe(
        f.clientMembership,
      );
      expect(await readSharing(f)).toEqual(updated);
      const old = await db.organizationMembership.findUniqueOrThrow({
        where: { id: f.clientMembership },
      });
      expect(old.status).toBe(action === 'leave' ? 'LEFT' : 'REMOVED');
      await membershipAction(
        f.organizationId,
        f.clientMembership,
        'suspend',
      ).expect(409);
    },
  );

  it('supports independent and multiple scoped relationships without restoring grants on reconnect', async () => {
    const f = await fixture();
    const requestRelationship = (organizationId: string | null) =>
      http()
        .post('/relationships')
        .set(...auth(f.counselor))
        .send({ organizationId, clientId: f.client.id });
    for (const context of [null, f.organizationId, f.otherOrganizationId]) {
      await requestRelationship(context).expect(409);
    }
    await requestRelationship(await organization()).expect(403);
    await http()
      .patch(`/relationships/${f.scoped.id}/revoke`)
      .set(...auth(f.client))
      .expect(200);
    const fresh = await requestRelationship(f.organizationId).expect(201);
    const replacement = fresh.body as { id: string; organizationId: string };
    expect(replacement.id).not.toBe(f.scoped.id);
    expect(replacement.organizationId).toBe(f.organizationId);
    await http()
      .patch(`/relationships/${replacement.id}`)
      .set(...auth(f.client))
      .send({ status: 'ACTIVE' })
      .expect(200);
    expect(recipients(await readSharing(f))).toEqual(
      [f.independent.id, f.other.id].sort(),
    );
    expect(
      await db.careRelationship.findUniqueOrThrow({
        where: { id: f.independent.id },
      }),
    ).toEqual(f.independent);
  });

  it('suspends organization operations, retains episodes, and resumes without restoring grants', async () => {
    const f = await fixture();
    const dormant = await Promise.all([
      user(RoleCode.CLIENT),
      user(RoleCode.CLIENT),
      user(RoleCode.CLIENT),
    ]);
    const episodes = await Promise.all(
      dormant.map((member) => membership(f.organizationId, member)),
    );
    await membershipAction(f.organizationId, episodes[0], 'suspend').expect(
      200,
    );
    await membershipAction(f.organizationId, episodes[1], 'remove').expect(200);
    await http()
      .post(`${org(f.organizationId)}/memberships/me/leave`)
      .set(...auth(dormant[2]))
      .send({ membershipId: episodes[2], expectedRevision: 1 })
      .expect(200);
    await permission(
      f.organizationId,
      f.clientMembership,
      admin,
      'ORG_ADMIN',
    ).expect(200);
    const scopedOnly = await db.journal.create({
      data: {
        userId: f.client.id,
        entryType: 'FREE_JOURNAL',
        visibility: 'COUNSELOR',
        content: { text: 'Synthetic scoped-only fixture' },
        shares: { create: { relationshipId: f.scoped.id } },
      },
    });
    const detail = () =>
      http()
        .get(`/counselor/diaries/${scopedOnly.id}`)
        .set(...auth(f.counselor));
    await detail().expect(200);
    await lifecycle(f.organizationId, 'suspend').expect(200);
    await http()
      .get(`${org(f.organizationId)}/memberships`)
      .set(...auth(f.client))
      .expect(403);
    await http()
      .get(org(f.organizationId))
      .set(...auth(f.counselor))
      .expect(403);
    await http()
      .patch(`/relationships/${f.scoped.id}/revoke`)
      .set(...auth(f.client))
      .expect(403);
    const list = await http()
      .get('/relationships')
      .set(...auth(f.client))
      .expect(200);
    expect((list.body as { id: string }[]).map(({ id }) => id).sort()).toEqual(
      [f.independent.id, f.other.id].sort(),
    );
    await detail().expect(404);
    await http()
      .get(`/counselor/diaries/${f.journal.id}`)
      .set(...auth(f.counselor))
      .expect(200);
    const during = await readSharing(f);
    expect(recipients(during)).toEqual([f.independent.id, f.other.id].sort());
    await replace(f, during.shareVersion, [f.scoped.id]).expect(400);
    expect(await relationshipStatus(f.scoped.id)).toBe('ACTIVE');
    await lifecycle(f.organizationId, 'reactivate').expect(200);
    await http()
      .get(`${org(f.organizationId)}/memberships`)
      .set(...auth(f.client))
      .expect(200);
    for (const member of dormant)
      await http()
        .get(org(f.organizationId))
        .set(...auth(member))
        .expect(403);
    await detail().expect(404);
    expect(await readSharing(f)).toEqual(during);
    await replace(f, during.shareVersion, [
      f.scoped.id,
      f.independent.id,
      f.other.id,
    ]).expect(200);
    expect(recipients(await readSharing(f))).toContain(f.scoped.id);
    expect(
      await db.journal.findUniqueOrThrow({ where: { id: scopedOnly.id } }),
    ).toEqual(scopedOnly);
  });

  async function blockedBy(pid: number, exclude = pid, otherBlocker = pid) {
    const deadline = performance.now() + 3_000;
    do {
      const [waiter] = await db.$queryRaw<{ pid: number }[]>`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND pid <> ${exclude}::integer AND (${pid}::integer = ANY(pg_blocking_pids(pid))
            OR ${otherBlocker}::integer = ANY(pg_blocking_pids(pid)))
      `;
      if (waiter) return waiter.pid;
      await delay(10);
    } while (performance.now() < deadline);
    throw new Error('Expected a database transaction to wait for the lock');
  }

  it.each(['admit', 'promote'] as const)(
    'serializes %s against account suspension in either lock order',
    async (operation) => {
      for (const suspensionFirst of [true, false]) {
        const organizationId = await organization();
        const target = await user(RoleCode.CLIENT);
        const id =
          operation === 'promote'
            ? await membership(organizationId, target)
            : null;
        const mutate = () =>
          id
            ? permission(organizationId, id, admin, 'ORG_ADMIN')
            : admit(organizationId, target);
        const suspend = () =>
          app.get(AuthService).suspendAccount(target.id, admin.id);
        const pending: Promise<unknown>[] = [];
        let response: Promise<request.Response> | undefined;
        try {
          await db.$transaction(async (tx) => {
            const [{ pid }] = await tx.$queryRaw<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${target.id} FOR NO KEY UPDATE`;
            if (suspensionFirst) {
              pending.push(suspend());
              const first = await blockedBy(pid);
              response = mutate().then((res) => res);
              pending.push(response);
              await blockedBy(pid, first, first);
            } else {
              // Hold the target lock, queue the mutation (which locks the org), then suspension.
              response = mutate().then((res) => res);
              pending.push(response);
              const first = await blockedBy(pid);
              pending.push(suspend());
              await blockedBy(pid, first, first);
            }
          });
          await Promise.all(pending);
        } finally {
          await Promise.allSettled(pending);
        }
        expect((await response)?.status).toBe(
          suspensionFirst ? (id ? 409 : 404) : id ? 200 : 201,
        );
        expect(
          await db.organizationMembership.count({
            where: { organizationId, userId: target.id },
          }),
        ).toBe(id || !suspensionFirst ? 1 : 0);
        expect(
          await db.auditLog.count({
            where: {
              organizationId,
              action: 'ORGANIZATION_ADMIN_ACCOUNT_INEFFECTIVE',
            },
          }),
        ).toBe(id && !suspensionFirst ? 1 : 0);
      }
    },
  );

  it('rolls back admission, permission, and staffing loss if their audit event fails, and fails closed on history reads', async () => {
    const organizationId = await organization();
    const actor = await user(RoleCode.CLIENT);
    const id = await promote(organizationId, actor);
    const candidate = await user(RoleCode.CLIENT);
    await permission(
      organizationId,
      id,
      await user(RoleCode.ADMIN),
      'MEMBER',
      2,
    ).expect(403);
    const second = await promote(organizationId, await user(RoleCode.CLIENT));
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE FUNCTION integration_fail_governance_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.action IN ('ORGANIZATION_MEMBERSHIP_CREATED', 'ORGANIZATION_ADMIN_REVOKED', 'ORGANIZATION_ADMIN_ACCOUNT_INEFFECTIVE', 'ORGANIZATION_MEMBERSHIP_HISTORY_VIEWED') THEN
            RAISE EXCEPTION 'Synthetic governance audit failure';
          END IF;
          RETURN NEW;
        END $$`;
      await tx.$executeRaw`CREATE TRIGGER integration_fail_governance_audit BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION integration_fail_governance_audit()`;
    });
    const count = await audits(id);
    try {
      await admit(organizationId, candidate).expect(500);
      await permission(organizationId, id, admin, 'MEMBER', 2).expect(500);
      await history(organizationId, id).expect(500);
      await expect(
        app.get(AuthService).suspendAccount(actor.id, admin.id),
      ).rejects.toThrow();
      expect(await audits(id)).toBe(count);
      expect(await episode(id)).toMatchObject({
        revision: 2,
        permission: 'ORG_ADMIN',
      });
      expect(await episode(second)).toMatchObject({
        revision: 2,
        permission: 'ORG_ADMIN',
      });
      expect(
        await db.user.findUniqueOrThrow({ where: { id: actor.id } }),
      ).toMatchObject({ status: 'ACTIVE' });
      expect(
        await db.organizationMembership.count({
          where: { organizationId, userId: candidate.id },
        }),
      ).toBe(0);
    } finally {
      await db.$executeRaw`DROP FUNCTION integration_fail_governance_audit() CASCADE`;
    }
  });

  async function race(
    mutation: 'INSERT' | 'DELETE',
    first: () => request.Test,
    second: () => request.Test,
  ) {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE FUNCTION integration_organization_grant_gate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(84011932);
          IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
          RETURN NEW;
        END;
      $$`;
      const operation =
        mutation === 'INSERT' ? Prisma.sql`INSERT` : Prisma.sql`DELETE`;
      await tx.$executeRaw`CREATE TRIGGER integration_organization_grant_gate
        BEFORE ${operation} ON journal_shares
        FOR EACH ROW EXECUTE FUNCTION integration_organization_grant_gate()`;
    });
    const requests: Promise<request.Response>[] = [];
    function start(call: () => request.Test) {
      const pending = call().then((response) => response);
      requests.push(pending);
      void pending.catch(() => undefined);
    }
    try {
      await db.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM (SELECT pg_advisory_xact_lock(84011932)) gate
        `;
          start(first);
          const firstPid = await blockedBy(pid);
          start(second);
          await blockedBy(firstPid);
        },
        { timeout: 10_000 },
      );
      return await Promise.all(requests);
    } finally {
      await Promise.allSettled(requests);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`DROP TRIGGER integration_organization_grant_gate ON journal_shares`;
        await tx.$executeRaw`DROP FUNCTION integration_organization_grant_gate()`;
      });
    }
  }

  function transition(f: Fixture, action: 'organization' | 'membership') {
    return action === 'organization'
      ? lifecycle(f.organizationId, 'suspend')
      : membershipAction(f.organizationId, f.counselorMembership, 'remove');
  }

  describe.each(['organization', 'membership'] as const)(
    '%s revocation transaction',
    (action) => {
      it.each([true, false])(
        'serializes sharing and lifecycle commits (sharing first: %s)',
        async (sharingFirst) => {
          const f = await fixture();
          const before = await readSharing(f);
          const shared = () =>
            replace(f, before.shareVersion, recipients(before));
          const revoke = () => transition(f, action);
          const results = sharingFirst
            ? await race('INSERT', shared, revoke)
            : await race('DELETE', revoke, shared);
          expect(results.map(({ status }) => status)).toEqual(
            sharingFirst ? [200, 200] : [200, 409],
          );
          if (!sharingFirst)
            expect(results[1].body).toMatchObject({
              message: 'Sharing has changed; reload and try again',
            });
          expect(
            await db.journalShare.count({
              where: { relationshipId: f.scoped.id },
            }),
          ).toBe(0);
          expect(await relationshipStatus(f.scoped.id)).toBe(
            action === 'organization' ? 'ACTIVE' : 'REVOKED',
          );
          const after = await readSharing(f);
          expect(after.shareVersion).not.toBe(before.shareVersion);
          expect(recipients(after)).toEqual(
            [f.independent.id, f.other.id].sort(),
          );
        },
      );

      it('rolls back the lifecycle and grant changes when required audit writing fails', async () => {
        const f = await fixture();
        const before = await readSharing(f);
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`CREATE FUNCTION integration_fail_organization_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.action IN ('ORGANIZATION_SUSPENDED', 'ORGANIZATION_MEMBERSHIP_REMOVED') THEN
              RAISE EXCEPTION 'Synthetic lifecycle audit failure';
            END IF;
            RETURN NEW;
          END;
        $$`;
          await tx.$executeRaw`CREATE CONSTRAINT TRIGGER integration_fail_organization_audit
          AFTER INSERT ON audit_logs DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION integration_fail_organization_audit()`;
        });
        try {
          await transition(f, action).expect(500);
        } finally {
          await db.$transaction(async (tx) => {
            await tx.$executeRaw`DROP TRIGGER integration_fail_organization_audit ON audit_logs`;
            await tx.$executeRaw`DROP FUNCTION integration_fail_organization_audit()`;
          });
        }
        expect(await readSharing(f)).toEqual(before);
        expect(await relationshipStatus(f.scoped.id)).toBe('ACTIVE');
        expect(
          await db.organization.findUniqueOrThrow({
            where: { id: f.organizationId },
          }),
        ).toMatchObject({ status: 'ACTIVE' });
        expect(
          await db.organizationMembership.findUniqueOrThrow({
            where: { id: f.counselorMembership },
          }),
        ).toMatchObject({ status: 'ACTIVE' });
        expect(
          await db.auditLog.count({
            where: {
              organizationId: f.organizationId,
              action: {
                in: [
                  'ORGANIZATION_SUSPENDED',
                  'ORGANIZATION_MEMBERSHIP_REMOVED',
                ],
              },
            },
          }),
        ).toBe(0);
      });
    },
  );
});

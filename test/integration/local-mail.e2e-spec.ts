// Must be first: selects MAIL_DELIVERY=local with a private outbox before AppModule loads.
import { outbox, restoreMailEnvironment } from './local-mail-env';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { RoleCode } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Server } from 'node:http';
import request from 'supertest';
import { listenOnIntegrationHost } from './http-server';
import { AppModule } from '../../src/app.module';
import {
  clearCapturedMail,
  listCapturedMail,
  LocalMailCapture,
} from '../../src/core/mail/local-mail-capture';
import { MailDelivery } from '../../src/core/mail/mail-delivery.module';
import { PrismaService } from '../../src/core/prisma/prisma.service';

type Actor = { id: string; email: string; access: string };

describe('local development mail capture', () => {
  let app: INestApplication;
  let db: PrismaService;
  let admin: Actor;
  const roles = new Map<RoleCode, string>();
  const http = () => request(app.getHttpServer() as Server);
  const auth = (actor: Actor) =>
    ['Authorization', `Bearer ${actor.access}`] as const;
  const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');
  const tokenOf = (link: string) =>
    decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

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
    for (const code of Object.values(RoleCode)) {
      const role = await db.role.upsert({
        where: { code },
        update: {},
        create: { code },
      });
      roles.set(code, role.id);
    }
    admin = await actor(true, RoleCode.PLATFORM_ADMIN);
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreMailEnvironment();
  });

  async function actor(
    verified: boolean,
    code: RoleCode = RoleCode.CLIENT,
  ): Promise<Actor> {
    const roleId = roles.get(code)!;
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        firstName: 'Synthetic',
        lastName: 'Mail',
        passwordHash: 'fixture',
        emailVerifiedAt: verified ? new Date() : null,
        roleId,
        roleAssignments: { create: { roleId } },
      },
    });
    return {
      id: user.id,
      email: user.email,
      access: app.get(JwtService).sign({ sub: user.id }),
    };
  }

  const requestVerification = (by: Actor) =>
    http()
      .post('/auth/email-verification/request')
      .set(...auth(by));
  const confirm = (by: Actor, token: string) =>
    http()
      .post('/auth/email-verification/confirm')
      .set(...auth(by))
      .send({ token });
  const accept = (by: Actor, token: string) =>
    http()
      .post('/organizations/invitations/accept')
      .set(...auth(by))
      .send({ token });
  async function captured(to: string, purpose = 'EMAIL_VERIFICATION') {
    const messages = await listCapturedMail(outbox, {
      to,
      purpose: purpose as 'EMAIL_VERIFICATION' | 'ORGANIZATION_INVITATION',
    });
    expect(messages).toHaveLength(1);
    return messages[0];
  }
  async function invite(email: string) {
    const organization = await db.organization.create({
      data: { name: `Synthetic ${randomUUID()}` },
    });
    const response = await http()
      .post(`/organizations/${organization.id}/invitations`)
      .set(...auth(admin))
      .send({ email: email.toUpperCase(), type: 'CLIENT' })
      .expect(201);
    expect(response.body).not.toHaveProperty('token');
    expect(response.text).not.toContain('#token=');
    return { organization, response };
  }

  it('uses the local adapter selected by configuration', () => {
    const mail = app.get(MailDelivery);
    expect(mail).toBeInstanceOf(LocalMailCapture);
    expect((mail as LocalMailCapture).directory).toBe(outbox);
  });

  it('captures the verification message and its link completes the existing flow once', async () => {
    const user = await actor(false);
    const response = await requestVerification(user).expect(202);
    expect(response.body).toEqual({ verified: false });

    const message = await captured(user.email);
    expect(message).toMatchObject({
      purpose: 'EMAIL_VERIFICATION',
      to: user.email,
      subject: 'Verify your Thought Diary email address',
    });
    expect(message.link).toMatch(
      /^http:\/\/localhost:3000\/verify-email#token=[A-Za-z0-9_-]{43}$/,
    );
    expect(Date.parse(message.createdAt)).not.toBeNaN();
    const token = tokenOf(message.link);
    expect(response.text).not.toContain(token);

    // The database keeps only the hash; the raw token exists only in the outbox.
    const challenge = await db.emailVerificationChallenge.findUniqueOrThrow({
      where: { userId: user.id },
    });
    expect(challenge.tokenHash).toBe(sha256(token));
    expect(JSON.stringify(challenge)).not.toContain(token);

    await confirm(user, token).expect(200, { verified: true });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } }))
        .emailVerifiedAt,
    ).toBeInstanceOf(Date);
    await confirm(user, token).expect(400);
    expect(
      await db.emailVerificationChallenge.count({ where: { userId: user.id } }),
    ).toBe(0);
  });

  it('keeps recipients apart and still rejects foreign, malformed, unknown, and expired tokens', async () => {
    const a = await actor(false);
    const b = await actor(false);
    await requestVerification(a).expect(202);
    await requestVerification(b).expect(202);
    const tokenA = tokenOf((await captured(a.email)).link);
    const tokenB = tokenOf((await captured(b.email)).link);
    expect(tokenA).not.toBe(tokenB);

    await confirm(a, tokenB).expect(400);
    await confirm(a, 'not-a-token').expect(400);
    await confirm(a, randomBytes(32).toString('base64url')).expect(400);
    await db.emailVerificationChallenge.update({
      where: { userId: a.id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await confirm(a, tokenA).expect(400);
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: a.id } }))
        .emailVerifiedAt,
    ).toBeNull();
    await confirm(b, tokenB).expect(200);
  });

  it('captures invitations without changing who may accept them', async () => {
    const invitee = await actor(true);
    const { organization } = await invite(invitee.email);
    const message = await captured(invitee.email, 'ORGANIZATION_INVITATION');
    expect(message).toMatchObject({
      to: invitee.email,
      organizationName: organization.name,
      invitationType: 'CLIENT',
      subject: `Invitation to join ${organization.name} on Thought Diary`,
    });
    expect(message.link).toMatch(
      /^http:\/\/localhost:3000\/invitations\/accept#token=[A-Za-z0-9_-]{43}$/,
    );
    const token = tokenOf(message.link);

    await accept(await actor(true), token).expect(400);
    const unverified = await actor(false);
    await accept(unverified, token).expect(400);
    await accept(invitee, token).expect(200);
    await accept(invitee, token).expect(400);
    expect(
      await db.organizationMembership.count({
        where: { organizationId: organization.id, userId: invitee.id },
      }),
    ).toBe(1);
  });

  it('clears captured messages without touching challenges or invitations', async () => {
    const a = await actor(false);
    const b = await actor(false);
    await requestVerification(a).expect(202);
    await requestVerification(b).expect(202);
    const invitee = await actor(true);
    const { organization } = await invite(invitee.email);
    const tokenA = tokenOf((await captured(a.email)).link);
    const snapshot = async () => ({
      challenges: await db.emailVerificationChallenge.findMany({
        where: { userId: { in: [a.id, b.id] } },
        orderBy: { userId: 'asc' },
      }),
      invitations: await db.organizationInvitation.findMany({
        where: { organizationId: organization.id },
      }),
    });
    const before = await snapshot();

    expect(await clearCapturedMail(outbox, { to: a.email })).toBe(1);
    expect(await listCapturedMail(outbox, { to: a.email })).toEqual([]);
    expect(await listCapturedMail(outbox, { to: b.email })).toHaveLength(1);
    await clearCapturedMail(outbox);
    expect(await listCapturedMail(outbox)).toEqual([]);

    expect(await snapshot()).toEqual(before);
    await confirm(a, tokenA).expect(200);
  });

  it('never writes tokens or links to process output or API responses', async () => {
    const chunks: string[] = [];
    const record = (stream: NodeJS.WriteStream) => {
      const original = stream.write.bind(stream) as (
        ...args: unknown[]
      ) => boolean;
      return jest
        .spyOn(stream, 'write')
        .mockImplementation((chunk: unknown, ...rest: unknown[]) => {
          chunks.push(String(chunk));
          return original(chunk, ...rest);
        });
    };
    const spies = [
      record(process.stdout),
      record(process.stderr),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          chunks.push(args.map(String).join(' '));
        }),
      ),
    ];
    const responses: string[] = [];
    const tokens: string[] = [];
    try {
      const user = await actor(false);
      responses.push((await requestVerification(user).expect(202)).text);
      const token = tokenOf((await captured(user.email)).link);
      tokens.push(token);
      responses.push((await confirm(user, token).expect(200)).text);
      const invitee = await actor(true);
      responses.push((await invite(invitee.email)).response.text);
      const invitation = tokenOf(
        (await captured(invitee.email, 'ORGANIZATION_INVITATION')).link,
      );
      tokens.push(invitation);
      responses.push((await accept(invitee, invitation).expect(200)).text);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    const everything = [...chunks, ...responses].join('\n');
    for (const token of tokens) expect(everything).not.toContain(token);
    expect(everything).not.toContain('#token=');
  });

  it('exposes no HTTP route for reading captured mail', async () => {
    const instance = app.getHttpAdapter().getInstance() as {
      router?: { stack: { route?: { path: string } }[] };
      _router?: { stack: { route?: { path: string } }[] };
    };
    const paths = (instance.router ?? instance._router)!.stack
      .map((layer) => layer.route?.path)
      .filter((path): path is string => typeof path === 'string');
    expect(paths).toContain('/auth/email-verification/request');
    expect(
      paths.filter((path) => /mail(?!.*verification)/i.test(path)),
    ).toEqual([]);
    for (const path of ['/dev/mail', '/mail', '/local-mail', '/admin/mail'])
      await http()
        .get(path)
        .set(...auth(admin))
        .expect(404);
  });
});

<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Local development database

`docker-compose.yml` runs PostgreSQL (and optional pgAdmin) for local development only. Both are published on `127.0.0.1` (ports `15434` and `5050`), so they are not reachable from other machines on the network.

Credentials are never stored in tracked files. Copy `.env.example` to the git-ignored `.env`, generate fresh values (for example `openssl rand -hex 32`), and keep `POSTGRES_PASSWORD` identical to the password inside `DATABASE_URL`. Compose reads `POSTGRES_PASSWORD` and `PGADMIN_DEFAULT_PASSWORD` from that `.env` and refuses to start without them; there are no default passwords. Restrict the file to your user (`chmod 600 .env`).

```bash
$ docker compose up -d dev-db
```

`POSTGRES_PASSWORD` only initializes a new, empty volume. To rotate the password of an existing database without touching its data, change the role password inside the running container, then update both values in `.env` and recreate the container so its configuration matches:

```bash
$ docker exec -i thought-diary-db psql -U postgres -d nest    # then: \password postgres
$ docker compose up -d dev-db
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

The API listens on `HOST:PORT`. `HOST` defaults to `127.0.0.1`, so a
development server is reachable only from this machine. Set `HOST` explicitly
where other machines must connect (for example `HOST=0.0.0.0` inside a
container). An invalid value, such as one with a port or scheme, stops startup
instead of falling back.

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).

## Generate Module

nest g module ...

## Provision a Counselor

## Isolated Integration Tests

With Docker running, unset any inherited `DATABASE_URL` and production `NODE_ENV`, then run `npm run test:integration`. The command creates a uniquely named disposable PostgreSQL container with random credentials, verifies its identity and loopback endpoint, applies the existing migrations, runs the isolated suites serially, and removes only that container. It does not use the development database or seed scripts. If interrupted, the command reports the exact container for deliberate cleanup; do not remove unrelated containers or volumes. Tests use a temporary working directory instead of the project `.env`.

Public registration always creates a `CLIENT` account. Counselor accounts must be provisioned explicitly by a trusted operator with the standalone command below; this command is not part of normal startup, migrations, or deployment.

Required runtime variables are `COUNSELOR_EMAIL`, `COUNSELOR_PASSWORD`, `COUNSELOR_FIRST_NAME`, and `COUNSELOR_LAST_NAME`. Optional variables are `COUNSELOR_USERNAME` and `COUNSELOR_PHONE`. Supply the password through a non-echoing local prompt or a secret manager; do not put it in command arguments, source control, or logs.

### Local Integration Testing

Start PostgreSQL, apply the existing migrations, and run the standard Prisma seed so the `COUNSELOR` role exists. Set the required variables only in the local command environment, run the command from the backend project directory, and clear the password variable afterward:

```bash
npm run provision:counselor
unset COUNSELOR_PASSWORD
```

### Production Provisioning

An authorized operator should run this as a separate, one-off operation with production database access and credentials injected from the deployment secret manager. Run it only after the normal migrations and role seed; do not add it to application startup, routine deployment automation, or the standard seed command.

The command requires the existing `COUNSELOR` role, creates a counselor using the same password hashing convention as registration, and does not change an existing account. An existing counselor is reported as already provisioned; an email belonging to another role fails safely.

## Bootstrap the first Platform Admin

No route, startup step, migration, or seed ever assigns `PLATFORM_ADMIN`; the standard role seed only defines the role. A trusted operator establishes the first Platform Admin explicitly, after every migration has been applied and the standard role seed has run:

```bash
npm run bootstrap:platform-admin -- --email <exact-account-email> --reason "<single-line reason>"
# or: --user-id <account-uuid>
```

Exactly one identifier and a reason (1-500 code points, single line, same rules as governance reasons) are required; there is no default target. The command:

- refuses unless the schema is ready (every repository migration applied, `user_roles`/`audit_logs` and the active-assignment index present) and the `PLATFORM_ADMIN` role is defined; it never creates the role itself;
- refuses a missing account, a suspended, inactive, or soft-deleted account, and an account without a verified email;
- refuses when any other effective Platform Admin (active assignment on an active, non-deleted account) exists, so it cannot add further admins, and refuses an account whose Platform Admin assignment was previously revoked;
- never reads or changes legacy `ADMIN` (or any other) assignments, and creates no organization, membership, counselor profile or approval, relationship, or journal share;
- in one transaction, locks the role row and then the account (serializing concurrent runs with each other and with account suspension or deletion), adds one `PLATFORM_ADMIN` assignment with no assigning user, and writes a `PLATFORM_ADMIN_BOOTSTRAPPED` audit event; if either write fails, neither is kept;
- is idempotent: rerunning for the same account reports it as already a Platform Admin and writes nothing.

`audit_logs.actorUserId` must reference an account, and no Platform Admin exists to act. The bootstrap event therefore names the bootstrapped account as both actor and target and states in its metadata that an operator command performed it (`authority: OPERATOR_BOOTSTRAP`, `performedBy: OPERATOR_COMMAND`, `actorIsTarget: true`), together with the reason and the created assignment ID. Output contains only fixed messages and the account and audit IDs, never emails, connection strings, or secrets. Run the command from the backend directory so it uses that environment's `.env`, and double-check which database it points to before running it.

### Development counselor recovery

A counselor account created before the counselor approval workflow keeps its `COUNSELOR` role after migration but has no approved counselor profile, so it is not counselor-eligible. `provision:counselor` reports such an account as already provisioned and does not change it. Recover it only through the normal workflow, never by editing data directly:

1. After a separately approved migration step and a backup of the development volume, apply the full migration history (`npx prisma migrate deploy`), then run the standard seed (`npx prisma db seed`) so the `PLATFORM_ADMIN` role is defined.
2. Bootstrap the explicitly chosen Platform Admin with the command above.
3. Sign in as that Platform Admin.
4. Sign in as the existing counselor and submit a counselor application (`/counselor-application` in the web app, or `POST /counselor-applications`). This creates a `PENDING` profile and reuses the existing `COUNSELOR` assignment.
5. As the Platform Admin, review and approve it (`/admin/counselors`, or `POST /admin/counselors/:id/approve`).
6. Verify that `GET /auth/me` for the counselor reports `counselorEligible: true` and that the counselor dashboard loads.
7. Confirm that nothing was restored automatically: the counselor has no journal shares and no relationships it did not have before. Clients must reconnect and share entries explicitly.

The bootstrap requires a verified email, and no existing development account is verified. In development, enable [local email capture](#local-development-email-capture) and verify the chosen account through the normal verification flow before step 2; never set `emailVerifiedAt` by hand. Without a real provider, verification remains unavailable in production. Counselor application and approval themselves do not require a verified email.

## Organization lifecycle history

Platform Admins can review successful organization creation, suspension and reactivation events with `GET /admin/organizations/:organizationId/history`. The response contains the event ID, action, actor user ID, timestamp and recorded reason (when present), rather than arbitrary audit metadata. Repeated transitions to the current state return `409` and do not create another lifecycle event. Suspension leaves membership and relationship records intact but revokes organization-associated journal shares; reactivation does not restore those shares.

## Organization invitations

Current Platform Admins and effective Organization Admins in the named organization can manage invitations under `/organizations/:organizationId/invitations`: `POST` to create, `GET` to list, `GET /:invitationId` to inspect, and `POST /:invitationId/resend` or `/revoke`. A Platform Admin can still inspect or revoke while the organization is suspended. Pending invitations expire after seven days; resend rotates the secret without changing the deadline.

Accept using an authenticated `POST /organizations/invitations/accept` with a JSON `token`. The account must first prove ownership of its current email: authenticate, `POST /auth/email-verification/request` (the destination is read from the account), then `POST /auth/email-verification/confirm` with the separate challenge token. Challenges expire after 30 minutes; successful requests are limited to one per account per minute. Neither type of token belongs in an API URL or request logs. Registration, login and refresh otherwise behave as before. If an email-change flow is added later, it must clear `emailVerifiedAt` and invalidate the challenge in the same account update.

`POST /organizations/invitations/status` accepts a JSON `token` without authentication and returns only `{ "status": "..." }`: `PENDING`, `EXPIRED`, `REVOKED`, `ACCEPTED`, `DECLINED`, or `INVALID`. Unknown and malformed tokens return `INVALID`; a pending invitation in an unavailable organization also returns `INVALID`. This read does not change the invitation and is not an authorization to accept it. Status is tied to possession of the high-entropy invitation secret and reveals no account existence, identity, verification or membership information. Resending rotates the secret, so an older link becomes invalid. Acceptance always performs its own checks.

`POST /organizations/invitations/register` accepts `{ token, firstName, lastName, password }` and returns HTTP 202 with the same generic message regardless of whether the invited account already exists. It uses the invitation's email, creates only an unverified CLIENT account for an eligible pending client invitation when no account exists, and does not issue credentials. It never changes an existing account. The invitee must sign in with the invited email and request and complete the normal email-verification challenge before accepting. A counselor invitation requires an existing eligible counselor and does not create an account. Responses disclose neither account existence nor account details. The web invitation and verification pages keep link secrets in memory and remove URL fragments; after refreshing or leaving either page, reopen the corresponding email link.

Acceptance creates only an ordinary membership. An existing ACTIVE or SUSPENDED episode yields `409` without consuming the invitation or changing roles or permission. LEFT or REMOVED history is retained when a new episode is created. Counselor invitations only admit existing, verified and currently approved counselors.

No production mail provider is configured. To enable sending, implement `MailDelivery` for a transactional email provider, add it as a new `MAIL_DELIVERY` value in `createMailDelivery` and the configuration schema, and configure its credentials, verified sender/domain, and the web origin (`CORS_ORIGIN`). Render messages with the shared `renderMail` (`src/core/mail/mail-content.ts`) so subjects, bodies, and links stay identical across adapters; the verification and invitation services and their token rules do not change. Honor the cancellation deadline, add deployment-level abuse limits, suppress token-bearing message content in request/provider logs, and disable mail click tracking. The default (`MAIL_DELIVERY=none`) fails closed with HTTP `503`. Local capture (below) exists only for development and test. No API endpoint ever returns a token or link.

The database transaction commits only after the provider acknowledges submission. If submission fails or times out, creation rolls back and resend keeps the old token. Email and PostgreSQL cannot commit atomically: if delivery is acknowledged but PostgreSQL subsequently rolls back, the delivered new token is unusable. Provider acknowledgement is not proof of inbox delivery.

## Local development email capture

For development only, outgoing verification and invitation emails can be captured on this machine instead of being sent. Nothing leaves the machine; no account, SMTP server, or paid service is needed.

**Enable it.** In the git-ignored `.env`, set:

```bash
NODE_ENV=development
MAIL_DELIVERY=local
# Optional, default ./.local-mail (git-ignored):
# LOCAL_MAIL_DIR=.local-mail
```

Restart the API. Each message is written as a private file (directory `0700`, files `0600`) containing the recipient, subject, type, creation and expiry time, body, and actionable link. The link carries the token in its URL fragment (`#token=`), which browsers never send to servers. Messages are never logged, never returned by the API, and never stored in the database (the database keeps only token hashes). There is no HTTP route for reading them.

**Request and complete email verification.**

1. Sign in as the account and call `POST /auth/email-verification/request` with its access token (response `202 {"verified": false}`).
2. Read the newest captured message for that address:

   ```bash
   npm run mail:local -- latest --to <account-email> --purpose verification
   ```

   It prints the link, the token, and the exact `curl` request. The web app does not yet have a `/verify-email` page, so complete it through the API while signed in as that account: `POST /auth/email-verification/confirm` with the JSON body `{"token": "<token>"}`. The token is never placed in a URL. It works once and expires after 30 minutes; a new request is allowed after one minute.

**Inspect an invitation.** After an invitation is created, run `npm run mail:local -- latest --to <invitee-email> --purpose invitation`. Acceptance rules are unchanged: the invitee must be signed in with that verified email address and call `POST /organizations/invitations/accept` with the JSON token.

**List and clear.** `npm run mail:local -- list [--to <email>] [--purpose verification|invitation] [--limit <n>]` shows metadata only (no links). `npm run mail:local -- show <message-id>` shows one message in full. `npm run mail:local -- clear [--to <email>]` deletes captured message files only; verification challenges and invitations in the database are unchanged.

**Why it cannot be enabled in production.** `MAIL_DELIVERY=local` is accepted only when `NODE_ENV` is explicitly `development` or `test`, checked twice: configuration validation refuses it (including when `NODE_ENV` is unset, which otherwise defaults to `development`), and the delivery factory refuses it again. Either way the API refuses to start rather than falling back to another adapter. The `mail:local` command refuses to run unless `NODE_ENV` is `development` or `test` and capture is enabled. Without a real provider, production keeps failing closed with `503`. Deployments must still set `NODE_ENV=production` explicitly.

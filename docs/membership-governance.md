# Organization membership governance API

All routes require a bearer token for an active, non-deleted account. Platform
Admin means a current `PLATFORM_ADMIN` assignment; neither legacy `ADMIN` nor
organization permission qualifies. Platform Admin does not need membership.
For scoped management, an Org Admin must hold an accepted, active `ORG_ADMIN`
episode in the requested organization and cannot suspend/remove an `ORG_ADMIN`
episode. All mutations require an active, non-deleted organization.

`org`, `episode`, and body IDs are UUIDs. `episode` identifies the membership,
not the user. `expectedRevision` is a JSON integer from 1 to 2147483647, read
from the episode being confirmed. All listed body fields are required. Unknown
properties are rejected. Reasons are trimmed (JavaScript `String.prototype.trim`)
and then must be 1-500 Unicode code points of single-line plain text; angle
brackets, control characters and U+2028/U+2029 are rejected. Length counts code
points, not UTF-16 units or grapheme clusters: an emoji outside the BMP counts
as one, while a combining mark, variation selector or ZWJ counts separately.
The frontend applies the same rule to the same trimmed string.
Do not put emails, secrets, diary content, or grant identifiers in reasons.

| Route                                                             | Request and preconditions                                                                                                                                                                                  | Result and side effects                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /admin/organizations/:org/memberships`                      | Platform Admin; `{ userId, reason }`. Existing target must be active, non-deleted and email-verified. No current `ACTIVE` or `SUSPENDED` episode.                                                          | `201 Membership`. Creates an accepted `ACTIVE`/`MEMBER` episode at revision 1 and `ORGANIZATION_MEMBERSHIP_CREATED`. Does not create roles, relationships or grants, or modify invitations.                                                                                                                                                                                                       |
| `PATCH /admin/organizations/:org/memberships/:episode/permission` | Platform Admin; `{ permission, reason, expectedRevision }`. `permission` is `MEMBER` or `ORG_ADMIN`. Episode must be accepted and active; `ORG_ADMIN` also requires an active, non-deleted target account. | `200 DirectoryMembership`. A change increments revision on the same episode and records `ORGANIZATION_ADMIN_ASSIGNED` or `ORGANIZATION_ADMIN_REVOKED`. A same-value request that passes authority, episode, revision and accepted/active checks returns the episode unchanged: no revision, audit, account check, staffing check, relationship or grant change. No relationship or grant changes. |
| `GET /admin/organizations/:org/memberships/:episode/history`      | Platform Admin; no body. Episode must belong to the organization. Active organization not required; works for suspended organizations.                                                                     | `200 HistoryEvent[]`, newest first (`createdAt DESC, id DESC`). Records `ORGANIZATION_MEMBERSHIP_HISTORY_VIEWED` in the read transaction; the current read's event is not part of its own response. No revision or grant changes.                                                                                                                                                                 |
| `POST /organizations/:org/memberships/me/leave`                   | Own accepted, active episode only; `{ membershipId, expectedRevision }`. Both must match the caller's current eligible episode. No Platform Admin bypass.                                                  | `200 Membership` in `LEFT`, sets `leftAt`, increments revision, and records `ORGANIZATION_MEMBERSHIP_LEFT`. Revokes affected scoped relationships and grants.                                                                                                                                                                                                                                     |
| `POST /organizations/:org/memberships/:episode/suspend`           | Platform Admin or scoped Org Admin as above; `{ reason, expectedRevision }`. Target `ACTIVE`.                                                                                                              | `200 Membership` in `SUSPENDED`, increments revision, records `ORGANIZATION_MEMBERSHIP_SUSPENDED`, and revokes affected scoped relationships and grants.                                                                                                                                                                                                                                          |
| `POST /organizations/:org/memberships/:episode/remove`            | Same authority and body as suspend. Target `ACTIVE` or `SUSPENDED`.                                                                                                                                        | `200 Membership` in `REMOVED`, sets `removedAt`, increments revision, records `ORGANIZATION_MEMBERSHIP_REMOVED`, and revokes affected scoped relationships and grants.                                                                                                                                                                                                                            |

`Membership`: `id`, `organizationId`, `userId`, `status`, `permission`,
`revision`, nullable `acceptedAt`, `leftAt`, `removedAt`, and `joinedAt`,
`createdAt`, `updatedAt`. Dates serialize as strings. `DirectoryMembership` adds
`user: { firstName, lastName, username }` (nullable username). Revision is also
returned by the roster, roster detail, and own-memberships discovery. Existing
episodes start at revision 1 after migration. The partial current-pair index
is unchanged. Rejoining after `LEFT`/`REMOVED` creates a new episode, not a new
revision of the old one. A suspended episode must first be removed.

`HistoryEvent`: `id`, `actorUserId`, `targetId` (episode ID), `organizationId`,
`action`, `result`, nullable JSON `metadata`, and `createdAt`. Treat metadata as
untrusted text; display only fields recognized for the action. Events contain no
copied account, journal, or grant records. Legacy events need not contain newer
metadata fields. Audit writes are transactional, not storage-level immutable.

## Errors and retry

- `400`: invalid UUID, reason, revision, or request body, including a missing
  required precondition. `401`: invalid credentials or unusable caller account.
- `403`: insufficient authority, suspended organization on a mutation, or no
  eligible self-leave episode. `404`: missing/deleted mutation organization,
  missing or mismatched target episode on an episode route, or unusable/missing
  admission target account. History uses the same non-disclosing `404` for a
  missing or mismatched episode and does not require an active organization.
- Membership conflicts return HTTP `409` and `{ statusCode: 409, code, message }`:

| Code                            | Meaning                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `MEMBERSHIP_STALE`              | Revision mismatch or a different current self-leave episode. Refetch and obtain a new confirmation; never replay automatically. |
| `MEMBERSHIP_INVALID_TRANSITION` | Fresh episode has an incompatible status or is not accepted for a permission change.                                            |
| `LAST_EFFECTIVE_ORG_ADMIN`      | Routine leave, suspend, remove, or demotion would eliminate the last effective Org Admin. Assign a replacement first.           |
| `MEMBERSHIP_ALREADY_CURRENT`    | Existing active or suspended episode prevents admission.                                                                        |
| `MEMBERSHIP_EMAIL_UNVERIFIED`   | Admission target is active but has no verified email.                                                                           |
| `MEMBERSHIP_ACCOUNT_UNUSABLE`   | Permission request for `ORG_ADMIN` targets an unusable account. Demotion remains available.                                     |

## Staffing locks and account exceptions

Membership writes lock the organization before checking authorization, revision,
and staffing. Admission and promotion then lock the target account. The
routine staffing check counts accepted `ACTIVE` `ORG_ADMIN` episodes with
active, non-deleted accounts in the active organization. Bootstrap and recovery
from zero admins remain possible; suspended organizations are paused.

Internal account suspension and soft deletion lock all organizations with a
potentially effective admin episode for the account in bytewise ID order,
then lock the account. They re-read scope and restart the transaction if a
promotion added another organization while they waited. They never acquire a
new organization lock while holding the account lock. Including suspended
organizations in lock acquisition prevents a concurrent reactivation from
escaping the check. The operation does not refuse emergency action for staffing
reasons. It revokes refresh tokens and records
`ORGANIZATION_ADMIN_ACCOUNT_INEFFECTIVE` for each affected effective episode in
the same transaction, with `cause`, `revision`, and `lastEffectiveAdmin`.
There is no public account administration or restoration endpoint here.

## Account state and journal grants

| Account state                          | Journal grants                                                    |
| -------------------------------------- | ----------------------------------------------------------------- |
| `ACTIVE`                               | Usable only when every other authorization condition is satisfied |
| `SUSPENDED`                            | Retained, but unusable while suspended                            |
| `INACTIVE` (deactivated)               | Retained, but unusable while inactive                             |
| Soft-deleted (`deletedAt` is non-null) | Permanently revoked                                               |

Suspended and inactive accounts are excluded by query-time eligibility checks
on both the journal owner and the counselor; their grant rows are not changed.
There is no deactivation service; `INACTIVE` is honored wherever accounts are
read.

Soft deletion, in the same transaction that sets `deletedAt`, locks every care
relationship in which the account is the client or the counselor (bytewise ID
order, after the organization and account locks above) and deletes every
journal grant on those relationships and on journals the account owns. This
covers grants on the account's own journals and grants it received as a
counselor, across independent and organization relationships. Journals, their
content and ownership, relationship rows and their status, memberships, and
audit history are preserved. If any step fails, neither the deletion nor the
revocation is committed. Share writers re-check client and counselor
eligibility after acquiring relationship locks, so a write waiting on one of
these locks observes the deletion.

Membership ending and organization suspension revoke their scoped grants.
Rejoin, organization reactivation, and any future account restoration do not
recreate deleted grants. Account restoration is not implemented. Organization
permission never grants diary access.

Stage 4.3c must send the required bodies and consume conflict codes before
switching existing frontend membership write flows to this backend. Do not
deploy the old body-less leave or reason-only suspend/remove clients against
this contract expecting writes to succeed.

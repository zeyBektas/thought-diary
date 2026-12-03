import { PrismaService } from '@/core/prisma/prisma.service';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MembershipStatus,
  OrganizationPermission,
  OrganizationStatus,
  Prisma,
} from '@prisma/client';
import type {
  CreateOrganizationDto,
  CreateOrganizationMembershipDto,
  LeaveOrganizationMembershipDto,
  MembershipLifecycleDto,
  UpdateOrganizationPermissionDto,
} from './dto/organization.dto';
import {
  effectiveOrgAdmin,
  isCurrentPlatformAdmin,
  lockMembershipAccount,
  lockOrganization,
  requireActiveOrganization,
  requireActiveOrganizationMember,
} from './organization-context';
import { revokeOrganizationGrants } from './organization-revocation';

const organizationSelect = {
  id: true,
  name: true,
  description: true,
  website: true,
  logoUrl: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrganizationSelect;

const organizationAdminSelect = {
  ...organizationSelect,
  suspendedAt: true,
  suspendedById: true,
  suspensionReason: true,
  reactivatedAt: true,
} satisfies Prisma.OrganizationSelect;

const membershipSelect = {
  id: true,
  organizationId: true,
  userId: true,
  status: true,
  permission: true,
  revision: true,
  acceptedAt: true,
  joinedAt: true,
  leftAt: true,
  removedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrganizationMembershipSelect;

const membershipDirectorySelect = {
  ...membershipSelect,
  user: { select: { firstName: true, lastName: true, username: true } },
} satisfies Prisma.OrganizationMembershipSelect;

const membershipOrder = [
  { joinedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.OrganizationMembershipOrderByWithRelationInput[];

const membershipActions = {
  SUSPENDED: 'ORGANIZATION_MEMBERSHIP_SUSPENDED',
  LEFT: 'ORGANIZATION_MEMBERSHIP_LEFT',
  REMOVED: 'ORGANIZATION_MEMBERSHIP_REMOVED',
} as const;

type MembershipEndStatus = keyof typeof membershipActions;

function membershipConflict(code: string, message: string): never {
  throw new ConflictException({ statusCode: 409, code, message });
}

function requireRevision(actual: number, expected: number) {
  if (actual !== expected)
    membershipConflict(
      'MEMBERSHIP_STALE',
      'The confirmed membership has changed',
    );
}

function isUniqueConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

@Injectable()
export class OrganizationsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(actorId: string, dto: CreateOrganizationDto) {
    try {
      return await this.transaction(async (tx) => {
        await this.requirePlatformAdmin(tx, actorId);
        const organization = await tx.organization.create({
          data: {
            name: dto.name,
            description: dto.description,
            website: dto.website,
            logoUrl: dto.logoUrl,
          },
          select: organizationAdminSelect,
        });
        await this.audit(tx, actorId, organization.id, 'ORGANIZATION_CREATED', {
          to: organization.status,
        });
        return organization;
      });
    } catch (error) {
      if (isUniqueConflict(error))
        throw new ConflictException('Organization name is already in use');
      throw error;
    }
  }

  listForPlatformAdmin() {
    return this.prisma.organization.findMany({
      where: { deletedAt: null },
      select: organizationAdminSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  async getForPlatformAdmin(organizationId: string) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId, deletedAt: null },
      select: organizationAdminSelect,
    });
    if (!organization) throw new NotFoundException('Organization not found');
    return organization;
  }

  organizationHistory(actorId: string, organizationId: string) {
    return this.transaction(async (tx) => {
      await this.requirePlatformAdmin(tx, actorId);
      const organization = await tx.organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        select: { id: true },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      const events = await tx.auditLog.findMany({
        where: {
          organizationId,
          targetId: organizationId,
          targetType: 'ORGANIZATION',
          action: {
            in: [
              'ORGANIZATION_CREATED',
              'ORGANIZATION_SUSPENDED',
              'ORGANIZATION_REACTIVATED',
            ],
          },
          result: 'SUCCESS',
        },
        select: {
          id: true,
          actorUserId: true,
          action: true,
          createdAt: true,
          metadata: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      return events.map(({ metadata, ...event }) => ({
        ...event,
        reason:
          metadata &&
          typeof metadata === 'object' &&
          !Array.isArray(metadata) &&
          typeof metadata.reason === 'string'
            ? metadata.reason
            : null,
      }));
    });
  }

  async setStatus(
    actorId: string,
    organizationId: string,
    status: OrganizationStatus,
    reason: string,
  ) {
    return this.transaction(async (tx) => {
      const organization = await lockOrganization(
        tx,
        organizationId,
        'exclusive',
      );
      await this.requirePlatformAdmin(tx, actorId);
      if (organization.status === status)
        throw new ConflictException('Organization already has this status');

      const suspending = status === OrganizationStatus.SUSPENDED;
      const now = new Date();
      const updated = await tx.organization.update({
        where: { id: organizationId },
        data: suspending
          ? {
              status,
              suspendedAt: now,
              suspendedById: actorId,
              suspensionReason: reason,
            }
          : { status, reactivatedAt: now },
        select: organizationAdminSelect,
      });
      const revocations = suspending
        ? await revokeOrganizationGrants(tx, organizationId)
        : {};
      await this.audit(
        tx,
        actorId,
        organizationId,
        suspending ? 'ORGANIZATION_SUSPENDED' : 'ORGANIZATION_REACTIVATED',
        { from: organization.status, to: status, reason, ...revocations },
      );
      return updated;
    });
  }

  ownMemberships(userId: string) {
    return this.prisma.organizationMembership.findMany({
      where: { userId },
      select: {
        ...membershipSelect,
        organization: {
          select: { id: true, name: true, status: true, deletedAt: true },
        },
      },
      orderBy: membershipOrder,
    });
  }

  getForMember(actorId: string, organizationId: string) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'shared');
      await requireActiveOrganizationMember(tx, organizationId, actorId);
      return tx.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: organizationSelect,
      });
    });
  }

  listMemberships(actorId: string, organizationId: string) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'shared');
      await this.requireMembershipManager(tx, organizationId, actorId);
      return tx.organizationMembership.findMany({
        where: { organizationId },
        select: membershipDirectorySelect,
        orderBy: membershipOrder,
      });
    });
  }

  getMembership(actorId: string, organizationId: string, membershipId: string) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'shared');
      await this.requireMembershipManager(tx, organizationId, actorId);
      return this.findMembership(tx, organizationId, membershipId);
    });
  }

  async createMembership(
    actorId: string,
    organizationId: string,
    { userId, reason }: CreateOrganizationMembershipDto,
  ) {
    try {
      return await this.transaction(async (tx) => {
        await this.lockActiveOrganization(tx, organizationId, 'exclusive');
        await this.requirePlatformAdmin(tx, actorId);
        const target = await lockMembershipAccount(tx, userId);
        if (!target || target.status !== 'ACTIVE' || target.deletedAt)
          throw new NotFoundException('Active user not found');
        if (!target.emailVerifiedAt)
          membershipConflict(
            'MEMBERSHIP_EMAIL_UNVERIFIED',
            'A verified email is required',
          );

        // Stage 4 admissions are explicitly accepted by the Platform Admin.
        const now = new Date();
        const membership = await tx.organizationMembership.create({
          data: {
            organizationId,
            userId,
            addedById: actorId,
            joinedAt: now,
            acceptedAt: now,
            status: MembershipStatus.ACTIVE,
            permission: OrganizationPermission.MEMBER,
          },
          select: membershipSelect,
        });
        await this.audit(
          tx,
          actorId,
          organizationId,
          'ORGANIZATION_MEMBERSHIP_CREATED',
          {
            from: null,
            to: membership.status,
            permission: membership.permission,
            reason,
            revision: membership.revision,
            authority: 'PLATFORM_ADMIN',
          },
          membership.id,
        );
        return membership;
      });
    } catch (error) {
      if (isUniqueConflict(error))
        membershipConflict(
          'MEMBERSHIP_ALREADY_CURRENT',
          'A current membership already exists',
        );
      throw error;
    }
  }

  changeMembershipPermission(
    actorId: string,
    organizationId: string,
    membershipId: string,
    { permission, reason, expectedRevision }: UpdateOrganizationPermissionDto,
  ) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'exclusive');
      await this.requirePlatformAdmin(tx, actorId);
      const membership = await this.findMembership(
        tx,
        organizationId,
        membershipId,
      );
      // Order: authority, episode identity, revision and episode state apply to
      // every request; a same-value request then returns unchanged (no revision,
      // audit, relationship or grant change) before change-only checks run.
      requireRevision(membership.revision, expectedRevision);
      if (
        membership.status !== MembershipStatus.ACTIVE ||
        !membership.acceptedAt
      )
        membershipConflict(
          'MEMBERSHIP_INVALID_TRANSITION',
          'An accepted active membership is required',
        );
      if (membership.permission === permission) return membership;
      if (permission === OrganizationPermission.ORG_ADMIN) {
        const target = await lockMembershipAccount(tx, membership.userId);
        if (!target || target.status !== 'ACTIVE' || target.deletedAt)
          membershipConflict(
            'MEMBERSHIP_ACCOUNT_UNUSABLE',
            'An active account is required to assign Organization Admin',
          );
      }
      if (permission === OrganizationPermission.MEMBER)
        await this.requireAdminReplacement(tx, organizationId, membership.id);

      const updated = await tx.organizationMembership.update({
        where: { id: membership.id },
        data: { permission, revision: { increment: 1 } },
        select: membershipDirectorySelect,
      });
      await this.audit(
        tx,
        actorId,
        organizationId,
        permission === OrganizationPermission.ORG_ADMIN
          ? 'ORGANIZATION_ADMIN_ASSIGNED'
          : 'ORGANIZATION_ADMIN_REVOKED',
        {
          from: membership.permission,
          to: permission,
          reason,
          revision: updated.revision,
          authority: 'PLATFORM_ADMIN',
        },
        membership.id,
      );
      return updated;
    });
  }

  membershipHistory(
    actorId: string,
    organizationId: string,
    membershipId: string,
  ) {
    return this.transaction(async (tx) => {
      await this.requirePlatformAdmin(tx, actorId);
      await this.findMembership(tx, organizationId, membershipId);
      const history = await tx.auditLog.findMany({
        where: {
          organizationId,
          targetId: membershipId,
          targetType: 'ORGANIZATION_MEMBERSHIP',
        },
        select: {
          id: true,
          actorUserId: true,
          action: true,
          targetId: true,
          organizationId: true,
          result: true,
          metadata: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      await this.audit(
        tx,
        actorId,
        organizationId,
        'ORGANIZATION_MEMBERSHIP_HISTORY_VIEWED',
        { authority: 'PLATFORM_ADMIN' },
        membershipId,
      );
      return history;
    });
  }

  manageMembership(
    actorId: string,
    organizationId: string,
    membershipId: string,
    status: Exclude<MembershipEndStatus, 'LEFT'>,
    { reason, expectedRevision }: MembershipLifecycleDto,
  ) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'exclusive');
      const platformAdmin = await this.requireMembershipManager(
        tx,
        organizationId,
        actorId,
      );
      const membership = await this.findMembership(
        tx,
        organizationId,
        membershipId,
      );
      if (
        !platformAdmin &&
        membership.permission === OrganizationPermission.ORG_ADMIN
      )
        throw new ForbiddenException(
          'Only Platform Admins can manage an Organization Admin membership',
        );
      requireRevision(membership.revision, expectedRevision);
      const isCurrent =
        membership.status === MembershipStatus.ACTIVE ||
        (status === MembershipStatus.REMOVED &&
          membership.status === MembershipStatus.SUSPENDED);
      if (!isCurrent)
        membershipConflict(
          'MEMBERSHIP_INVALID_TRANSITION',
          'Membership cannot make this transition',
        );

      return this.endMembership(
        tx,
        actorId,
        membership,
        status,
        platformAdmin ? 'PLATFORM_ADMIN' : 'ORG_ADMIN',
        reason,
      );
    });
  }

  leave(
    actorId: string,
    organizationId: string,
    { membershipId, expectedRevision }: LeaveOrganizationMembershipDto,
  ) {
    return this.transaction(async (tx) => {
      await this.lockActiveOrganization(tx, organizationId, 'exclusive');
      const { id } = await requireActiveOrganizationMember(
        tx,
        organizationId,
        actorId,
      );
      if (id !== membershipId.toLowerCase())
        membershipConflict(
          'MEMBERSHIP_STALE',
          'The confirmed membership has changed',
        );
      const membership = await this.findMembership(tx, organizationId, id);
      requireRevision(membership.revision, expectedRevision);
      return this.endMembership(
        tx,
        actorId,
        membership,
        MembershipStatus.LEFT,
        'SELF',
      );
    });
  }

  private async endMembership(
    tx: Prisma.TransactionClient,
    actorId: string,
    membership: {
      id: string;
      organizationId: string;
      userId: string;
      status: MembershipStatus;
    },
    status: MembershipEndStatus,
    authority: 'SELF' | 'PLATFORM_ADMIN' | 'ORG_ADMIN',
    reason?: string,
  ) {
    await this.requireAdminReplacement(
      tx,
      membership.organizationId,
      membership.id,
    );
    const now = new Date();
    const updated = await tx.organizationMembership.update({
      where: { id: membership.id },
      data: {
        status,
        revision: { increment: 1 },
        ...(status === MembershipStatus.LEFT ? { leftAt: now } : {}),
        ...(status === MembershipStatus.REMOVED ? { removedAt: now } : {}),
      },
      select: membershipSelect,
    });
    const revocations = await revokeOrganizationGrants(
      tx,
      membership.organizationId,
      membership.userId,
    );
    await this.audit(
      tx,
      actorId,
      membership.organizationId,
      membershipActions[status],
      {
        from: membership.status,
        to: status,
        revision: updated.revision,
        authority,
        ...(reason && { reason }),
        ...revocations,
      },
      membership.id,
    );
    return updated;
  }

  private async requireAdminReplacement(
    tx: Prisma.TransactionClient,
    organizationId: string,
    membershipId: string,
  ) {
    // The organization lock also serializes account-driven losses for effective admins.
    const admins = await tx.organizationMembership.findMany({
      where: { ...effectiveOrgAdmin, organizationId },
      select: { id: true },
      take: 2,
    });
    if (admins.length === 1 && admins[0].id === membershipId)
      membershipConflict(
        'LAST_EFFECTIVE_ORG_ADMIN',
        'Assign another effective Organization Admin first',
      );
  }

  private async findMembership(
    db: Pick<Prisma.TransactionClient, 'organizationMembership'>,
    organizationId: string,
    id: string,
  ) {
    const member = await db.organizationMembership.findUnique({
      where: { id, organizationId },
      select: membershipDirectorySelect,
    });
    if (!member)
      throw new NotFoundException('Organization membership not found');
    return member;
  }

  private async lockActiveOrganization(
    tx: Prisma.TransactionClient,
    organizationId: string,
    mode: 'shared' | 'exclusive',
  ) {
    const organization = await lockOrganization(tx, organizationId, mode);
    requireActiveOrganization(organization);
  }

  private async requireMembershipManager(
    tx: Prisma.TransactionClient,
    organizationId: string,
    actorId: string,
  ) {
    const platformAdmin = await isCurrentPlatformAdmin(tx, actorId);
    if (!platformAdmin)
      await requireActiveOrganizationMember(
        tx,
        organizationId,
        actorId,
        OrganizationPermission.ORG_ADMIN,
      );
    return platformAdmin;
  }

  private async requirePlatformAdmin(
    tx: Prisma.TransactionClient,
    userId: string,
  ) {
    if (!(await isCurrentPlatformAdmin(tx, userId)))
      throw new ForbiddenException('Platform Admin role required');
  }

  private audit(
    tx: Prisma.TransactionClient,
    actorUserId: string,
    organizationId: string,
    action: string,
    metadata: Prisma.InputJsonObject,
    membershipId?: string,
  ) {
    return tx.auditLog.create({
      data: {
        actorUserId,
        organizationId,
        action,
        targetId: membershipId ?? organizationId,
        targetType: membershipId ? 'ORGANIZATION_MEMBERSHIP' : 'ORGANIZATION',
        result: 'SUCCESS',
        metadata,
      },
    });
  }

  private transaction<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.prisma.$transaction(operation, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  }
}

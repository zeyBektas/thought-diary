import { ConflictException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '@/core/prisma/prisma.service';
import { OrganizationsService } from './organizations.service';

type Account = { status: string; deletedAt: Date | null } | undefined;

describe('OrganizationsService permission changes', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const membershipId = '00000000-0000-4000-8000-000000000002';
  let account: Account;
  let platformAdmin: boolean;
  const membership = (permission: 'MEMBER' | 'ORG_ADMIN') => ({
    id: membershipId,
    organizationId,
    userId: '00000000-0000-4000-8000-000000000003',
    status: 'ACTIVE',
    permission,
    revision: 4,
    acceptedAt: new Date(),
  });
  const tx = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('').includes('FROM users')
          ? [account].filter(Boolean)
          : [{ id: organizationId, status: 'ACTIVE', deletedAt: null }],
      ),
    ),
    user: {
      findFirst: jest.fn(() => (platformAdmin ? { id: 'admin' } : null)),
    },
    organizationMembership: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    auditLog: { create: jest.fn() },
    journalShare: { deleteMany: jest.fn() },
    careRelationship: { updateMany: jest.fn() },
  };
  const service = new OrganizationsService({
    $transaction: (operation: (client: typeof tx) => unknown) => operation(tx),
  } as unknown as PrismaService);
  const change = (permission: 'MEMBER' | 'ORG_ADMIN', expectedRevision = 4) =>
    service.changeMembershipPermission('admin', organizationId, membershipId, {
      permission,
      reason: 'Synthetic reason',
      expectedRevision,
    });
  const accountLocked = () =>
    tx.$queryRaw.mock.calls.some(([strings]) =>
      strings.join('').includes('FROM users'),
    );
  const expectNoWrites = () => {
    expect(tx.organizationMembership.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.journalShare.deleteMany).not.toHaveBeenCalled();
    expect(tx.careRelationship.updateMany).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    account = { status: 'ACTIVE', deletedAt: null };
    platformAdmin = true;
  });

  it.each([
    ['MEMBER', { status: 'ACTIVE', deletedAt: null }],
    ['ORG_ADMIN', { status: 'ACTIVE', deletedAt: null }],
    ['ORG_ADMIN', { status: 'SUSPENDED', deletedAt: null }],
    ['ORG_ADMIN', { status: 'ACTIVE', deletedAt: new Date() }],
  ] as const)(
    'returns a same-value %s request unchanged (account %o)',
    async (permission, target) => {
      account = target;
      const current = membership(permission);
      tx.organizationMembership.findUnique.mockResolvedValue(current);
      await expect(change(permission)).resolves.toBe(current);
      expect(accountLocked()).toBe(false);
      expectNoWrites();
    },
  );

  it('reports a stale revision before the same-value no-op', async () => {
    tx.organizationMembership.findUnique.mockResolvedValue(
      membership('ORG_ADMIN'),
    );
    await expect(change('ORG_ADMIN', 3)).rejects.toMatchObject({
      response: { code: 'MEMBERSHIP_STALE' },
    });
    expectNoWrites();
  });

  it('requires Platform Admin before reading the episode, even for a same-value request', async () => {
    platformAdmin = false;
    tx.organizationMembership.findUnique.mockResolvedValue(
      membership('ORG_ADMIN'),
    );
    await expect(change('ORG_ADMIN')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(tx.organizationMembership.findUnique).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('rejects an actual promotion of an unusable account', async () => {
    account = { status: 'SUSPENDED', deletedAt: null };
    tx.organizationMembership.findUnique.mockResolvedValue(
      membership('MEMBER'),
    );
    const result = change('ORG_ADMIN');
    await expect(result).rejects.toBeInstanceOf(ConflictException);
    await expect(change('ORG_ADMIN')).rejects.toMatchObject({
      response: { code: 'MEMBERSHIP_ACCOUNT_UNUSABLE' },
    });
    expectNoWrites();
  });

  it('allows an actual demotion of an unusable account without an account check', async () => {
    account = { status: 'SUSPENDED', deletedAt: null };
    tx.organizationMembership.findUnique.mockResolvedValue(
      membership('ORG_ADMIN'),
    );
    const updated = { ...membership('MEMBER'), revision: 5 };
    tx.organizationMembership.update.mockResolvedValue(updated);
    await expect(change('MEMBER')).resolves.toBe(updated);
    expect(accountLocked()).toBe(false);
    expect(tx.organizationMembership.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { permission: 'MEMBER', revision: { increment: 1 } },
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });
});

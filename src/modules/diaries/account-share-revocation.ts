import type { Prisma } from '@prisma/client';

// Permanently removes every journal grant involving an account being
// soft-deleted, in both directions: grants on journals the account owns (as the
// client of the relationship) and grants the account receives as a counselor.
// Journals, relationships and audit history are left in place.
//
// The caller holds the account row lock. Relationship rows are locked in the
// same bytewise order used by diary sharing and the other revocation helpers,
// and no journal lock is taken afterwards. A concurrent share writer that was
// waiting on one of these relationship locks re-checks client and counselor
// eligibility after acquiring it, so it observes the committed deletion.
export async function revokeAccountGrants(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<number> {
  await tx.$queryRaw`
    SELECT id FROM care_relationships
    WHERE "clientId" = ${userId} OR "counselorId" = ${userId}
    ORDER BY id COLLATE "C" FOR UPDATE
  `;
  const { count } = await tx.journalShare.deleteMany({
    where: {
      OR: [
        { relationship: { clientId: userId } },
        { relationship: { counselorId: userId } },
        // Sharing requires the relationship client to own the journal; this
        // also covers any grant on an owned journal if that invariant drifted.
        { journal: { userId } },
      ],
    },
  });
  return count;
}

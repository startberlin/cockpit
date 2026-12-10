import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { cache } from "react";
import type { UserStatus } from "@/db/schema/auth";
import {
  ACTIVE_TENURE_STATUSES,
  type LegalMembershipStatus,
  LIVE_TENURE_STATUSES,
  legalMembership,
} from "@/db/schema/legal-membership";
import { nanoid } from "@/lib/id";
import db from ".";
import { user } from "./schema/auth";

// Serialize profile proposals, personal submissions and departures in profile-first order.
export async function lockMembershipUser(
  tx: Pick<typeof db, "select">,
  userId: string,
) {
  const [person] = await tx
    .select()
    .from(user)
    .where(eq(user.id, userId))
    .for("no key update");
  return person ?? null;
}

// Per-request deduplication only — not a persistent cache
export const getActiveLegalMembership = cache(
  async (
    userId: string,
  ): Promise<{ id: string; status: LegalMembershipStatus } | null> => {
    const row = await db.query.legalMembership.findFirst({
      where: and(
        eq(legalMembership.userId, userId),
        inArray(legalMembership.status, [...ACTIVE_TENURE_STATUSES]),
      ),
      orderBy: [
        asc(eq(legalMembership.status, "manual_followup")),
        desc(legalMembership.startedAt),
      ],
      columns: { id: true, status: true },
    });

    return row ?? null;
  },
);

// Only live tenures block a new proposal. Manual follow-up records remain
// visible through getActiveLegalMembership but must not mask a live tenure.
export async function findLiveLegalMembership(
  userId: string,
  executor: Pick<typeof db, "query"> = db,
) {
  const row = await executor.query.legalMembership.findFirst({
    where: and(
      eq(legalMembership.userId, userId),
      inArray(legalMembership.status, [...LIVE_TENURE_STATUSES]),
    ),
    columns: { id: true, status: true, inngestRunId: true },
  });

  return row ?? null;
}

export const getLiveLegalMembership = cache(findLiveLegalMembership);

export async function getReconfirmationDeliveryState(
  userId: string,
  legalMembershipId: string,
) {
  const tenure = await db.query.legalMembership.findFirst({
    where: and(
      eq(legalMembership.id, legalMembershipId),
      eq(legalMembership.userId, userId),
      isNull(legalMembership.boardResolutionHash),
    ),
    columns: { status: true, inngestRunId: true },
    with: {
      membershipApplication: { columns: { status: true, subjectUserId: true } },
    },
  });
  if (tenure?.status === "membership_reconfirmation_pending")
    return "awaiting_signature";
  if (
    tenure?.status === "processing" &&
    !tenure.inngestRunId &&
    tenure.membershipApplication?.status === "submitted" &&
    tenure.membershipApplication.subjectUserId === userId
  )
    return "awaiting_dispatch";
  return null;
}

export function newMembershipSessionId() {
  return `mps_${nanoid(16)}`;
}

export function requiresMembershipBilling(userStatus: UserStatus) {
  return userStatus === "member" || userStatus === "supporting_alumni";
}

export async function getUserByCustomerId(customerId: string) {
  return db.query.user.findFirst({
    where: eq(user.gocardlessCustomerId, customerId),
  });
}

export async function getMemberSinceDate(userId: string): Promise<Date | null> {
  // Priority 1: explicit memberSinceDate set on the user (e.g. via import or admin)
  const userRow = await db.query.user.findFirst({
    where: eq(user.id, userId),
    columns: { memberSinceDate: true, batchNumber: true },
    with: { batch: { columns: { startDate: true } } },
  });

  if (!userRow) return null;

  if (userRow.memberSinceDate) {
    return new Date(`${userRow.memberSinceDate}T00:00:00`);
  }

  // Priority 2: batch start date (reflects when the cohort actually joined)
  if (userRow.batch) {
    return new Date(`${userRow.batch.startDate}T00:00:00`);
  }

  // Priority 3: activatedAt from a non-imported legal membership
  const membership = await db.query.legalMembership.findFirst({
    where: and(
      eq(legalMembership.userId, userId),
      isNotNull(legalMembership.activatedAt),
      isNull(legalMembership.importedPaidThroughAt),
    ),
    orderBy: asc(legalMembership.activatedAt),
    columns: { activatedAt: true },
  });

  return membership?.activatedAt ?? null;
}

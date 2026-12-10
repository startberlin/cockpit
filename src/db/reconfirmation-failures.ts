import { and, count, eq, isNull, notExists, or, sql } from "drizzle-orm";
import db from "@/db";
import { lockMembershipUser } from "@/db/membership";
import { auditLog, legalMembership } from "@/db/schema";
import { writeAuditLog } from "@/lib/audit-log";
import { isActiveCockpitStatus } from "@/lib/user-status";

const failureEventType = "membership.reconfirmation_processing_failed";

function failureFor(userId: string, legalMembershipId: string, runId?: string) {
  const metadata = runId ? { legalMembershipId, runId } : { legalMembershipId };
  return and(
    eq(auditLog.subjectId, userId),
    eq(auditLog.eventType, failureEventType),
    sql`${auditLog.metadata} @> ${JSON.stringify(metadata)}::jsonb`,
  );
}

export async function getReconfirmationFailureCount(
  userId: string,
  legalMembershipId: string,
) {
  const [row] = await db
    .select({ total: count() })
    .from(auditLog)
    .where(failureFor(userId, legalMembershipId));
  return row.total;
}

// An unowned row also covers checkpoints created before this workflow stored its run ID.
export function reconfirmationRunCanOwn(
  userId: string,
  legalMembershipId: string,
  runId: string,
) {
  return and(
    or(
      isNull(legalMembership.inngestRunId),
      eq(legalMembership.inngestRunId, runId),
    ),
    notExists(
      db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(failureFor(userId, legalMembershipId, runId)),
    ),
  );
}

export async function releaseFailedReconfirmation(
  userId: string,
  legalMembershipId: string,
  runId: string,
) {
  await db.transaction(async (tx) => {
    const person = await lockMembershipUser(tx, userId);
    if (!person || !isActiveCockpitStatus(person.status)) return;
    const [released] = await tx
      .update(legalMembership)
      .set({ inngestRunId: null })
      .where(
        and(
          eq(legalMembership.id, legalMembershipId),
          eq(legalMembership.userId, userId),
          eq(legalMembership.status, "processing"),
          isNull(legalMembership.boardResolutionHash),
          eq(legalMembership.inngestRunId, runId),
        ),
      )
      .returning({ id: legalMembership.id });
    if (released)
      await writeAuditLog(
        {
          category: "membership",
          eventType: failureEventType,
          subject: { id: person.id, name: person.name },
          metadata: { legalMembershipId, runId },
        },
        tx,
      );
  });
}

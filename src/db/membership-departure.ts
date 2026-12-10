import { and, eq, inArray, sql } from "drizzle-orm";
import db from "@/db";
import { findLiveLegalMembership, lockMembershipUser } from "@/db/membership";
import {
  auditLog,
  legalMembership,
  membershipTransitionRequest,
  profileReinvitation,
  session,
  user,
} from "@/db/schema";
import { writeAuditLog } from "@/lib/audit-log";

type Departure = {
  userId: string;
  requestId: string;
  type: "cancellation" | "alumni_request";
  runId: string;
  decidedByUserId?: string | null;
};

// Before the effective transaction returned its result, Inngest checkpointed
// the tenure ID in the initial user snapshot. Keep those runs resumable.
export function legacyDepartureTenureId(snapshot: object): string | null {
  return "legalMembershipId" in snapshot &&
    typeof snapshot.legalMembershipId === "string"
    ? snapshot.legalMembershipId
    : null;
}

export async function getEffectiveDeparture(
  tx: Pick<typeof db, "query">,
  userId: string,
  requestId: string,
) {
  const prior = await tx.query.auditLog.findFirst({
    where: and(
      eq(auditLog.subjectId, userId),
      inArray(auditLog.eventType, [
        "membership.cancelled",
        "membership.transition_completed",
      ]),
      sql`${auditLog.metadata} @> ${JSON.stringify({ transitionRequestId: requestId })}::jsonb AND ${auditLog.metadata} ? 'runId'`,
    ),
    columns: { metadata: true },
  });
  return prior?.metadata;
}

export async function executeMembershipDeparture({
  userId,
  requestId,
  type,
  runId,
  decidedByUserId,
}: Departure) {
  return db.transaction(async (tx) => {
    const person = await lockMembershipUser(tx, userId);
    if (!person) throw new Error("Member profile missing.");
    const now = new Date();
    const [request] = await tx
      .select({
        reason: membershipTransitionRequest.reason,
        status: membershipTransitionRequest.status,
      })
      .from(membershipTransitionRequest)
      .where(
        and(
          eq(membershipTransitionRequest.id, requestId),
          eq(membershipTransitionRequest.userId, userId),
          eq(membershipTransitionRequest.type, type),
        ),
      )
      .for("update");
    if (!request) return { applied: false } as const;
    const eventType =
      type === "cancellation"
        ? "membership.cancelled"
        : "membership.transition_completed";
    const receipt = await getEffectiveDeparture(tx, userId, requestId);
    if (receipt) {
      if (receipt.runId !== runId) return { applied: false } as const;
      return {
        applied: true,
        legalMembershipId:
          typeof receipt.legalMembershipId === "string"
            ? receipt.legalMembershipId
            : null,
        hadLegalMembership: receipt.hadLegalMembership === true,
      } as const;
    }
    if (request.status !== "pending" && request.status !== "acknowledged")
      return { applied: false } as const;
    // Keep the request open for offboarding until its existing cleanup step marks it executed.
    await tx
      .update(membershipTransitionRequest)
      .set({
        status: "acknowledged",
        decidedAt: now,
        ...(type === "alumni_request" ? { decidedByUserId } : {}),
      })
      .where(eq(membershipTransitionRequest.id, requestId));

    const tenure = await findLiveLegalMembership(userId, tx);
    const hadLegalMembership =
      person.legalMembershipState === "active_member" ||
      tenure?.status === "active" ||
      tenure?.status === "processing";
    if (tenure) {
      await tx
        .update(legalMembership)
        .set({ status: "cancelled", endedAt: now })
        .where(eq(legalMembership.id, tenure.id));
    }
    await tx
      .update(user)
      .set({
        status: type === "cancellation" ? "cancelled" : "alumni",
        participationPausedAt: null,
        legalMembershipState: hadLegalMembership
          ? "former_member"
          : person.legalMembershipState,
      })
      .where(eq(user.id, userId));
    await tx
      .delete(profileReinvitation)
      .where(eq(profileReinvitation.userId, userId));
    await tx.delete(session).where(eq(session.userId, userId));

    const legalMembershipId = tenure?.id ?? null;
    await writeAuditLog(
      {
        category: "membership",
        eventType,
        subject: { id: userId, name: person.name },
        metadata: {
          transitionRequestId: requestId,
          runId,
          type,
          reason: request.reason,
          legalMembershipId,
          hadLegalMembership,
        },
        description:
          type === "alumni_request"
            ? "To alumni"
            : request.reason === "removed_by_board"
              ? "Removed by board"
              : "Self-requested",
      },
      tx,
    );
    return { applied: true, legalMembershipId, hadLegalMembership } as const;
  });
}

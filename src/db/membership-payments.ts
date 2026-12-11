import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { newId } from "@/lib/id";
import { unaccentSearch } from "@/lib/search";
import db from ".";
import { user } from "./schema/auth";
import { batch } from "./schema/batch";
import { legalMembership } from "./schema/legal-membership";
import type {
  MembershipPaymentCycle,
  MembershipPaymentCycleStatus,
} from "./schema/membership-payments";
import { membershipPayments } from "./schema/membership-payments";

export type { MembershipPaymentCycle };

const IN_FLIGHT_STATUSES: MembershipPaymentCycleStatus[] = [
  "proposed",
  "pending",
  "submitted",
];

const COVERED_STATUSES: MembershipPaymentCycleStatus[] = [
  "confirmed",
  "paid_out",
  "declined", // waived period — blocks re-proposal until the activation year expires
];

export const DEFAULT_HISTORY_STATUSES: MembershipPaymentCycleStatus[] = [
  "pending",
  "submitted",
  "confirmed",
  "paid_out",
  "failed",
  "cancelled",
  "charged_back",
];

export const ALL_HISTORY_STATUSES: MembershipPaymentCycleStatus[] = [
  ...DEFAULT_HISTORY_STATUSES,
  "declined",
];

function lastCoveredCycle(
  store: Pick<typeof db, "select">,
  userId: string | typeof user.id,
) {
  // A legacy import stores the last payment date on the old membership itself.
  const imported = store
    .select({
      paidOn: sql`max(${legalMembership.importedPaidThroughAt})::date`,
    })
    .from(legalMembership)
    .where(
      and(
        eq(legalMembership.userId, userId),
        eq(legalMembership.status, "cancelled"),
      ),
    );
  return store
    .select({
      startDate: sql<
        string | null
      >`greatest(max(${membershipPayments.activationDate}), ${imported})::text`.as(
        "coverage_start_date",
      ),
    })
    .from(membershipPayments)
    .where(
      and(
        eq(membershipPayments.userId, userId),
        inArray(membershipPayments.status, COVERED_STATUSES),
      ),
    )
    .as("last_covered_cycle");
}

export async function isMemberCovered(userId: string): Promise<boolean> {
  const today = new Date().toISOString().slice(0, 10);
  const coverage = lastCoveredCycle(db, userId);
  const [row] = await db
    .select({ start: coverage.startDate })
    .from(coverage)
    .where(
      sql`${coverage.startDate}::date + interval '1 year' > ${today}::date`,
    );
  return row !== undefined;
}

export async function hasInFlightPayment(
  userId: string,
  store: Pick<typeof db, "query"> = db,
): Promise<boolean> {
  const row = await store.query.membershipPayments.findFirst({
    where: and(
      eq(membershipPayments.userId, userId),
      inArray(membershipPayments.status, IN_FLIGHT_STATUSES),
    ),
    columns: { id: true },
  });
  return row !== undefined;
}

export async function createProposedPayment(
  userId: string,
  activationDate: string,
  tx?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<MembershipPaymentCycle> {
  const ops = tx ?? db;
  const [created] = await ops
    .insert(membershipPayments)
    .values({
      id: newId("membershipPaymentCycle"),
      userId,
      activationDate,
      status: "proposed",
      amount: 4000,
    })
    .onConflictDoNothing()
    .returning();

  if (!created) {
    // Unique constraint on in-flight rows: a row already exists → find and return it
    const existing = await ops
      .select()
      .from(membershipPayments)
      .where(
        and(
          eq(membershipPayments.userId, userId),
          inArray(membershipPayments.status, IN_FLIGHT_STATUSES),
        ),
      )
      .limit(1);
    if (!existing[0]) {
      throw new Error(
        `createProposedPayment: conflict but no in-flight row found for user ${userId}`,
      );
    }
    return existing[0];
  }

  return created;
}

export async function getLastActivationDate(
  userId: string,
): Promise<string | null> {
  const row = await db.query.membershipPayments.findFirst({
    where: eq(membershipPayments.userId, userId),
    orderBy: (t, { desc }) => [desc(t.activationDate)],
    columns: { activationDate: true },
  });
  return row?.activationDate ?? null;
}

export async function getPaymentById(
  id: string,
): Promise<MembershipPaymentCycle | undefined> {
  return db.query.membershipPayments.findFirst({
    where: eq(membershipPayments.id, id),
  });
}

export async function getClosedProposalNotice(id: string) {
  const payment = await getPaymentById(id);
  if (payment?.status === "declined")
    return "Finance already waived the fee for this membership year.";
  if (payment?.status === "cancelled" && payment.gocardlessPaymentId === null)
    return "Finance already cancelled this proposal without waiving the fee.";
  return null;
}

export async function advancePaymentStatus(
  id: string,
  from: MembershipPaymentCycleStatus | MembershipPaymentCycleStatus[],
  to: MembershipPaymentCycleStatus,
  extra?: Partial<
    Pick<MembershipPaymentCycle, "gocardlessPaymentId" | "declineReason">
  >,
): Promise<boolean> {
  const fromArray = Array.isArray(from) ? from : [from];
  const [updated] = await db
    .update(membershipPayments)
    .set({ status: to, ...extra })
    .where(
      and(
        eq(membershipPayments.id, id),
        inArray(membershipPayments.status, fromArray),
      ),
    )
    .returning({ id: membershipPayments.id });
  return updated !== undefined;
}

const userPaymentColumns = {
  id: membershipPayments.id,
  userId: membershipPayments.userId,
  status: membershipPayments.status,
  activationDate: membershipPayments.activationDate,
  amount: membershipPayments.amount,
  gocardlessPaymentId: membershipPayments.gocardlessPaymentId,
  declineReason: membershipPayments.declineReason,
  createdAt: membershipPayments.createdAt,
  updatedAt: membershipPayments.updatedAt,
  userName: sql<string>`${user.firstName} || ' ' || ${user.lastName}`,
  userEmail: user.email,
  gocardlessMandateId: user.gocardlessMandateId,
  gocardlessCustomerId: user.gocardlessCustomerId,
} as const;

export interface MembershipPaymentCycleWithUser extends MembershipPaymentCycle {
  userName: string;
  userEmail: string | null;
  gocardlessMandateId: string | null;
  gocardlessCustomerId: string | null;
}

export type ProposedPaymentWithUser = MembershipPaymentCycleWithUser & {
  canCancelProposal: boolean;
};

// The same predicate controls the Finance drawer and the locked write.
const cancellableFormerProposal = and(
  eq(membershipPayments.status, "proposed"),
  isNull(membershipPayments.gocardlessPaymentId),
  inArray(user.status, ["alumni", "cancelled"]),
  ne(user.legalMembershipState, "active_member"),
);

export async function cancelFormerPaymentProposal(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  id: string,
) {
  const [proposal] = await tx
    .select({
      userId: user.id,
      userName: user.name,
      activationDate: membershipPayments.activationDate,
      amount: membershipPayments.amount,
    })
    .from(user)
    .innerJoin(membershipPayments, eq(membershipPayments.userId, user.id))
    .where(and(eq(membershipPayments.id, id), cancellableFormerProposal))
    .for("update");
  if (!proposal) return null;

  await tx
    .update(membershipPayments)
    .set({ status: "cancelled" })
    .where(eq(membershipPayments.id, id));
  return proposal;
}

export async function getProposedPayments(opts?: {
  requireMandate?: boolean;
}): Promise<ProposedPaymentWithUser[]> {
  const today = new Date().toISOString().slice(0, 10);
  return db
    .select({
      ...userPaymentColumns,
      canCancelProposal: sql<boolean>`${cancellableFormerProposal}`,
    })
    .from(membershipPayments)
    .innerJoin(user, eq(user.id, membershipPayments.userId))
    .where(
      and(
        eq(membershipPayments.status, "proposed"),
        // Finance can resolve a former profile’s proposal even if it is not due yet.
        or(
          sql`${membershipPayments.activationDate}::date <= ${today}::date`,
          opts?.requireMandate
            ? undefined
            : inArray(user.status, ["alumni", "cancelled"]),
        ),
        // The finance digest only nudges about proposals it can actually act
        // on, so it excludes members without a GoCardless mandate — an
        // unfinished setup would otherwise generate a digest email every single
        // day. The payments page still lists them (with a "No mandate" badge).
        opts?.requireMandate ? isNotNull(user.gocardlessMandateId) : undefined,
      ),
    )
    .orderBy(membershipPayments.activationDate);
}

function sanitizeLikeTerm(value: string): string {
  // Strip ILIKE metacharacters — names and emails don't use % or _
  return value.trim().slice(0, 200).replace(/[%_]/g, "");
}

export async function getPaymentHistoryPage(
  page: number,
  pageSize: number,
  search?: string,
  statuses?: MembershipPaymentCycleStatus[],
): Promise<{ rows: MembershipPaymentCycleWithUser[]; total: number }> {
  const offset = (page - 1) * pageSize;
  const term = search ? sanitizeLikeTerm(search) : null;
  const effectiveStatuses =
    statuses && statuses.length > 0 ? statuses : DEFAULT_HISTORY_STATUSES;

  const searchFilter = term
    ? unaccentSearch(
        term,
        user.firstName,
        user.lastName,
        user.email,
        sql`${user.firstName} || ' ' || ${user.lastName}`,
      )
    : null;

  const whereClause = searchFilter
    ? and(inArray(membershipPayments.status, effectiveStatuses), searchFilter)
    : inArray(membershipPayments.status, effectiveStatuses);

  const [rows, [{ total }]] = await Promise.all([
    db
      .select(userPaymentColumns)
      .from(membershipPayments)
      .innerJoin(user, eq(user.id, membershipPayments.userId))
      .where(whereClause)
      .orderBy(membershipPayments.activationDate)
      .limit(pageSize)
      .offset(offset),
    db
      .select({ total: count() })
      .from(membershipPayments)
      .innerJoin(user, eq(user.id, membershipPayments.userId))
      .where(whereClause),
  ]);

  return { rows, total };
}

export interface PaymentStats {
  proposedCount: number;
  proposedAmount: number;
  inFlightCount: number;
  inFlightAmount: number;
  confirmedAmount: number;
  collectedAmount: number;
}

export async function getPaymentStats(): Promise<PaymentStats> {
  const oneYearAgo = new Date();
  oneYearAgo.setUTCFullYear(oneYearAgo.getUTCFullYear() - 1);
  const cutoff = oneYearAgo.toISOString().slice(0, 10);

  const rows = await db
    .select({
      status: membershipPayments.status,
      activationDate: membershipPayments.activationDate,
      amount: membershipPayments.amount,
    })
    .from(membershipPayments)
    .where(
      inArray(membershipPayments.status, [
        "proposed",
        "pending",
        "submitted",
        "confirmed",
        "paid_out",
      ]),
    );

  let proposedCount = 0;
  let proposedAmount = 0;
  let inFlightCount = 0;
  let inFlightAmount = 0;
  let confirmedAmount = 0;
  let collectedAmount = 0;

  const today = new Date().toISOString().slice(0, 10);
  for (const row of rows) {
    if (row.status === "proposed" && row.activationDate <= today) {
      proposedCount++;
      proposedAmount += row.amount;
    } else if (row.status === "pending" || row.status === "submitted") {
      inFlightCount++;
      inFlightAmount += row.amount;
    } else if (row.status === "confirmed") {
      confirmedAmount += row.amount;
    } else if (row.status === "paid_out" && row.activationDate >= cutoff) {
      collectedAmount += row.amount;
    }
  }

  return {
    proposedCount,
    proposedAmount,
    inFlightCount,
    inFlightAmount,
    confirmedAmount,
    collectedAmount,
  };
}

type ProposalCandidate = {
  id: string;
  gocardlessMandateId: string;
  lastActivationDate: string | null;
  batchStartDate: string | null;
  returnAdmissionDate: string | null;
};

export async function getMembersNeedingProposal(
  store: Pick<typeof db, "select"> = db,
  selectedIds?: string[],
): Promise<ProposalCandidate[]> {
  const today = new Date().toISOString().slice(0, 10);
  const coverage = lastCoveredCycle(store, user.id);
  const restoredProfile = sql`EXISTS (SELECT 1 FROM audit_log receipt WHERE receipt.subject_id = ${user.id} AND receipt.event_type IN ('user.workspace_access_restored', 'user.reinvited'))`;
  return store
    .select({
      id: user.id,
      gocardlessMandateId: user.gocardlessMandateId,
      lastActivationDate: coverage.startDate,
      batchStartDate: batch.startDate,
      // Preserve coverage already paid or waived. Once it expires, the old
      // cohort or an old fee cannot backdate a new tenure's first proposal.
      returnAdmissionDate: sql<string | null>`(
        SELECT coalesce(current_term.activated_at, current_term.started_at)::date::text
        FROM legal_membership current_term
        WHERE current_term.user_id = ${user.id} AND current_term.status = 'active'
          AND current_term.ended_at IS NULL
          AND (${restoredProfile}
            OR EXISTS (SELECT 1 FROM legal_membership old_term
            WHERE old_term.user_id = current_term.user_id AND old_term.status = 'cancelled'
              AND old_term.started_at <= current_term.started_at)
            OR EXISTS (SELECT 1 FROM membership_transition_request departure
            WHERE departure.user_id = current_term.user_id AND departure.status = 'executed'
              AND departure.type IN ('cancellation', 'alumni_request') AND departure.requested_at <= current_term.started_at))
        LIMIT 1
      )`,
    })
    .from(user)
    .leftJoin(batch, eq(batch.number, user.batchNumber))
    .crossJoinLateral(coverage)
    .where(
      and(
        selectedIds ? inArray(user.id, selectedIds) : undefined,
        sql`(NOT ${restoredProfile} OR EXISTS (SELECT 1 FROM legal_membership active_term WHERE active_term.user_id = ${user.id} AND active_term.status = 'active' AND active_term.ended_at IS NULL))`,
        inArray(user.status, ["member", "supporting_alumni"]),
        eq(user.legalMembershipState, "active_member"),
        isNotNull(user.gocardlessMandateId),
        or(
          isNull(coverage.startDate),
          sql`${coverage.startDate}::date + interval '1 year' <= ${today}::date`,
        ),
        // Exclude members who already have an in-flight payment
        sql`NOT EXISTS (
          SELECT 1 FROM membership_payments mp
          WHERE mp.user_id = ${user.id}
          AND mp.status IN ('proposed', 'pending', 'submitted')
        )`,
      ),
    ) as Promise<ProposalCandidate[]>;
}

export async function getNextPaymentDueDate(
  userId: string,
): Promise<string | null> {
  const term = await getActivePaymentTerm(userId);
  if (!term) return null;

  // Proposed/pending/submitted: the activation date IS the next charge date.
  // Confirmed/paid_out: coverage runs through activation + 1 year, which is
  // when the next charge will be proposed.
  if (
    term.status === "proposed" ||
    term.status === "pending" ||
    term.status === "submitted"
  ) {
    return term.activationDate;
  }

  const d = new Date(`${term.activationDate}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

export async function getActivePaymentTerm(userId: string): Promise<{
  activationDate: string;
  status: MembershipPaymentCycleStatus;
} | null> {
  const today = new Date().toISOString().slice(0, 10);

  const covered = await db.query.membershipPayments.findFirst({
    where: and(
      eq(membershipPayments.userId, userId),
      inArray(membershipPayments.status, ["confirmed", "paid_out"]),
      sql`${membershipPayments.activationDate}::date + interval '1 year' > ${today}::date`,
    ),
    columns: { activationDate: true, status: true },
    orderBy: (t, { desc }) => [desc(t.activationDate)],
  });

  if (covered) return covered;

  const inFlight = await db.query.membershipPayments.findFirst({
    where: and(
      eq(membershipPayments.userId, userId),
      inArray(membershipPayments.status, ["pending", "submitted", "proposed"]),
    ),
    columns: { activationDate: true, status: true },
    orderBy: (t, { desc }) => [desc(t.activationDate)],
  });

  return inFlight ?? null;
}

export async function batchCreateProposedPayments(
  members: Array<{
    id: string;
    gocardlessMandateId: string;
    lastActivationDate: string | null;
    batchStartDate?: string | null;
    returnAdmissionDate?: string | null;
  }>,
): Promise<number> {
  if (members.length === 0) return 0;

  // Re-read coverage and the admission anchor while the selected profiles are
  // locked. A delayed or concurrent run must not recreate a now-settled proposal.
  const selectedMandates = new Map(
    members.map((member) => [member.id, member.gocardlessMandateId]),
  );
  const ids = [...selectedMandates.keys()];
  return db.transaction(async (tx) => {
    await tx
      .select({ id: user.id })
      .from(user)
      .where(inArray(user.id, ids))
      .orderBy(user.id)
      .for("update");
    const eligible = (await getMembersNeedingProposal(tx, ids)).filter(
      (member) =>
        member.gocardlessMandateId === selectedMandates.get(member.id),
    );
    if (!eligible.length) return 0;
    const today = new Date().toISOString().slice(0, 10);
    const due = eligible.map((m) => {
      // Readmission starts a fresh cycle even if the new mandate arrives later.
      let activationDate = m.returnAdmissionDate ?? m.batchStartDate ?? today;
      if (m.lastActivationDate) {
        const renewal = new Date(m.lastActivationDate);
        renewal.setUTCFullYear(renewal.getUTCFullYear() + 1);
        const renewalDate = renewal.toISOString().slice(0, 10);
        activationDate =
          m.returnAdmissionDate && m.returnAdmissionDate > renewalDate
            ? m.returnAdmissionDate
            : renewalDate;
      }
      return {
        id: newId("membershipPaymentCycle"),
        userId: m.id,
        activationDate,
        status: "proposed" as const,
        amount: 4000,
      };
    });

    const inserted = await tx
      .insert(membershipPayments)
      .values(due)
      .onConflictDoNothing()
      .returning({ id: membershipPayments.id });
    return inserted.length;
  });
}

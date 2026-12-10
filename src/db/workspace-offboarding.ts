import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import type db from "@/db";
import { lockInvitationAddresses } from "@/db/profile-contact";
import { account, user } from "@/db/schema/auth";
import {
  membershipTransitionRequest as transition,
  type WorkspaceOffboardingReview,
} from "@/db/schema/membership-transition-request";
import { writeAuditLog } from "@/lib/audit-log";
import type { WorkspaceUserCandidate } from "@/lib/google-workspace/directory";

type Database = typeof db;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Departure = {
  userId: string;
  transitionRequestId: string;
  startEmail: string | null;
  status: "alumni" | "cancelled";
};

export async function lockOpenDeparture(
  tx: Tx,
  userId: string,
  requestId: string,
  allowExecuted = false,
) {
  await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId))
    .for("update");
  const [request] = await tx
    .select()
    .from(transition)
    .where(
      and(
        eq(transition.id, requestId),
        eq(transition.userId, userId),
        inArray(
          transition.status,
          allowExecuted
            ? ["pending", "acknowledged", "executed"]
            : ["pending", "acknowledged"],
        ),
      ),
    )
    .for("update");
  if (!request)
    throw new NonRetriableError("This departure is already closed.");
  return request;
}

type Lookup = (
  key: string,
) => Promise<Pick<
  WorkspaceUserCandidate,
  "id" | "primaryEmail" | "creationTime" | "suspended" | "etag"
> | null>;

class WorkspaceReviewNeeded extends Error {}

async function directoryCheck<T>(
  operation: () => Promise<T>,
  reason: string,
): Promise<T> {
  try {
    return await operation();
  } catch {
    // A provider error can include the original request. Keep the durable reason specific and safe.
    throw new WorkspaceReviewNeeded(reason);
  }
}

function latestDeparture(store: Pick<Database, "query">, userId: string) {
  return store.query.membershipTransitionRequest.findFirst({
    where: and(
      eq(transition.userId, userId),
      inArray(transition.status, ["pending", "acknowledged", "executed"]),
      inArray(transition.type, ["alumni_request", "cancellation"]),
    ),
    orderBy: [desc(transition.requestedAt), desc(transition.id)],
  });
}

// A checkpoint, the durable pin and any OAuth links must all name the same
// subject. Address reassignment or a Directory rename requires operator review.
async function departingIdentity(
  tx: Tx,
  departure: Departure,
  pinned: string | null,
  checkpoint: string | null | undefined,
  requestedAt: Date,
  lookup: Lookup,
  final: boolean,
) {
  if (!departure.startEmail) return null;
  const links = await tx
    .select({ id: account.accountId })
    .from(account)
    .where(
      and(
        eq(account.userId, departure.userId),
        eq(account.providerId, "google"),
      ),
    );
  const ids = new Set(links.map((link) => link.id));
  if (pinned) ids.add(pinned);
  if (checkpoint) ids.add(checkpoint);
  if (ids.size > 1)
    throw new WorkspaceReviewNeeded(
      "Conflicting Google identities. Review the departure in Workspace.",
    );
  const [expected] = ids;
  const find = (key: string) =>
    directoryCheck(
      () => lookup(key),
      "Google Directory could not confirm the departing account.",
    );
  const byEmail = await find(departure.startEmail);
  const candidate = expected ? await find(expected) : byEmail;
  if (!candidate && !byEmail) return null; // Already gone, including a retry after a successful delete.
  if (
    !candidate ||
    !byEmail ||
    byEmail.id !== candidate.id ||
    (expected && candidate.id !== expected) ||
    candidate.primaryEmail.toLowerCase() !== departure.startEmail.toLowerCase()
  ) {
    throw new WorkspaceReviewNeeded(
      "The Workspace subject or primary address has changed. Review the departure.",
    );
  }
  if (!expected)
    throw new WorkspaceReviewNeeded(
      "No saved Google subject confirms ownership. Review the departure.",
    );
  if (
    !candidate.creationTime ||
    !(new Date(candidate.creationTime) <= requestedAt)
  )
    throw new WorkspaceReviewNeeded(
      "Cannot verify the age of the departing Workspace account.",
    );
  const [otherLink, otherPin] = await Promise.all([
    tx.query.account.findFirst({
      columns: { id: true },
      where: and(
        eq(account.providerId, "google"),
        eq(account.accountId, candidate.id),
        ne(account.userId, departure.userId),
      ),
    }),
    tx.query.user.findFirst({
      columns: { id: true },
      where: and(
        eq(user.googleWorkspaceSubject, candidate.id),
        ne(user.id, departure.userId),
      ),
    }),
  ]);
  if (otherLink || otherPin)
    throw new WorkspaceReviewNeeded(
      "Another Cockpit profile owns this Google subject. Review the departure.",
    );
  if (final && !candidate.suspended)
    throw new WorkspaceReviewNeeded(
      "The departing Workspace account is no longer suspended.",
    );
  return candidate;
}

export async function suspendDepartingAccount(
  store: Database,
  departure: Departure,
  lookup: Lookup,
  suspend: (id: string, etag?: string) => Promise<void>,
) {
  return store.transaction(async (tx) => {
    const request = await lockOpenDeparture(
      tx,
      departure.userId,
      departure.transitionRequestId,
    );
    if (!departure.startEmail) return { workspaceId: null };
    const current = await tx.query.user.findFirst({
      columns: { email: true, status: true, googleWorkspaceSubject: true },
      where: eq(user.id, departure.userId),
    });
    if (
      current?.status !== departure.status ||
      current.email !== departure.startEmail
    )
      return { workspaceId: null };
    const candidate = await departingIdentity(
      tx,
      departure,
      current.googleWorkspaceSubject,
      undefined,
      request.requestedAt,
      lookup,
      false,
    );
    if (!candidate) return { workspaceId: null };
    if (!candidate.suspended)
      await directoryCheck(
        () => suspend(candidate.id, candidate.etag),
        "Google did not confirm suspension of the departing account.",
      );
    return { workspaceId: candidate.id };
  });
}

// Keep the row lock until Google has acknowledged deletion and the old email
// is cleared. A retry or a previous tenure cannot act on a reassigned address.
export async function finishWorkspaceDeparture(
  store: Database,
  departure: Departure,
  cleanup?: {
    workspaceId: string | null | undefined;
    lookup: Lookup;
    remove: (id: string, etag?: string) => Promise<void>;
  },
) {
  await store.transaction(async (tx) => {
    const [profile] = await tx
      .select({
        status: user.status,
        email: user.email,
        subject: user.googleWorkspaceSubject,
      })
      .from(user)
      .where(eq(user.id, departure.userId))
      .for("update");
    if (
      !departure.startEmail ||
      profile?.status !== departure.status ||
      profile.email !== departure.startEmail
    )
      return;
    const latest = await latestDeparture(tx, departure.userId);
    if (
      latest?.id !== departure.transitionRequestId ||
      latest.status !== "executed" ||
      latest.workspaceReview
    )
      return;
    if (cleanup) {
      const account = await departingIdentity(
        tx,
        departure,
        profile.subject,
        cleanup.workspaceId,
        latest.requestedAt,
        cleanup.lookup,
        true,
      );
      if (account)
        await directoryCheck(
          () => cleanup.remove(account.id, account.etag),
          "Google did not confirm deletion of the departing account.",
        );
    }
    await tx
      .update(user)
      .set({ email: null })
      .where(eq(user.id, departure.userId));
  });
}

// Only Directory/identity uncertainty is handed to an administrator. A database
// failure still retries the workflow until the handoff is durably recorded.
export async function runWorkspaceDepartureStep(
  store: Database,
  departure: Departure,
  phase: WorkspaceOffboardingReview["phase"],
  workspaceId: string | null | undefined,
  operation: () => Promise<{ workspaceId: string | null }> | Promise<void>,
): Promise<{
  status: "checked" | "manual_review";
  workspaceId: string | null;
}> {
  const manual = { status: "manual_review" as const, workspaceId: null };
  const recorded = await store.query.membershipTransitionRequest.findFirst({
    columns: { workspaceReview: true },
    where: and(
      eq(transition.id, departure.transitionRequestId),
      eq(transition.userId, departure.userId),
    ),
  });
  if (recorded?.workspaceReview) return manual;
  try {
    const result = await operation();
    return { status: "checked", workspaceId: result?.workspaceId ?? null };
  } catch (error) {
    if (!(error instanceof WorkspaceReviewNeeded)) throw error;
    const startEmail = departure.startEmail;
    if (!startEmail) throw error;
    return store.transaction(async (tx) => {
      await lockInvitationAddresses(tx, [startEmail]);
      const [person] = await tx
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          status: user.status,
        })
        .from(user)
        .where(eq(user.id, departure.userId))
        .for("update");
      const current = await latestDeparture(tx, departure.userId);
      if (
        current?.id !== departure.transitionRequestId ||
        person?.status !== departure.status
      )
        return { status: "checked", workspaceId: null };
      if (current.workspaceReview) return manual;
      if (person.email !== startEmail)
        return { status: "checked", workspaceId: null };
      const review: WorkspaceOffboardingReview = {
        status: "manual_review",
        phase,
        reason: error.message,
        startEmail,
        workspaceId: workspaceId ?? null,
      };
      await tx
        .update(transition)
        .set({ workspaceReview: review })
        .where(eq(transition.id, current.id));
      // The review reserves the disputed address. It must not be a login,
      // password-reset or group-sync target while ownership is in question.
      await tx
        .update(user)
        .set({ email: null, emailVerified: false })
        .where(eq(user.id, person.id));
      await writeAuditLog(
        {
          category: "membership",
          eventType: "membership.workspace_review_required",
          subject: { id: person.id, name: person.name },
          metadata: {
            transitionRequestId: current.id,
            phase,
            reason: review.reason,
          },
          description: review.reason,
        },
        tx,
      );
      return manual;
    });
  }
}

// The manual resolution path only reads Directory. Clearing a hold and sending
// a new invitation are separate, explicitly authorized actions.
export async function recheckWorkspaceDeparture(
  store: Database,
  userId: string,
  requestId: string,
  actor: { id: string; name: string },
  lookup: Lookup,
) {
  return store.transaction(async (tx) => {
    const [person] = await tx
      .select()
      .from(user)
      .where(eq(user.id, userId))
      .for("update");
    const current = await tx.query.membershipTransitionRequest.findFirst({
      where: and(
        eq(transition.id, requestId),
        eq(transition.userId, userId),
        inArray(transition.type, ["cancellation", "alumni_request"]),
      ),
    });
    const open = await tx.query.membershipTransitionRequest.findFirst({
      columns: { id: true },
      where: and(
        eq(transition.userId, userId),
        inArray(transition.status, ["pending", "acknowledged"]),
      ),
    });
    if (
      open ||
      !person ||
      !current ||
      current.status !== "executed" ||
      !["cancelled", "alumni"].includes(person.status)
    )
      return { error: "This departure is no longer ready for review." };
    const review = current.workspaceReview;
    if (!review) return { error: null };
    if (person.email)
      return {
        error: "The profile address has changed. Check its current ownership.",
      };
    const links = await tx
      .select({ id: account.accountId })
      .from(account)
      .where(and(eq(account.providerId, "google"), eq(account.userId, userId)));
    const keys = new Set([review.startEmail, ...links.map((link) => link.id)]);
    if (review.workspaceId) keys.add(review.workspaceId);
    if (person.googleWorkspaceSubject) keys.add(person.googleWorkspaceSubject);
    for (const key of keys) {
      let present: Awaited<ReturnType<Lookup>>;
      try {
        present = await lookup(key);
      } catch {
        return {
          error:
            "Google Directory could not confirm the original address or account. The review remains open.",
        };
      }
      if (present)
        return {
          error:
            "Google still reports the original address or a linked account. Reconcile ownership in Workspace before checking again.",
        };
    }
    await tx
      .update(transition)
      .set({ workspaceReview: null })
      .where(eq(transition.id, current.id));
    await writeAuditLog(
      {
        category: "membership",
        eventType: "membership.workspace_review_resolved",
        actor,
        subject: { id: person.id, name: person.name },
        metadata: { transitionRequestId: current.id },
        description:
          "Directory confirmed the address and previous account identities are absent.",
      },
      tx,
    );
    return { error: null };
  });
}

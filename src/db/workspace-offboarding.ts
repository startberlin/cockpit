import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import type db from "@/db";
import { account, user } from "@/db/schema/auth";
import { membershipTransitionRequest as transition } from "@/db/schema/membership-transition-request";
import type { WorkspaceUserCandidate } from "@/lib/google-workspace/directory";

type Database = typeof db;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Departure = {
  userId: string;
  transitionRequestId: string;
  startEmail: string | null;
  status: "alumni" | "cancelled";
};

export async function isOpenTransition(
  store: Database,
  userId: string,
  requestId: string,
) {
  return Boolean(
    await store.query.membershipTransitionRequest.findFirst({
      columns: { id: true },
      where: and(
        eq(transition.userId, userId),
        eq(transition.id, requestId),
        inArray(transition.status, ["pending", "acknowledged"]),
      ),
    }),
  );
}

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
    throw new Error(
      "Conflicting Google identities. Review the departure in Workspace.",
    );
  const [expected] = ids;
  const byEmail = await lookup(departure.startEmail);
  const candidate = expected ? await lookup(expected) : byEmail;
  if (!candidate && !byEmail) return null; // Already gone, including a retry after a successful delete.
  if (
    !candidate ||
    !byEmail ||
    byEmail.id !== candidate.id ||
    (expected && candidate.id !== expected) ||
    candidate.primaryEmail.toLowerCase() !== departure.startEmail.toLowerCase()
  ) {
    throw new Error(
      "The Workspace subject or primary address has changed. Review the departure.",
    );
  }
  if (final && !expected)
    throw new Error(
      "No saved Google subject confirms ownership. Review the departure.",
    );
  if (
    !candidate.creationTime ||
    !(new Date(candidate.creationTime) <= requestedAt)
  )
    throw new Error(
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
    throw new Error(
      "Another Cockpit profile owns this Google subject. Review the departure.",
    );
  if (final && !candidate.suspended)
    throw new Error("The departing Workspace account is no longer suspended.");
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
    if (!candidate.suspended) await suspend(candidate.id, candidate.etag);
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
    const latest = await tx.query.membershipTransitionRequest.findFirst({
      where: and(
        eq(transition.userId, departure.userId),
        inArray(transition.status, ["pending", "acknowledged", "executed"]),
        inArray(transition.type, ["alumni_request", "cancellation"]),
      ),
      orderBy: [desc(transition.requestedAt), desc(transition.id)],
    });
    if (
      latest?.id !== departure.transitionRequestId ||
      latest.status !== "executed"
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
      if (account) await cleanup.remove(account.id, account.etag);
    }
    await tx
      .update(user)
      .set({ email: null })
      .where(eq(user.id, departure.userId));
  });
}

import { and, desc, eq, inArray } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import type db from "@/db";
import { user } from "@/db/schema/auth";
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
  "id" | "primaryEmail" | "creationTime" | "suspended"
> | null>;

export async function suspendDepartingAccount(
  store: Database,
  departure: Departure,
  lookup: Lookup,
  suspend: (id: string) => Promise<void>,
) {
  return store.transaction(async (tx) => {
    const request = await lockOpenDeparture(
      tx,
      departure.userId,
      departure.transitionRequestId,
    );
    if (!departure.startEmail) return { workspaceId: null };
    const current = await tx.query.user.findFirst({
      columns: { email: true, status: true },
      where: eq(user.id, departure.userId),
    });
    if (
      current?.status !== departure.status ||
      current.email !== departure.startEmail
    )
      return { workspaceId: null };
    const candidate = await lookup(departure.startEmail);
    if (
      !candidate ||
      candidate.primaryEmail.toLowerCase() !==
        departure.startEmail.toLowerCase()
    )
      return { workspaceId: null };
    if (!candidate.creationTime)
      throw new Error(
        "Cannot verify the age of the departing Workspace account.",
      );
    if (new Date(candidate.creationTime) > request.requestedAt)
      return { workspaceId: null };
    await suspend(candidate.id);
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
    remove: (id: string) => Promise<void>;
  },
) {
  await store.transaction(async (tx) => {
    const [profile] = await tx
      .select({ status: user.status, email: user.email })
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
      let id = cleanup.workspaceId;
      // Runs already sleeping at deploy time did not checkpoint Google's ID.
      // Only accept the old, suspended primary account in that case.
      if (id === undefined) {
        const candidate = await cleanup.lookup(departure.startEmail);
        if (
          candidate?.primaryEmail.toLowerCase() ===
          departure.startEmail.toLowerCase()
        ) {
          if (!candidate.creationTime)
            throw new Error(
              "Cannot verify the age of the departing Workspace account.",
            );
          if (new Date(candidate.creationTime) <= latest.requestedAt) {
            if (!candidate.suspended)
              throw new Error(
                "The departing Workspace account is no longer suspended.",
              );
            id = candidate.id;
          }
        }
      }
      if (id) await cleanup.remove(id);
    }
    await tx
      .update(user)
      .set({ email: null })
      .where(eq(user.id, departure.userId));
  });
}

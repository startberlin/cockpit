import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type db from "@/db";
import { readUserAuthority } from "@/db/authority";
import { hasInFlightPayment } from "@/db/membership-payments";
import {
  findReservedAddress,
  lockInvitationAddresses,
} from "@/db/profile-contact";
import { account, session, user } from "@/db/schema/auth";
import {
  userAccessGrant,
  userOrganizationPosition,
} from "@/db/schema/authority";
import { usersToGroups } from "@/db/schema/group";
import {
  LIVE_TENURE_STATUSES,
  legalMembership,
} from "@/db/schema/legal-membership";
import { membershipTransitionRequest as transition } from "@/db/schema/membership-transition-request";
import { profileReinvitation as invitation } from "@/db/schema/profile-reinvitation";
import { writeAuditLog } from "@/lib/audit-log";
import {
  type WelcomeProfile,
  WorkspaceAddressTaken,
} from "@/lib/google-workspace/welcome";
import { newId } from "@/lib/id";
import { evaluateAuth } from "@/lib/permissions/evaluate";
import {
  isFormerProfile,
  type ReinviteProfileInput,
} from "@/lib/profile-reinvitation";

type Database = typeof db;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export class ReinvitationConflict extends Error {}

export async function getReinvitationEligibility(
  store: Pick<Database, "query">,
  userId: string,
  email: string | null,
  phase: "prepare" | "deliver",
) {
  const [open, lastDeparture, tenure, openPayment, review] = await Promise.all([
    store.query.membershipTransitionRequest.findFirst({
      columns: { id: true },
      where: and(
        eq(transition.userId, userId),
        inArray(transition.status, ["pending", "acknowledged"]),
      ),
    }),
    phase === "prepare" &&
      store.query.membershipTransitionRequest.findFirst({
        columns: { id: true },
        where: and(
          eq(transition.userId, userId),
          eq(transition.status, "executed"),
          inArray(transition.type, ["cancellation", "alumni_request"]),
        ),
        orderBy: [desc(transition.requestedAt), desc(transition.id)],
      }),
    phase === "prepare" &&
      store.query.legalMembership.findFirst({
        columns: { id: true },
        where: and(
          eq(legalMembership.userId, userId),
          inArray(legalMembership.status, LIVE_TENURE_STATUSES),
        ),
      }),
    phase === "prepare" && hasInFlightPayment(userId, store),
    store.query.membershipTransitionRequest.findFirst({
      columns: { id: true, workspaceReview: true, status: true },
      where: and(
        eq(transition.userId, userId),
        isNotNull(transition.workspaceReview),
      ),
      orderBy: desc(transition.requestedAt),
    }),
  ]);
  let blocked: string | null = null;
  if (review?.workspaceReview)
    blocked = `Google Workspace needs manual review for ${review.workspaceReview.startEmail}. ${review.workspaceReview.reason}`;
  else if (open || (lastDeparture && email))
    blocked =
      "Wait for offboarding to finish, including the scheduled Workspace deletion.";
  else if (tenure)
    blocked = "This profile already has an open legal membership.";
  else if (openPayment)
    blocked =
      "Finance needs to resolve an open payment from the previous membership in Payments before this profile can be reinvited.";
  return {
    departureId: lastDeparture ? lastDeparture.id : null,
    blocked,
    workspaceReviewId:
      !open && review?.status === "executed" ? review.id : null,
  };
}

export async function otherProfileUsesAddress(
  tx: Tx,
  exceptUserId: string,
  addresses: string[],
) {
  return tx.query.user.findFirst({
    columns: { id: true },
    where: and(
      ne(user.id, exceptUserId),
      or(
        inArray(sql`lower(trim(${user.email}))`, addresses),
        inArray(sql`lower(trim(${user.personalEmail}))`, addresses),
        inArray(sql`lower(trim(${user.eventInviteEmail}))`, addresses),
      ),
    ),
  });
}

async function lockProfile(tx: Tx, userId: string) {
  const [profile] = await tx
    .select()
    .from(user)
    .where(eq(user.id, userId))
    .for("update");
  if (!profile) throw new ReinvitationConflict("Profile not found.");
  return profile;
}

async function checkFormerProfile(
  tx: Tx,
  profile: typeof user.$inferSelect,
  input: ReinviteProfileInput,
) {
  if (!isFormerProfile(profile))
    throw new ReinvitationConflict("Only a former profile can be reinvited.");
  const { blocked, departureId } = await getReinvitationEligibility(
    tx,
    profile.id,
    profile.email,
    "prepare",
  );
  if (blocked) throw new ReinvitationConflict(blocked);
  if (departureId !== input.departureId)
    throw new ReinvitationConflict(
      "The profile changed. Reopen the invitation.",
    );
  if (profile.email && profile.email.toLowerCase() !== input.companyEmail) {
    throw new ReinvitationConflict(
      "Use the existing START address, or finish offboarding it first.",
    );
  }
}

export async function reserveReinvitation(
  store: Database,
  input: ReinviteProfileInput,
  actor: { id: string; name: string },
) {
  return store.transaction(async (tx) => {
    const addresses = [input.companyEmail, input.personalEmail];
    await lockInvitationAddresses(tx, addresses);
    const profile = await lockProfile(tx, input.userId);
    const existing = await tx.query.profileReinvitation.findFirst({
      where: eq(invitation.userId, profile.id),
    });
    if (existing) {
      if (
        existing.companyEmail !== input.companyEmail ||
        existing.personalEmail !== input.personalEmail
      )
        throw new ReinvitationConflict(
          "A different invitation is already in progress for this profile.",
        );
      return existing.id;
    }
    await checkFormerProfile(tx, profile, input);
    if (
      (await otherProfileUsesAddress(tx, profile.id, addresses)) ||
      (await findReservedAddress(tx, addresses))
    )
      throw new ReinvitationConflict(
        "An address belongs to another Cockpit profile or pending invitation.",
      );

    const id = newId("profileReinvitation");
    await tx.insert(invitation).values({
      id,
      userId: profile.id,
      companyEmail: input.companyEmail,
      personalEmail: input.personalEmail,
    });
    await writeAuditLog(
      {
        category: "user",
        eventType: "user.reinvitation_requested",
        actor,
        subject: { id: profile.id, name: profile.name },
        metadata: { invitationId: id, targetStatus: "supporting_alumni" },
      },
      tx,
    );
    return id;
  });
}

export async function prepareReinvitation(
  store: Database,
  input: ReinviteProfileInput,
  invitationId: string,
  administrator: { id: string; name: string },
  workspace: {
    exists: (key: string) => Promise<boolean>;
    provision: (profile: WelcomeProfile, id: string) => Promise<string>;
  },
) {
  return store.transaction(async (tx) => {
    const addresses = [input.companyEmail, input.personalEmail];
    await lockInvitationAddresses(tx, addresses);
    const profile = await lockProfile(tx, input.userId);
    const [actor, target] = await Promise.all([
      readUserAuthority(administrator.id, tx),
      readUserAuthority(profile.id, tx),
    ]);
    if (
      !actor ||
      !evaluateAuth(actor, "user.reinvite", { recoveryTarget: target })
    ) {
      throw new ReinvitationConflict(
        "You are not authorized to reinvite this profile.",
      );
    }
    const current = await tx.query.profileReinvitation.findFirst({
      where: and(
        eq(invitation.id, invitationId),
        eq(invitation.userId, profile.id),
      ),
    });
    if (!current)
      return { error: "This invitation has closed. Refresh the profile." };
    if (
      current.stage === "sending_signin" ||
      current.stage === "sending_access"
    )
      return {
        error:
          "Delivery is in progress or awaiting review. Check the original delivery before retrying.",
      };
    if (current.stage !== "reserved") {
      if (
        profile.status !== "supporting_alumni" ||
        profile.email !== current.companyEmail ||
        profile.personalEmail !== current.personalEmail
      )
        return {
          error:
            "This profile has changed. Check the confirmed addresses before continuing.",
        };
      const { blocked } = await getReinvitationEligibility(
        tx,
        profile.id,
        profile.email,
        "deliver",
      );
      return { error: blocked };
    }

    await checkFormerProfile(tx, profile, input);
    const linked = await tx
      .select({ id: account.accountId })
      .from(account)
      .where(
        and(eq(account.userId, profile.id), eq(account.providerId, "google")),
      );
    const conflict = async (message: string) => {
      await tx.delete(invitation).where(eq(invitation.id, invitationId));
      return { error: message };
    };
    if (await otherProfileUsesAddress(tx, profile.id, addresses))
      return conflict("An address now belongs to another Cockpit profile.");
    const oldSubjects = new Set(linked.map((link) => link.id));
    if (profile.googleWorkspaceSubject)
      oldSubjects.add(profile.googleWorkspaceSubject);
    for (const subject of oldSubjects) {
      if (await workspace.exists(subject))
        return conflict(
          "The previous Google identity still exists. Finish offboarding it first.",
        );
    }

    let workspaceId: string;
    try {
      workspaceId = await workspace.provision(
        {
          ...current,
          firstName: profile.firstName,
          lastName: profile.lastName,
        },
        invitationId,
      );
    } catch (error) {
      if (error instanceof WorkspaceAddressTaken)
        return conflict(error.message);
      throw error; // Keep the reservation. A retry can recover a marked Google account.
    }
    const otherOwner = await tx.query.account.findFirst({
      columns: { id: true },
      where: and(
        eq(account.providerId, "google"),
        eq(account.accountId, workspaceId),
        ne(account.userId, profile.id),
      ),
    });
    const pinnedOwner = await tx.query.user.findFirst({
      columns: { id: true },
      where: and(
        eq(user.googleWorkspaceSubject, workspaceId),
        ne(user.id, profile.id),
      ),
    });
    if (otherOwner || pinnedOwner)
      throw new ReinvitationConflict(
        "This Google identity is linked to another Cockpit profile.",
      );

    await tx
      .delete(session)
      .where(
        or(
          eq(session.userId, profile.id),
          eq(session.impersonatedBy, profile.id),
        ),
      );
    await tx.delete(account).where(eq(account.userId, profile.id));
    await tx
      .delete(userAccessGrant)
      .where(eq(userAccessGrant.userId, profile.id));
    await tx
      .delete(userOrganizationPosition)
      .where(eq(userOrganizationPosition.userId, profile.id));
    await tx.delete(usersToGroups).where(eq(usersToGroups.userId, profile.id));
    await tx
      .update(user)
      .set({
        email: current.companyEmail,
        googleWorkspaceSubject: workspaceId,
        personalEmail: current.personalEmail,
        emailVerified: false,
        status: "supporting_alumni",
        department: null,
        participationPausedAt: null,
        image: null,
        phone: null,
        birthDate: null,
        street: null,
        city: null,
        zip: null,
        state: null,
        country: null,
        eventEmailPreference: null,
        eventInviteEmail: null,
        dataLastConfirmedAt: null,
        gocardlessMandateId: null,
        gocardlessCustomerId: null,
        gocardlessSetupSessionId: null,
        gocardlessBillingRequestId: null,
      })
      .where(eq(user.id, profile.id));
    await tx
      .update(invitation)
      .set({ workspaceId, stage: "ready" })
      .where(eq(invitation.id, invitationId));
    // This receipt also anchors billing if the board admits the person before
    // the queued welcome messages have finished. Failed reservations do not qualify.
    await writeAuditLog(
      {
        category: "user",
        eventType: "user.workspace_access_restored",
        actor: administrator,
        subject: { id: profile.id, name: profile.name },
        metadata: { invitationId, targetStatus: "supporting_alumni" },
      },
      tx,
    );
    return { error: null };
  });
}

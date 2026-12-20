import { SESv2ServiceException } from "@aws-sdk/client-sesv2";
import { and, eq, inArray } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import type db from "@/db";
import { otherProfileUsesAddress } from "@/db/profile-reinvitation";
import { user } from "@/db/schema/auth";
import { membershipTransitionRequest as transition } from "@/db/schema/membership-transition-request";
import { profileReinvitation as invitation } from "@/db/schema/profile-reinvitation";
import { writeAuditLog } from "@/lib/audit-log";
import { EmailRecipientLookupError } from "@/lib/email-recipient-error";
import { googleIdentityMatches } from "@/lib/google-workspace/identity";
import type { WelcomeProfile } from "@/lib/google-workspace/welcome";

type Database = typeof db;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type InvitationEvent = { userId: string; invitationId: string };

async function currentDelivery(tx: Tx, event: InvitationEvent) {
  const [profile] = await tx
    .select()
    .from(user)
    .where(eq(user.id, event.userId))
    .for("update");
  const current = await tx.query.profileReinvitation.findFirst({
    where: and(
      eq(invitation.id, event.invitationId),
      eq(invitation.userId, event.userId),
    ),
  });
  if (
    !current?.workspaceId ||
    profile?.status !== "supporting_alumni" ||
    (profile.googleWorkspaceSubject !== null &&
      profile.googleWorkspaceSubject !== current.workspaceId) ||
    current.companyEmail !== profile.email ||
    current.personalEmail !== profile.personalEmail
  )
    return null;
  const leaving = await tx.query.membershipTransitionRequest.findFirst({
    columns: { id: true },
    where: and(
      eq(transition.userId, event.userId),
      inArray(transition.status, ["pending", "acknowledged"]),
    ),
  });
  if (
    leaving ||
    (await otherProfileUsesAddress(tx, event.userId, [
      current.companyEmail,
      current.personalEmail,
    ]))
  )
    return null;
  return {
    ...current,
    workspaceId: current.workspaceId,
    needsSubjectBinding: profile.googleWorkspaceSubject === null,
    firstName: profile.firstName,
    lastName: profile.lastName,
    batchNumber: profile.batchNumber,
  };
}

export async function invitationGroupState(
  store: Database,
  event: InvitationEvent,
) {
  return store.transaction(async (tx) => {
    const current = await currentDelivery(tx, event);
    return current?.stage === "signin_sent"
      ? {
          status: "supporting_alumni" as const,
          department: null,
          batchNumber: current.batchNumber,
        }
      : null;
  });
}

export async function deliverInvitationMessage(
  store: Database,
  event: InvitationEvent,
  kind: "signin" | "access",
  providers: {
    verifyAccount: (
      key: string,
      companyEmail: string,
      invitationId: string,
    ) => Promise<string | null>;
    password: (key: string) => Promise<string>;
    send: (
      profile: WelcomeProfile,
      password: string | null,
    ) => Promise<"accepted" | "disabled" | "skipped">;
  },
) {
  const expected = kind === "signin" ? "ready" : "signin_sent";
  const sending = kind === "signin" ? "sending_signin" : "sending_access";

  // Commit a claim before crossing the SES boundary. The password stays in
  // this process, never in the database, event payload or Inngest step output.
  const claim = await store.transaction(async (tx) => {
    const current = await currentDelivery(tx, event);
    if (!current || current.stage !== expected) return null;
    if (
      (await providers.verifyAccount(
        current.workspaceId,
        current.companyEmail,
        current.id,
      )) !== current.workspaceId
    )
      throw new Error("The invitation's Google account is unavailable.");
    if (current.needsSubjectBinding) {
      // Resume an already prepared welcome from before the durable subject column.
      if (
        !(await googleIdentityMatches(
          current.userId,
          current.workspaceId,
          current.companyEmail,
          tx,
        ))
      )
        throw new NonRetriableError(
          "The Workspace identity belongs to a different profile.",
        );
      await tx
        .update(user)
        .set({ googleWorkspaceSubject: current.workspaceId })
        .where(eq(user.id, current.userId));
    }
    const password =
      kind === "signin" ? await providers.password(current.workspaceId) : null;
    await tx
      .update(invitation)
      .set({ stage: sending })
      .where(eq(invitation.id, current.id));
    return { password };
  });
  if (!claim) return;

  // Serialize delivery with another departure or a change of recipient.
  const retry = await store.transaction(async (tx) => {
    const current = await currentDelivery(tx, event);
    if (!current || current.stage !== sending) return false;
    let accepted: boolean;
    try {
      accepted = (await providers.send(current, claim.password)) === "accepted";
    } catch (error) {
      const code =
        error instanceof SESv2ServiceException
          ? error.$metadata.httpStatusCode
          : undefined;
      // A timeout or lost acknowledgement could follow an accepted email.
      // Keep the claim for review. A later click must not rotate its password.
      if (
        !(error instanceof EmailRecipientLookupError) &&
        (!code || code < 400 || code >= 500 || code === 408)
      )
        throw new NonRetriableError(
          "Email acceptance is uncertain. Check the original delivery before retrying.",
        );
      accepted = false;
    }
    if (!accepted) {
      await tx
        .update(invitation)
        .set({ stage: expected })
        .where(eq(invitation.id, current.id));
      return true;
    }
    if (kind === "signin") {
      await tx
        .update(invitation)
        .set({ stage: "signin_sent" })
        .where(eq(invitation.id, current.id));
    } else {
      await writeAuditLog(
        {
          category: "user",
          eventType: "user.reinvited",
          subject: {
            id: current.userId,
            name: `${current.firstName} ${current.lastName}`,
          },
          metadata: {
            invitationId: current.id,
            targetStatus: "supporting_alumni",
          },
        },
        tx,
      );
      await tx.delete(invitation).where(eq(invitation.id, current.id));
    }
    return false;
  });
  if (retry)
    throw new Error(
      "The invitation email was not accepted. Delivery can be retried.",
    );
}

import { and, eq, isNull } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import db from "@/db";
import { lockMembershipUser } from "@/db/membership";
import { createProposedPayment } from "@/db/membership-payments";
import {
  reconfirmationRunCanOwn,
  releaseFailedReconfirmation,
} from "@/db/reconfirmation-failures";
import { user } from "@/db/schema/auth";
import { legalMembership } from "@/db/schema/legal-membership";
import MembershipAdmissionConfirmedEmail from "@/emails/membership/admission/membership-admission-confirmed";
import { writeAuditLog } from "@/lib/audit-log";
import { sendEmail } from "@/lib/email";
import { events, inngest } from "@/lib/inngest";
import {
  archiveLegalDocument,
  downloadArchivedDocument,
} from "@/lib/legal-documents/drive-archive";
import { renderAdmissionConfirmationTemplate } from "@/lib/legal-documents/templates/admission-confirmation";
import { isActiveCockpitStatus } from "@/lib/user-status";
import { archiveMembershipApplicationPdf } from "./lib/archive-application-pdf";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ReconfirmationScope = {
  userId: string;
  legalMembershipId: string;
  runId: string;
};

function currentReconfirmation(
  scope: ReconfirmationScope,
  status: "processing" | "active",
) {
  return and(
    eq(legalMembership.id, scope.legalMembershipId),
    eq(legalMembership.userId, scope.userId),
    eq(legalMembership.status, status),
    isNull(legalMembership.boardResolutionHash),
    isNull(legalMembership.endedAt),
    reconfirmationRunCanOwn(scope.userId, scope.legalMembershipId, scope.runId),
  );
}

// Later steps can outlive a previously checkpointed activation. Lock the same
// person and the precise tenure before issuing payments or disclosing documents.
async function withCurrentReconfirmation<T>(
  scope: ReconfirmationScope,
  work: (tx: Tx, email: string) => Promise<T>,
  expectedStatus: "processing" | "active" = "active",
) {
  const { userId } = scope;
  return db.transaction(async (tx) => {
    const person = await lockMembershipUser(tx, userId);
    const [term] = await tx
      .select({ id: legalMembership.id })
      .from(legalMembership)
      .where(currentReconfirmation(scope, expectedStatus))
      .for("update");
    if (
      !term ||
      !person?.email ||
      (expectedStatus === "active" &&
        person.legalMembershipState !== "active_member") ||
      !isActiveCockpitStatus(person.status)
    )
      throw new NonRetriableError("The reconfirmed membership has ended.");
    return work(tx, person.email);
  });
}

export const membershipReconfirmationWorkflow = inngest.createFunction(
  {
    id: "membership-reconfirmation-workflow",
    name: "Membership Reconfirmation Workflow",
    triggers: [{ event: events.reconfirmationSubmitted }],
    idempotency: "event.id",
    onFailure: async ({ event, step }) => {
      const { run_id: failedRunId, event: submission } = event.data;
      const { userId, legalMembershipId } = submission.data;
      await step.run("release-failed-reconfirmation", () =>
        releaseFailedReconfirmation(userId, legalMembershipId, failedRunId),
      );
    },
    cancelOn: [
      {
        event: events.membershipTenureEnded.name,
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      },
    ],
  },
  async ({ event, step, runId }) => {
    const { legalMembershipId } = event.data;
    const scope = { userId: event.data.userId, legalMembershipId, runId };

    // Step 1: Load subject user and legal membership data.
    const subjectData = await step.run("load-subject-data", async () => {
      const lm = await db.query.legalMembership.findFirst({
        where: (l, { eq: eqFn }) => eqFn(l.id, legalMembershipId),
        columns: {
          userId: true,
          activatedAt: true,
          status: true,
          boardResolutionHash: true,
          importedPaidThroughAt: true,
        },
      });

      if (!lm) {
        throw new Error(`Legal membership not found: ${legalMembershipId}`);
      }

      if (
        lm.status !== "processing" ||
        lm.boardResolutionHash ||
        lm.userId !== event.data.userId
      )
        return null;

      const application = await db.query.membershipApplication.findFirst({
        where: (ma, { eq: eqFn }) =>
          eqFn(ma.legalMembershipId, legalMembershipId),
      });

      if (!application || application.status !== "submitted") {
        throw new Error(
          `No submitted membership application found for ${legalMembershipId}`,
        );
      }

      if (application.subjectUserId !== lm.userId) {
        throw new Error(
          `Ownership mismatch: application subjectUserId ${application.subjectUserId} does not match legal membership userId ${lm.userId} for ${legalMembershipId}`,
        );
      }

      if (
        !application.street ||
        !application.city ||
        !application.zip ||
        !application.country ||
        !application.birthDate ||
        !application.declarations ||
        !application.feeTextVersion ||
        !application.applicationVersion ||
        !application.submittedAt
      ) {
        throw new Error(
          `Membership application ${application.id} is missing required fields`,
        );
      }

      const subjectUser = await db.query.user.findFirst({
        where: (u, { eq: eqFn }) => eqFn(u.id, lm.userId),
        columns: { firstName: true, lastName: true, email: true, status: true },
      });

      if (!subjectUser) {
        throw new Error(`User not found: ${lm.userId}`);
      }

      const [claimed] = await db
        .update(legalMembership)
        .set({ inngestRunId: runId })
        .where(
          and(
            eq(legalMembership.id, legalMembershipId),
            eq(legalMembership.userId, lm.userId),
            eq(legalMembership.status, "processing"),
            isNull(legalMembership.boardResolutionHash),
            reconfirmationRunCanOwn(lm.userId, legalMembershipId, runId),
          ),
        )
        .returning({ id: legalMembership.id });
      if (!claimed) return null;

      return {
        userId: lm.userId,
        activatedAt: (lm.activatedAt ?? new Date()).toISOString(),
        importedPaidThroughAt: lm.importedPaidThroughAt?.toISOString() ?? null,
        firstName: subjectUser.firstName ?? "",
        lastName: subjectUser.lastName ?? "",
        email: subjectUser.email ?? "",
        userStatus: subjectUser.status,
        applicationId: application.id,
        personalEmail: application.personalEmail,
        phone: application.phone,
        street: application.street,
        city: application.city,
        state: application.state ?? "",
        zip: application.zip,
        country: application.country,
        birthDate: application.birthDate,
        declarations: application.declarations,
        feeTextVersion: application.feeTextVersion,
        applicationVersion: application.applicationVersion,
        submittedAt: application.submittedAt.toISOString(),
      };
    });

    if (!subjectData) return { outcome: "closed", legalMembershipId };

    if (subjectData.userId !== event.data.userId)
      throw new NonRetriableError("The reconfirmation subject has changed.");
    const subjectName =
      subjectData.firstName || subjectData.lastName
        ? `${subjectData.firstName} ${subjectData.lastName}`.trim()
        : subjectData.userId;

    // Step 2: Archive the membership application PDF.
    const { driveFileId: applicationFileDriveId } = await step.run(
      "archive-membership-application",
      () =>
        withCurrentReconfirmation(
          scope,
          () =>
            archiveMembershipApplicationPdf({
              legalMembershipId,
              applicationId: subjectData.applicationId,
              subjectName,
              firstName: subjectData.firstName,
              lastName: subjectData.lastName,
              email: subjectData.personalEmail ?? undefined,
              birthDate: subjectData.birthDate,
              address: {
                street: subjectData.street,
                city: subjectData.city,
                state: subjectData.state,
                zip: subjectData.zip,
                country: subjectData.country,
              },
              declarations: subjectData.declarations,
              feeTextVersion: subjectData.feeTextVersion,
              applicationVersion: subjectData.applicationVersion,
              submittedAt: new Date(subjectData.submittedAt),
            }),
          "processing",
        ),
    );

    // Step 2b: Read user state before activation (replay-safe before-state).
    const userBeforeActivation = await step.run(
      "read-user-state-before-activation",
      async () => {
        const u = await db.query.user.findFirst({
          where: (u, { eq: eqFn }) => eqFn(u.id, subjectData.userId),
          columns: { status: true, department: true, batchNumber: true },
        });
        return {
          status: u?.status ?? null,
          department: u?.department ?? null,
          batchNumber: u?.batchNumber ?? null,
        };
      },
    );

    // Step 3: Activate the legal membership and insert the payment row.
    const activated = await step.run("activate-legal-membership", () =>
      db.transaction(async (tx) => {
        const person = await lockMembershipUser(tx, subjectData.userId);
        if (!person || !isActiveCockpitStatus(person.status)) return false;
        const [live] = await tx
          .update(legalMembership)
          .set({ status: "active", inngestRunId: runId })
          .where(currentReconfirmation(scope, "processing"))
          .returning({ id: legalMembership.id });
        if (!live) {
          const prior = await tx.query.legalMembership.findFirst({
            where: currentReconfirmation(scope, "active"),
            columns: { id: true },
          });
          return (
            Boolean(prior) && person.legalMembershipState === "active_member"
          );
        }
        await tx
          .update(user)
          .set({
            legalMembershipState: "active_member",
            ...(person.status === "onboarding"
              ? { status: "member" as const }
              : {}),
          })
          .where(eq(user.id, person.id));
        return true;
      }),
    );
    if (activated === false) return { outcome: "closed", legalMembershipId };

    await step.run("user-status-changed", () =>
      withCurrentReconfirmation(scope, () =>
        inngest.send({
          id: `reconfirmation-${legalMembershipId}-user-status-changed`,
          name: events.cockpitUserUpdated.name,
          data: { id: subjectData.userId },
        }),
      ),
    );

    await step.run("sync-system-groups-after-activation", () =>
      withCurrentReconfirmation(scope, () =>
        inngest.send({
          id: `reconfirmation-${legalMembershipId}-sync-system-groups-after-activation`,
          name: events.userSystemGroupsSync.name,
          data: {
            userId: subjectData.userId,
            before: userBeforeActivation,
            after: {
              status:
                userBeforeActivation.status === "onboarding"
                  ? "member"
                  : userBeforeActivation.status,
              department: userBeforeActivation.department,
              batchNumber: userBeforeActivation.batchNumber,
            },
          },
        }),
      ),
    );

    // Kick off the mandate-setup reminder workflow; it self-checks current
    // mandate state at each tick so it's a no-op if the user already has one.
    await step.run("kick-mandate-setup-reminder", () =>
      withCurrentReconfirmation(scope, () =>
        inngest.send({
          id: `reconfirmation-${legalMembershipId}-kick-mandate-setup-reminder`,
          name: events.mandateSetupNeeded.name,
          data: { userId: subjectData.userId },
        }),
      ),
    );

    await step.run("write-audit-log-reconfirmed", async () => {
      await withCurrentReconfirmation(scope, (tx) =>
        writeAuditLog(
          {
            category: "membership",
            eventType: "membership.reconfirmation_completed",
            subject: { id: subjectData.userId, name: subjectName },
            metadata: { legalMembershipId },
          },
          tx,
        ),
      );
    });

    // Step 4: Create the first proposed membership payment. The finance digest
    // is a separate daily cron that reads the current proposal set, so creating
    // the row here is enough — it will be picked up on the next run.
    await step.run("create-proposed-payment", async () => {
      const today = new Date().toISOString().slice(0, 10);
      let activationDate = today;

      if (subjectData.importedPaidThroughAt) {
        const d = new Date(subjectData.importedPaidThroughAt);
        d.setUTCFullYear(d.getUTCFullYear() + 1);
        const renewalDate = d.toISOString().slice(0, 10);
        if (renewalDate > today) {
          activationDate = renewalDate;
        }
      }

      await withCurrentReconfirmation(scope, (tx) =>
        createProposedPayment(subjectData.userId, activationDate, tx),
      );
    });

    // Step 5: Archive the admission confirmation PDF.
    const { driveFileId: confirmationFileDriveId } = await step.run(
      "archive-admission-confirmation",
      async () => {
        const subjectAddress = [
          subjectData.street,
          `${subjectData.zip} ${subjectData.city}`.trim(),
          subjectData.country,
        ]
          .filter(Boolean)
          .join(" · ");

        const { renderToBuffer } = await import("@react-pdf/renderer");
        const element = renderAdmissionConfirmationTemplate({
          legalMembershipId,
          subjectName,
          subjectAddress,
          board: [],
          activatedAt: new Date(subjectData.activatedAt),
          renderedAt: new Date(),
        });

        const buffer = Buffer.from(await renderToBuffer(element));

        return withCurrentReconfirmation(scope, () =>
          archiveLegalDocument({
            legalMembershipId,
            buffer,
            fileName: `admission-confirmation-${subjectData.firstName}-${subjectData.lastName}-${legalMembershipId}.pdf`,
            firstName: subjectData.firstName,
            lastName: subjectData.lastName,
          }),
        );
      },
    );

    // Step 6: Send confirmation email with both PDFs attached.
    await step.run("send-confirmation-email", async () => {
      if (!subjectData.email) {
        throw new Error(`Missing email for user ${subjectData.userId}`);
      }

      const attachments: NonNullable<
        Parameters<typeof sendEmail>[0]["attachments"]
      > = [];

      if (applicationFileDriveId) {
        attachments.push({
          filename: `membership-application-${subjectData.firstName}-${subjectData.lastName}-${legalMembershipId}.pdf`,
          content: await downloadArchivedDocument(applicationFileDriveId),
          contentType: "application/pdf",
        });
      }

      if (confirmationFileDriveId) {
        attachments.push({
          filename: `admission-confirmation-${subjectData.firstName}-${subjectData.lastName}-${legalMembershipId}.pdf`,
          content: await downloadArchivedDocument(confirmationFileDriveId),
          contentType: "application/pdf",
        });
      }

      await withCurrentReconfirmation(scope, async (_tx, email) => {
        if (email !== subjectData.email)
          throw new NonRetriableError("The reconfirmation recipient changed.");
        await sendEmail({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: subjectData.email,
          subject: "Your START Berlin membership is active",
          react: MembershipAdmissionConfirmedEmail({
            firstName: subjectData.firstName,
          }),
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      });
    });

    return { outcome: "reconfirmed", legalMembershipId };
  },
);

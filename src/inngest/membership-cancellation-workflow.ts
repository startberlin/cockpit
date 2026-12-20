import { and, eq } from "drizzle-orm";
import db from "@/db";
import {
  getApprovalRecipients,
  getFyiRecipients,
  getPositionAssignments,
} from "@/db/authority";
import {
  executeMembershipDeparture,
  legacyDepartureTenureId,
} from "@/db/membership-departure";
import { isMembershipTransitionOpen } from "@/db/membership-transitions";
import { user } from "@/db/schema/auth";
import { membershipTransitionRequest } from "@/db/schema/membership-transition-request";
import {
  finishWorkspaceDeparture,
  lockOpenDeparture,
  runWorkspaceDepartureStep,
  suspendDepartingAccount,
} from "@/db/workspace-offboarding";
import MembershipCancellationAcknowledgementNeededEmail from "@/emails/membership/cancellation/membership-cancellation-acknowledgement-needed";
import MembershipCancelledEmail from "@/emails/membership/cancellation/membership-cancelled";
import MembershipTerminationFyiEmail from "@/emails/membership/cancellation/membership-termination-fyi";
import { env } from "@/env";
import { writeAuditLog } from "@/lib/audit-log";
import { DEPARTMENT_NAMES } from "@/lib/departments";
import { sendEmail } from "@/lib/email";
import { cancelMembershipMandate } from "@/lib/gocardless/membership-cancellation";
import {
  deleteWorkspaceUser,
  lookupDepartingWorkspaceUser,
  suspendWorkspaceUser,
} from "@/lib/google-workspace/directory";
import { events, inngest } from "@/lib/inngest";
import { archiveLegalDocument } from "@/lib/legal-documents/drive-archive";
import { renderMembershipTransitionTemplate } from "@/lib/legal-documents/templates/membership-transition";
import { track } from "@/lib/posthog-server";
import { notifyUntil } from "./lib/step-loops";

export const membershipCancellationWorkflow = inngest.createFunction(
  {
    id: "membership-cancellation-workflow",
    name: "Membership Cancellation Workflow",
    triggers: [{ event: events.cancellationRequested }],
    idempotency: "event.data.transitionRequestId",
    cancelOn: [
      {
        event: events.cancellationRetracted.name,
        if: "async.data.transitionRequestId == event.data.transitionRequestId",
      },
    ],
  },
  async ({ event, step, runId }) => {
    const { userId, transitionRequestId, requiresAcknowledgement, reason } =
      event.data;

    // Step 1: Read and cache user data before any mutations.
    const userData = await step.run("read-user-data", async () => {
      if (
        !(await isMembershipTransitionOpen(
          userId,
          transitionRequestId,
          "cancellation",
        ))
      )
        return null;
      const userRecord = await db.query.user.findFirst({
        where: (u, { eq: eqFn }) => eqFn(u.id, userId),
        columns: {
          firstName: true,
          lastName: true,
          email: true,
          personalEmail: true,
          gocardlessMandateId: true,
          department: true,
        },
      });

      if (!userRecord) {
        throw new Error(`User not found: ${userId}`);
      }

      return {
        firstName: userRecord.firstName,
        lastName: userRecord.lastName,
        personalEmail: userRecord.personalEmail,
        startEmail: userRecord.email,
        mandateId: userRecord.gocardlessMandateId,
        department: userRecord.department,
      };
    });
    if (!userData) return { outcome: "closed", transitionRequestId };

    const { startEmail, mandateId, personalEmail } = userData;

    // Step 2: Acknowledgement step (self-service cancellations only).
    if (requiresAcknowledgement) {
      const subjectName = `${userData.firstName} ${userData.lastName}`.trim();
      const requestedAt = new Date().toISOString().substring(0, 10);

      const sendAckEmails = async (
        opts: { isReminder: boolean } = { isReminder: false },
      ) => {
        if (
          !(await isMembershipTransitionOpen(
            userId,
            transitionRequestId,
            "cancellation",
          ))
        )
          return;
        const positions = await getPositionAssignments();
        const recipients = getApprovalRecipients(
          positions,
          userId,
          userData.department,
        );
        // Non-board recipients can only be the dept head of the subject's
        // department (per getFyiRecipients), so department is non-null here.
        const subjectDepartmentLabel = userData.department
          ? DEPARTMENT_NAMES[userData.department]
          : null;
        const boardMemberIds = new Set(
          [
            positions.president,
            positions.vice_president,
            positions.head_of_finance,
          ].flatMap((p) => (p ? [p.userId] : [])),
        );

        const subjectPrefix = opts.isReminder ? "Reminder: " : "";
        await Promise.all(
          recipients
            .filter((r): r is typeof r & { email: string } => Boolean(r.email))
            .map((recipient) =>
              sendEmail({
                from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
                to: recipient.email,
                userId: recipient.userId,
                subject: `${subjectPrefix}Action required: acknowledge ${subjectName}'s membership cancellation`,
                react: MembershipCancellationAcknowledgementNeededEmail({
                  firstName: recipient.firstName,
                  subjectName,
                  requestedAt,
                  profileUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}/admin/tasks/acknowledge-cancellation/${userId}`,
                  receivingReason: boardMemberIds.has(recipient.userId)
                    ? "You're receiving this because you're a board member of START Berlin."
                    : `You're receiving this because you're the department head of ${subjectDepartmentLabel}.`,
                  isReminder: opts.isReminder,
                }),
              }),
            ),
        );
      };

      await notifyUntil(step, {
        id: "acknowledgement",
        terminateOn: {
          eventName: events.cancellationAcknowledged.name,
          match: "transitionRequestId",
        },
        timeoutDays: 7,
        remindEveryDays: 3,
        send: (index) => sendAckEmails({ isReminder: index > 0 }),
      });
    }

    // Read user state before cancellation for replay-safe before/after diff.
    const userBeforeCancellation = await step.run(
      "read-user-state-before-cancellation",
      async () => {
        const u = await db.query.user.findFirst({
          where: (u, { eq: eqFn }) => eqFn(u.id, userId),
          columns: { status: true, department: true, batchNumber: true },
        });
        return {
          status: u?.status ?? null,
          department: u?.department ?? null,
          batchNumber: u?.batchNumber ?? null,
        };
      },
    );

    // Step 3: Atomic cancellation transaction.
    const departure = await step.run("execute-cancellation-transaction", () =>
      executeMembershipDeparture({
        userId,
        requestId: transitionRequestId,
        type: "cancellation",
        runId,
      }),
    );
    if (departure?.applied === false) return;
    // Older runs checkpointed this step without a return value.
    const legalMembershipId = departure
      ? departure.legalMembershipId
      : legacyDepartureTenureId(userData);
    const hadLegalMembership = departure
      ? departure.hadLegalMembership
      : legalMembershipId !== null;
    if (legalMembershipId)
      await step.sendEvent("stop-ended-tenure", {
        name: events.membershipTenureEnded.name,
        data: { userId, legalMembershipId },
      });
    if (!departure) {
      await step.run("write-audit-log-cancelled", async () => {
        const subjectName =
          `${userData.firstName} ${userData.lastName}`.trim() || userId;
        await writeAuditLog({
          category: "membership",
          eventType: "membership.cancelled",
          subject: { id: userId, name: subjectName },
          metadata: {
            legalMembershipId,
            reason,
          },
          description:
            reason === "removed_by_board"
              ? "Removed by board"
              : "Self-requested",
        });
      });
    }

    // Step 4: Suspend Google Workspace account.
    const workspaceDeparture = {
      userId,
      transitionRequestId,
      startEmail,
      status: "cancelled" as const,
    };
    const suspended = workspaceDeparture.startEmail
      ? await step.run("suspend-google-account", () =>
          runWorkspaceDepartureStep(
            db,
            workspaceDeparture,
            "suspension",
            null,
            () =>
              suspendDepartingAccount(
                db,
                workspaceDeparture,
                lookupDepartingWorkspaceUser,
                suspendWorkspaceUser,
              ),
          ),
        )
      : null;

    // Step 5: Cancel GoCardless mandate.
    if (mandateId) {
      await step.run("cancel-gocardless-mandate", async () => {
        await cancelMembershipMandate(mandateId);
        await db
          .update(user)
          .set({
            gocardlessMandateId: null,
            gocardlessCustomerId: null,
            gocardlessSetupSessionId: null,
            gocardlessBillingRequestId: null,
          })
          .where(
            and(eq(user.id, userId), eq(user.gocardlessMandateId, mandateId)),
          );
      });
    }

    // Step 6: Generate and archive transition PDF.
    await step.run("generate-and-archive-pdf", async () => {
      const { renderToBuffer } = await import("@react-pdf/renderer");
      const pdfBuffer = await renderToBuffer(
        renderMembershipTransitionTemplate({
          legalMembershipId: legalMembershipId ?? "unknown",
          firstName: userData.firstName,
          lastName: userData.lastName,
          transitionType: "cancelled",
          transitionDate: new Date(),
          reason,
          renderedAt: new Date(),
        }),
      );

      if (legalMembershipId) {
        await archiveLegalDocument({
          legalMembershipId,
          buffer: Buffer.from(pdfBuffer),
          fileName: `membership-cancellation-${legalMembershipId}.pdf`,
          firstName: userData.firstName,
          lastName: userData.lastName,
        });
      }
    });

    // Step 7: Send confirmation email to cached personal email.
    if (personalEmail) {
      await step.run("send-cancellation-email", async () => {
        const subject = hadLegalMembership
          ? reason === "removed_by_board"
            ? "Your START Berlin membership has been terminated"
            : "Your START Berlin membership has ended"
          : reason === "removed_by_board"
            ? "You have been removed from START Berlin"
            : "Your START Berlin account has been closed";
        await sendEmail({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: personalEmail,
          subject,
          react: MembershipCancelledEmail({
            firstName: userData.firstName,
            keepInTouch: false,
            reason,
            hadLegalMembership,
          }),
        });
      });

      await step.run("capture-analytics-cancellation-email", async () => {
        track({
          distinctId: userId,
          event: "workflow_email_sent",
          properties: {
            email_type: "membership_cancelled",
            subject_id: userId,
          },
        });
      });
    }

    // Step 8: Notify board and department head that the membership has ended.
    // Per-recipient failures must not block downstream cleanup steps.
    await step.run("send-internal-fyi", async () => {
      const positions = await getPositionAssignments();
      const recipients = getFyiRecipients(
        positions,
        userId,
        userData.department,
      );
      const subjectName = `${userData.firstName} ${userData.lastName}`.trim();
      const terminatedOn = new Date().toISOString().substring(0, 10);
      const emailSubject = hadLegalMembership
        ? `FYI: ${subjectName}'s START Berlin membership has ended`
        : `FYI: ${subjectName} has been removed from START Berlin`;
      // Non-board recipients can only be the dept head of the subject's
      // department (per getFyiRecipients), so department is non-null here.
      const subjectDepartmentLabel = userData.department
        ? DEPARTMENT_NAMES[userData.department]
        : null;
      const boardMemberIds = new Set(
        [
          positions.president,
          positions.vice_president,
          positions.head_of_finance,
        ].flatMap((p) => (p ? [p.userId] : [])),
      );

      const results = await Promise.allSettled(
        recipients
          .filter((r): r is typeof r & { email: string } => Boolean(r.email))
          .map((recipient) =>
            sendEmail({
              from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
              to: recipient.email,
              userId: recipient.userId,
              subject: emailSubject,
              react: MembershipTerminationFyiEmail({
                firstName: recipient.firstName,
                subjectName,
                terminatedOn,
                context: reason,
                hadLegalMembership,
                receivingReason: boardMemberIds.has(recipient.userId)
                  ? "You're receiving this because you're a board member of START Berlin."
                  : `You're receiving this because you're the department head of ${subjectDepartmentLabel}.`,
              }),
            }),
          ),
      );

      for (const r of results) {
        if (r.status === "rejected") {
          console.error("[send-internal-fyi] email send failed", r.reason);
        }
      }
    });

    // Step 10: Fire group reconciliation to remove from all Google groups.
    await step.sendEvent("fire-group-reconciliation", {
      name: events.cockpitUserUpdated.name,
      data: { id: userId },
    });

    await step.sendEvent("sync-system-groups-after-cancellation", {
      name: events.userSystemGroupsSync.name,
      data: {
        userId,
        before: userBeforeCancellation,
        after: {
          status: "cancelled",
          department: userBeforeCancellation.department,
          batchNumber: userBeforeCancellation.batchNumber,
        },
      },
    });

    // Step 11: Erase personal data and mark request executed.
    await step.run("erase-personal-data", async () => {
      await db.transaction(async (tx) => {
        const request = await lockOpenDeparture(
          tx,
          userId,
          transitionRequestId,
          true,
        );
        if (request.status === "executed") return;
        await tx
          .update(user)
          .set({
            personalEmail: null,
            phone: null,
            street: null,
            city: null,
            state: null,
            zip: null,
            country: null,
            birthDate: null,
            image: null,
            eventInviteEmail: null,
            eventEmailPreference: null,
            dataLastConfirmedAt: null,
            department: null,
            memberSinceDate: null,
          })
          .where(eq(user.id, userId));

        await tx
          .update(membershipTransitionRequest)
          .set({ status: "executed" })
          .where(eq(membershipTransitionRequest.id, transitionRequestId));
      });
    });

    // Step 12: Wait 7 days before hard-deleting the workspace account.
    if (suspended?.status === "manual_review")
      return {
        outcome: workspaceDeparture.status,
        transitionRequestId,
        workspaceCleanup: "manual_review",
      };
    await step.sleep("wait-7d-before-deletion", "7d");

    // Step 13: Hard-delete Google Workspace account.
    if (workspaceDeparture.startEmail) {
      const cleanup = await step.run("hard-delete-google-account", () =>
        runWorkspaceDepartureStep(
          db,
          workspaceDeparture,
          "deletion",
          suspended?.workspaceId,
          () =>
            finishWorkspaceDeparture(db, workspaceDeparture, {
              workspaceId: suspended?.workspaceId,
              lookup: lookupDepartingWorkspaceUser,
              remove: deleteWorkspaceUser,
            }),
        ),
      );
      if (cleanup?.status === "manual_review")
        return {
          outcome: workspaceDeparture.status,
          transitionRequestId,
          workspaceCleanup: "manual_review",
        };
    }

    // Also finishes runs that already checkpointed the old deletion step.
    await step.run("null-start-email", () =>
      finishWorkspaceDeparture(db, workspaceDeparture),
    );
  },
);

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
import MembershipCancelledEmail from "@/emails/membership/cancellation/membership-cancelled";
import MembershipTerminationFyiEmail from "@/emails/membership/cancellation/membership-termination-fyi";
import MembershipSupportingAlumniConfirmedEmail from "@/emails/membership/transition/membership-supporting-alumni-confirmed";
import MembershipTransitionAcknowledgementNeededEmail from "@/emails/membership/transition/membership-transition-acknowledgement-needed";
import MembershipTransitionApprovalNeededEmail from "@/emails/membership/transition/membership-transition-approval-needed";
import MembershipTransitionRejectedEmail from "@/emails/membership/transition/membership-transition-rejected";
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

export const membershipTransitionWorkflow = inngest.createFunction(
  {
    id: "membership-transition-workflow",
    name: "Membership Transition Workflow",
    triggers: [{ event: events.transitionRequested }],
    idempotency: "event.data.transitionRequestId",
    cancelOn: [
      {
        event: events.transitionRetracted.name,
        if: "async.data.transitionRequestId == event.data.transitionRequestId",
      },
    ],
  },
  async ({ event, step, runId }) => {
    const { userId, transitionRequestId, type, keepPersonalEmail } = event.data;

    // Step 1: Read user data needed for execution.
    const requestData = await step.run("read-request-data", async () => {
      if (
        !(await isMembershipTransitionOpen(userId, transitionRequestId, type))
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
          status: true,
        },
      });

      if (!userRecord) {
        throw new Error(`User not found: ${userId}`);
      }

      return {
        firstName: userRecord.firstName,
        lastName: userRecord.lastName,
        startEmail: userRecord.email,
        personalEmail: userRecord.personalEmail,
        mandateId: userRecord.gocardlessMandateId,
        department: userRecord.department,
        status: userRecord.status,
      };
    });
    if (!requestData) return { outcome: "closed", transitionRequestId };

    // Supporting alumni transitioning to alumni do not require board
    // approval, only acknowledgement, with a 7-day auto-execute timer
    // (mirroring self-service cancellation).
    const isSupportingAlumniDeparture =
      type === "alumni_request" && requestData.status === "supporting_alumni";

    // Step 2: Notify board / department head, then wait for either
    // an explicit decision (approval flow, 30-day budget) or an
    // acknowledgement (supporting_alumni → alumni, 7-day auto-execute).
    const subjectName =
      `${requestData.firstName} ${requestData.lastName}`.trim() || userId;
    const requestedAt = new Date().toISOString().substring(0, 10);

    const sendApprovalEmails = async (
      opts: { isReminder: boolean } = { isReminder: false },
    ) => {
      if (
        !(await isMembershipTransitionOpen(userId, transitionRequestId, type))
      )
        return;
      const positions = await getPositionAssignments();
      const recipients = getApprovalRecipients(
        positions,
        userId,
        requestData.department,
      );
      // Non-board recipients can only be the dept head of the subject's
      // department (per getApprovalRecipients), so department is non-null here.
      const subjectDepartmentLabel = requestData.department
        ? DEPARTMENT_NAMES[requestData.department]
        : null;
      const boardMemberIds = new Set(
        [
          positions.president,
          positions.vice_president,
          positions.head_of_finance,
        ].flatMap((p) => (p ? [p.userId] : [])),
      );

      const isAck = isSupportingAlumniDeparture;
      const label = type === "alumni_request" ? "alumni" : "supporting alumni";
      const subjectPrefix = opts.isReminder ? "Reminder: " : "";
      const subjectLine = isAck
        ? `${subjectPrefix}Action required: acknowledge ${subjectName}'s transition to alumni`
        : `${subjectPrefix}Action required: review ${subjectName}'s transition to ${label}`;

      const recipientsWithEmail = recipients.filter(
        (r): r is typeof r & { email: string } => Boolean(r.email),
      );

      await Promise.all(
        recipientsWithEmail.map((recipient) => {
          const receivingReason = boardMemberIds.has(recipient.userId)
            ? "You're receiving this because you're a board member of START Berlin."
            : `You're receiving this because you're the department head of ${subjectDepartmentLabel}.`;

          return sendEmail({
            from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
            to: recipient.email,
            subject: subjectLine,
            react: isAck
              ? MembershipTransitionAcknowledgementNeededEmail({
                  firstName: recipient.firstName,
                  subjectName,
                  requestedAt,
                  profileUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}/admin/tasks/approve-alumni/${userId}`,
                  receivingReason,
                  isReminder: opts.isReminder,
                })
              : MembershipTransitionApprovalNeededEmail({
                  firstName: recipient.firstName,
                  subjectName,
                  transitionType: type,
                  requestedAt,
                  profileUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}/admin/tasks/approve-alumni/${userId}`,
                  receivingReason,
                  isReminder: opts.isReminder,
                }),
          });
        }),
      );
    };

    let decidedByUserId: string | null = null;

    if (isSupportingAlumniDeparture) {
      const ackEvent = (await notifyUntil(step, {
        id: "acknowledgement",
        terminateOn: {
          eventName: events.transitionAcknowledged.name,
          match: "transitionRequestId",
        },
        timeoutDays: 7,
        remindEveryDays: 3,
        send: (index) => sendApprovalEmails({ isReminder: index > 0 }),
      })) as Awaited<ReturnType<typeof step.waitForEvent>> | null;

      if (ackEvent !== null) {
        decidedByUserId = ackEvent.data.acknowledgedByUserId as string;
      }
      // Whether acknowledged or timed out, fall through to alumni execution.
    } else {
      const decisionEvent = (await notifyUntil(step, {
        id: "decision",
        terminateOn: {
          eventName: events.transitionDecided.name,
          match: "transitionRequestId",
        },
        timeoutDays: 30,
        remindEveryDays: 3,
        send: (index) => sendApprovalEmails({ isReminder: index > 0 }),
      })) as Awaited<ReturnType<typeof step.waitForEvent>> | null;

      // Step 3a: Timeout. Mark expired and notify via START Berlin email.
      if (decisionEvent === null) {
        const changed = await step.run("mark-request-expired", async () => {
          const [row] = await db
            .update(membershipTransitionRequest)
            .set({ status: "expired" })
            .where(
              and(
                eq(membershipTransitionRequest.id, transitionRequestId),
                eq(membershipTransitionRequest.status, "pending"),
              ),
            )
            .returning({ id: membershipTransitionRequest.id });
          return Boolean(row);
        });

        if (changed === false)
          return { outcome: "closed", transitionRequestId };

        if (requestData.startEmail) {
          const startEmail = requestData.startEmail;
          await step.run("send-expiry-notification", async () => {
            await sendEmail({
              from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
              to: startEmail,
              subject: "Your transition request was not approved at this time",
              react: MembershipTransitionRejectedEmail({
                firstName: requestData.firstName,
                transitionType: type,
              }),
            });
          });

          await step.run("capture-analytics-expiry-email", async () => {
            track({
              distinctId: userId,
              event: "workflow_email_sent",
              properties: {
                email_type: "membership_transition_expired",
                subject_id: userId,
              },
            });
          });
        }

        return { outcome: "expired", transitionRequestId };
      }

      // Step 3b: Rejected. Mark and notify via START Berlin email.
      if (decisionEvent.data.decision === "rejected") {
        const changed = await step.run("mark-request-rejected", async () => {
          const [row] = await db
            .update(membershipTransitionRequest)
            .set({
              status: "expired",
              decidedAt: new Date(),
              decidedByUserId: decisionEvent.data.decidedByUserId,
            })
            .where(
              and(
                eq(membershipTransitionRequest.id, transitionRequestId),
                eq(membershipTransitionRequest.status, "pending"),
              ),
            )
            .returning({ id: membershipTransitionRequest.id });
          return Boolean(row);
        });

        if (changed === false)
          return { outcome: "closed", transitionRequestId };

        if (requestData.startEmail) {
          const startEmail = requestData.startEmail;
          await step.run("send-rejection-notification", async () => {
            await sendEmail({
              from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
              to: startEmail,
              subject: "Your transition request was not approved at this time",
              react: MembershipTransitionRejectedEmail({
                firstName: requestData.firstName,
                transitionType: type,
              }),
            });
          });

          await step.run("capture-analytics-rejection-email", async () => {
            track({
              distinctId: userId,
              event: "workflow_email_sent",
              properties: {
                email_type: "membership_transition_rejected",
                subject_id: userId,
              },
            });
          });
        }

        await step.run("write-audit-log-transition-rejected", async () => {
          await writeAuditLog({
            category: "membership",
            eventType: "membership.transition_rejected",
            subject: { id: userId, name: subjectName },
            metadata: { type, transitionRequestId },
            description:
              type === "alumni_request"
                ? "Alumni request"
                : "Supporting alumni request",
          });
        });

        return { outcome: "rejected", transitionRequestId };
      }

      decidedByUserId = decisionEvent.data.decidedByUserId as string;

      // Step 4: Approved. Supporting alumni branch terminates here. Alumni
      // requests fall through to the alumni execution below (shared with the
      // supporting-alumni-departure acknowledgement path).
      if (type === "supporting_alumni_request") {
        // Read user state before the transition for replay-safe before/after diff.
        const userBeforeTransition = await step.run(
          "read-user-state-before-transition",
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

        // Supporting alumni: status change only, Google + mandate unchanged.
        await step.run("execute-supporting-alumni-transition", async () => {
          await db.transaction(async (tx) => {
            await tx
              .update(user)
              .set({
                status: "supporting_alumni",
                department: null,
                participationPausedAt: null,
              })
              .where(eq(user.id, userId));

            await tx
              .update(membershipTransitionRequest)
              .set({
                status: "executed",
                decidedAt: new Date(),
                decidedByUserId,
              })
              .where(eq(membershipTransitionRequest.id, transitionRequestId));
          });
        });

        if (requestData.startEmail) {
          const startEmail = requestData.startEmail;
          await step.run("send-supporting-alumni-confirmation", async () => {
            await sendEmail({
              from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
              to: startEmail,
              subject: "Welcome to Supporting Alumni at START Berlin",
              react: MembershipSupportingAlumniConfirmedEmail({
                firstName: requestData.firstName,
              }),
            });
          });

          await step.run(
            "capture-analytics-supporting-alumni-email",
            async () => {
              track({
                distinctId: userId,
                event: "workflow_email_sent",
                properties: {
                  email_type: "membership_transition_supporting_alumni",
                  subject_id: userId,
                },
              });
            },
          );
        }

        await step.sendEvent("fire-group-reconciliation", {
          name: events.cockpitUserUpdated.name,
          data: { id: userId },
        });

        await step.sendEvent("sync-system-groups-after-supporting-alumni", {
          name: events.userSystemGroupsSync.name,
          data: {
            userId,
            before: userBeforeTransition,
            after: {
              status: "supporting_alumni",
              department: null,
              batchNumber: userBeforeTransition.batchNumber,
            },
          },
        });

        await step.run("write-audit-log-supporting-alumni", async () => {
          await writeAuditLog({
            category: "membership",
            eventType: "membership.transition_completed",
            subject: { id: userId, name: subjectName },
            metadata: {
              type: "supporting_alumni_request",
              transitionRequestId,
            },
            description: "To supporting alumni",
          });
        });

        return { outcome: "supporting_alumni", transitionRequestId };
      }
    }

    // Alumni request: full exit sequence.

    // Read user state before alumni transition for replay-safe before/after diff.
    const userBeforeAlumniTransition = await step.run(
      "read-user-state-before-alumni-transition",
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

    // Step 5: Atomic alumni transition transaction.
    const departure = await step.run("execute-alumni-transition", () =>
      executeMembershipDeparture({
        userId,
        requestId: transitionRequestId,
        type: "alumni_request",
        runId,
        decidedByUserId,
      }),
    );
    if (departure?.applied === false)
      return { outcome: "closed", transitionRequestId };
    const legalMembershipId = departure
      ? departure.legalMembershipId
      : legacyDepartureTenureId(requestData);
    const hadLegalMembership = departure
      ? departure.hadLegalMembership
      : legalMembershipId !== null;
    if (legalMembershipId)
      await step.sendEvent("stop-ended-tenure", {
        name: events.membershipTenureEnded.name,
        data: { userId, legalMembershipId },
      });

    // Step 6: Suspend Google account.
    const workspaceDeparture = {
      userId,
      transitionRequestId,
      startEmail: requestData.startEmail,
      status: "alumni" as const,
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

    // Step 7: Cancel GoCardless mandate.
    if (requestData.mandateId) {
      const mandateId = requestData.mandateId;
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

    // Step 8: Generate and archive cancellation PDF.
    await step.run("generate-and-archive-pdf", async () => {
      const { renderToBuffer } = await import("@react-pdf/renderer");
      const pdfBuffer = await renderToBuffer(
        renderMembershipTransitionTemplate({
          legalMembershipId: legalMembershipId ?? "unknown",
          firstName: requestData.firstName,
          lastName: requestData.lastName,
          transitionType: "cancelled",
          transitionDate: new Date(),
          reason: "resigned",
          renderedAt: new Date(),
        }),
      );

      if (legalMembershipId) {
        await archiveLegalDocument({
          legalMembershipId,
          buffer: Buffer.from(pdfBuffer),
          fileName: `membership-cancellation-${legalMembershipId}.pdf`,
          firstName: requestData.firstName,
          lastName: requestData.lastName,
        });
      }
    });

    // Step 9: Send confirmation email using cached personal email.
    if (requestData.personalEmail) {
      const personalEmail = requestData.personalEmail;
      await step.run("send-cancellation-email", async () => {
        await sendEmail({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: personalEmail,
          subject: hadLegalMembership
            ? "Your START Berlin membership has ended"
            : "Your START Berlin account has been closed",
          react: MembershipCancelledEmail({
            firstName: requestData.firstName,
            keepInTouch: keepPersonalEmail,
            hadLegalMembership,
            reason: "resigned",
          }),
        });
      });

      await step.run(
        "capture-analytics-alumni-cancellation-email",
        async () => {
          track({
            distinctId: userId,
            event: "workflow_email_sent",
            properties: {
              email_type: "membership_transition_alumni",
              subject_id: userId,
            },
          });
        },
      );
    }

    // Step 10: Notify board and department head of the alumni transition.
    // Per-recipient failures must not block downstream cleanup steps.
    await step.run("send-internal-fyi", async () => {
      const positions = await getPositionAssignments();
      const recipients = getFyiRecipients(
        positions,
        userId,
        requestData.department,
      );
      const subjectName =
        `${requestData.firstName} ${requestData.lastName}`.trim();
      const terminatedOn = new Date().toISOString().substring(0, 10);
      // Non-board recipients can only be the dept head of the subject's
      // department (per getFyiRecipients), so department is non-null here.
      const subjectDepartmentLabel = requestData.department
        ? DEPARTMENT_NAMES[requestData.department]
        : null;
      const boardMemberIds = new Set(
        [
          positions.president,
          positions.vice_president,
          positions.head_of_finance,
        ].flatMap((p) => (p ? [p.userId] : [])),
      );

      const recipientsWithEmail = recipients.filter(
        (r): r is typeof r & { email: string } => Boolean(r.email),
      );

      const results = await Promise.allSettled(
        recipientsWithEmail.map((recipient) =>
          sendEmail({
            from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
            to: recipient.email,
            subject: hadLegalMembership
              ? `FYI: ${subjectName}'s START Berlin membership has ended`
              : `FYI: ${subjectName} has moved to alumni`,
            react: MembershipTerminationFyiEmail({
              firstName: recipient.firstName,
              subjectName,
              terminatedOn,
              context: "alumni",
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

    // Step 11: Fire group reconciliation.
    await step.sendEvent("fire-group-reconciliation-alumni", {
      name: events.cockpitUserUpdated.name,
      data: { id: userId },
    });

    await step.sendEvent("sync-system-groups-after-alumni", {
      name: events.userSystemGroupsSync.name,
      data: {
        userId,
        before: userBeforeAlumniTransition,
        after: {
          status: "alumni",
          department: userBeforeAlumniTransition.department,
          batchNumber: userBeforeAlumniTransition.batchNumber,
        },
      },
    });

    if (!departure) {
      await step.run("write-audit-log-alumni", async () => {
        await writeAuditLog({
          category: "membership",
          eventType: "membership.transition_completed",
          subject: { id: userId, name: subjectName },
          metadata: { type: "alumni_request", transitionRequestId },
          description: "To alumni",
        });
      });
    }

    // Step 12: Erase personal data (personal email optionally preserved).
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
            personalEmail: keepPersonalEmail ? undefined : null,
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

    // Step 13: Wait 7 days before hard-deleting workspace account.
    if (suspended?.status === "manual_review")
      return {
        outcome: workspaceDeparture.status,
        transitionRequestId,
        workspaceCleanup: "manual_review",
      };
    await step.sleep("wait-7d-before-deletion", "7d");

    // Step 14: Hard-delete Google Workspace account.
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

    return { outcome: "alumni", transitionRequestId };
  },
);

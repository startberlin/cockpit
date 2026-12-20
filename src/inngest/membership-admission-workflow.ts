import { and, eq, exists, inArray, isNull, or } from "drizzle-orm";
import db from "@/db";
import { getPositionAssignments } from "@/db/authority";
import { lockMembershipUser } from "@/db/membership";
import { user } from "@/db/schema/auth";
import { legalMembership } from "@/db/schema/legal-membership";
import { membershipApplication } from "@/db/schema/membership-application";
import BoardResolutionTaskAssignedEmail from "@/emails/board-resolution/board-resolution-task-assigned";
import MembershipAdmissionCompletedBoardEmail from "@/emails/membership/admission/membership-admission-completed-board";
import MembershipAdmissionConfirmedEmail from "@/emails/membership/admission/membership-admission-confirmed";
import MembershipApplicationSubmittedEmail from "@/emails/membership/admission/membership-application-submitted";
import { env } from "@/env";
import { writeAuditLog } from "@/lib/audit-log";
import {
  computeResolutionRoles,
  computeVoteOutcome,
  type VoteOutcome,
} from "@/lib/board-resolution-rules";
import { DEPARTMENT_NAMES } from "@/lib/departments";
import { sendEmail } from "@/lib/email";
import { events, inngest } from "@/lib/inngest";
import {
  archiveLegalDocument,
  downloadArchivedDocument,
} from "@/lib/legal-documents/drive-archive";
import { renderAdmissionConfirmationTemplate } from "@/lib/legal-documents/templates/admission-confirmation";
import { renderBoardResolutionTemplate } from "@/lib/legal-documents/templates/board-resolution";
import { ROLE_DISPLAY } from "@/lib/legal-documents/templates/brand";
import { getProposalSubjectBlockReason } from "@/lib/membership-proposal";
import { track } from "@/lib/posthog-server";
import { isActiveCockpitStatus } from "@/lib/user-status";
import { archiveMembershipApplicationPdf } from "./lib/archive-application-pdf";
import { notifyAdmissionApplicant } from "./lib/notify-admission-applicant";

export const membershipAdmissionWorkflow = inngest.createFunction(
  {
    id: "membership-admission-workflow",
    name: "Membership Admission Workflow",
    // Dedupe concurrent starts for the same tenure: a double-submitted proposal
    // can emit `admissionWorkflowStarted` twice before `inngestRunId` is written
    // back, which would otherwise spawn two parallel runs (and duplicate emails).
    idempotency: "event.data.legalMembershipId",
    triggers: [{ event: events.admissionWorkflowStarted }],
    cancelOn: [
      {
        event: events.membershipTenureEnded.name,
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      },
    ],
  },
  async ({ event, step, runId }) => {
    const { legalMembershipId, subjectUserId } = event.data;

    // Step 1: Store the Inngest run ID and load the subject user.
    const subject = await step.run("store-inngest-run-id", async () => {
      const subjectUser = await db.query.user.findFirst({
        where: eq(user.id, subjectUserId),
        columns: {
          firstName: true,
          lastName: true,
          email: true,
          status: true,
          legalMembershipState: true,
        },
      });
      if (!subjectUser || getProposalSubjectBlockReason(subjectUser))
        return null;

      const [claimed] = await db
        .update(legalMembership)
        .set({ inngestRunId: runId })
        .where(
          and(
            eq(legalMembership.id, legalMembershipId),
            eq(legalMembership.userId, subjectUserId),
            eq(legalMembership.status, "admission_pending"),
            or(
              isNull(legalMembership.inngestRunId),
              eq(legalMembership.inngestRunId, runId),
            ),
          ),
        )
        .returning({ id: legalMembership.id });
      return claimed ? subjectUser : null;
    });
    if (!subject) return { outcome: "closed", legalMembershipId };

    const subjectName =
      subject.firstName || subject.lastName
        ? `${subject.firstName} ${subject.lastName}`.trim()
        : subjectUserId;

    // Steps 1b–4: Collect board votes. Send the "Action required" notice once,
    // then wait for votes — re-tallying from the database after each one — and
    // send a reminder to still-pending participants every 7 days of inactivity,
    // until a decision is reached or the 90-day budget is exhausted.
    //
    // A single vote must NOT restart the notification (which would re-send the
    // "Action required" email to the other participants); it only triggers a
    // re-evaluation and resumes waiting for the next vote.
    const VOTE_TOTAL_DAYS = 90;
    const VOTE_INTERVAL_DAYS = 7;

    // Load the still-pending recipients: board participants who haven't voted.
    const loadPendingRecipients = async () => {
      const lm = await db.query.legalMembership.findFirst({
        where: and(
          eq(legalMembership.id, legalMembershipId),
          eq(legalMembership.status, "admission_pending"),
        ),
        columns: { boardParticipants: true, boardVotes: true },
      });
      const voted = new Set((lm?.boardVotes ?? []).map((v) => v.voterUserId));
      const pendingIds = (lm?.boardParticipants ?? [])
        .map((p) => p.userId)
        .filter((id) => id !== subjectUserId && !voted.has(id));
      if (pendingIds.length === 0) return [];

      const pendingUsers = await db.query.user.findMany({
        where: (u, { inArray }) => inArray(u.id, pendingIds),
        columns: { id: true, email: true, firstName: true },
      });
      return pendingUsers.filter((u) => u.email);
    };

    // Email each still-pending participant in its own step, so a failure partway
    // through a batch retries only the failed recipient instead of re-sending to
    // everyone who already received the notice. `phase` ("initial" or
    // "reminder-<n>") keys the step IDs so they stay unique and replay-stable.
    const sendVoteNotifications = async (
      phase: string,
      isReminder: boolean,
    ) => {
      const recipients = await step.run(
        `load-vote-recipients-${phase}`,
        loadPendingRecipients,
      );
      for (const u of recipients) {
        await step.run(`send-vote-${phase}-${u.id}`, async () => {
          if (!u.email) return;
          await sendEmail({
            from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
            to: u.email,
            userId: u.id,
            subject: isReminder
              ? `Reminder: vote on ${subjectName}'s membership`
              : `Action required: vote on ${subjectName}'s membership`,
            react: BoardResolutionTaskAssignedEmail({
              firstName: u.firstName ?? "",
              subjectName,
              resolutionUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}/admin/tasks/vote-admission/${legalMembershipId}`,
              isReminder,
            }),
          });
        });
      }
    };

    const evaluateVotes = async (): Promise<VoteOutcome | "closed"> => {
      const lm = await db.query.legalMembership.findFirst({
        where: (l, { eq: eqFn }) => eqFn(l.id, legalMembershipId),
        columns: { boardVotes: true, status: true },
      });
      if (lm?.status !== "admission_pending") return "closed";
      const votes = (lm.boardVotes ?? []).filter(
        (v) => v.voterUserId !== subjectUserId,
      );
      return computeVoteOutcome(votes.map((v) => v.value));
    };

    // Evaluate first, then send the initial "Action required" notice only while
    // the vote is still open — so we never email participants about a resolution
    // that is already decided. Sent exactly once for the whole tenure.
    let resolution: VoteOutcome | "closed" = await step.run(
      "evaluate-votes-initial",
      evaluateVotes,
    );

    if (resolution === "pending") {
      await sendVoteNotifications("initial", false);
    }

    // `elapsed` only advances on a reminder-interval timeout, not when a vote
    // wakes the wait early — so the deadline is effectively "90 days without a
    // vote". Votes are finite (one per participant), so the loop stays bounded;
    // this is already stricter than the previous per-round 90-day budget.
    let elapsed = 0;
    let iteration = 0;

    while (resolution === "pending" && elapsed < VOTE_TOTAL_DAYS) {
      const wait = Math.min(VOTE_INTERVAL_DAYS, VOTE_TOTAL_DAYS - elapsed);
      const voteEvent = await step.waitForEvent(
        `wait-board-vote-${iteration}`,
        {
          event: events.boardVoteCast.name,
          timeout: `${wait}d`,
          if: "async.data.legalMembershipId == event.data.legalMembershipId",
        },
      );

      // Re-tally from the database (the source of truth) on every wake-up,
      // whether a vote arrived or the interval timed out, so the outcome stays
      // correct even if a vote event was missed.
      resolution = await step.run(`evaluate-votes-${iteration}`, evaluateVotes);

      if (voteEvent === null) {
        elapsed += wait;
        if (resolution === "pending" && elapsed < VOTE_TOTAL_DAYS) {
          await sendVoteNotifications(`reminder-${iteration}`, true);
        }
      }

      iteration += 1;
    }

    if (resolution === "closed")
      return { outcome: "closed", legalMembershipId };

    if (resolution === "pending") {
      await step.run("vote-timeout-to-manual-followup", async () => {
        await db
          .update(legalMembership)
          .set({ status: "manual_followup" })
          .where(
            and(
              eq(legalMembership.id, legalMembershipId),
              eq(legalMembership.status, "admission_pending"),
            ),
          );
      });
      return { outcome: "timeout", legalMembershipId };
    }

    // Defensive fallback: today `computeVoteOutcome` only returns "approved" or
    // "pending" (and "pending" is handled above), so this is currently
    // unreachable. It is kept so that if the rules ever gain a rejection outcome,
    // an unexpected resolution routes to human review instead of being treated
    // as an approval.
    if (resolution !== "approved") {
      await step.run("unresolved-to-manual-followup", async () => {
        await db
          .update(legalMembership)
          .set({ status: "manual_followup" })
          .where(
            and(
              eq(legalMembership.id, legalMembershipId),
              eq(legalMembership.status, "admission_pending"),
            ),
          );
      });
      return { outcome: "unresolved", legalMembershipId };
    }

    await step.run("mark-application-pending", async () => {
      await db
        .update(legalMembership)
        .set({ status: "application_pending" })
        .where(
          and(
            eq(legalMembership.id, legalMembershipId),
            eq(legalMembership.status, "admission_pending"),
          ),
        );
    });

    // Keep the existing step IDs for admissions already waiting for an application.
    // Recheck the personal submission on every wake in case its event was missed.
    let days = 0;
    for (; days < 90; days += 3) {
      const state = await step.run(`send-application-${days}d`, () =>
        notifyAdmissionApplicant(legalMembershipId, subjectUserId, days > 0),
      );
      if (state === "closed") return { outcome: "closed", legalMembershipId };
      if (state === "submitted") break;
      const submitted = await step.waitForEvent(`wait-application-${days}d`, {
        event: events.applicationSubmitted.name,
        timeout: "3d",
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      });
      if (submitted) break;
    }

    if (days === 90) {
      const expired = await step.run(
        "application-timeout-to-manual-followup",
        async () => {
          const [row] = await db
            .update(legalMembership)
            .set({ status: "manual_followup" })
            .where(
              and(
                eq(legalMembership.id, legalMembershipId),
                eq(legalMembership.status, "application_pending"),
              ),
            )
            .returning({ id: legalMembership.id });
          return Boolean(row);
        },
      );
      if (expired !== false)
        return { outcome: "application_timeout", legalMembershipId };
    }

    const processing = await step.run("mark-processing", () =>
      db.transaction(async (tx) => {
        const person = await lockMembershipUser(tx, subjectUserId);
        if (!person || !isActiveCockpitStatus(person.status)) return false;
        const [accepted] = await tx
          .update(legalMembership)
          .set({ status: "processing" })
          .where(
            and(
              eq(legalMembership.id, legalMembershipId),
              eq(legalMembership.userId, subjectUserId),
              inArray(legalMembership.status, [
                "application_pending",
                "processing",
              ]),
              exists(
                tx
                  .select({ id: membershipApplication.id })
                  .from(membershipApplication)
                  .where(
                    and(
                      eq(
                        membershipApplication.legalMembershipId,
                        legalMembershipId,
                      ),
                      eq(membershipApplication.subjectUserId, subjectUserId),
                      eq(membershipApplication.status, "submitted"),
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: legalMembership.id });
        if (!accepted) return false;
        await tx
          .update(user)
          .set({ legalMembershipState: "active_member" })
          .where(eq(user.id, subjectUserId));
        return true;
      }),
    );
    if (processing === false) return { outcome: "closed", legalMembershipId };

    // Step 9a: Render and archive board resolution PDF.
    // Returns driveFileId — Inngest caches this for downstream steps.
    const { driveFileId: boardResolutionFileDriveId } = await step.run(
      "archive-board-resolution",
      async () => {
        const lm = await db.query.legalMembership.findFirst({
          where: (l, { eq: eqFn }) => eqFn(l.id, legalMembershipId),
          columns: {
            boardResolutionText: true,
            boardResolutionHash: true,
            boardParticipants: true,
            boardVotes: true,
          },
        });

        if (!lm?.boardResolutionText || !lm.boardResolutionHash) {
          throw new Error(
            `No board resolution data found for ${legalMembershipId}`,
          );
        }

        const participants = lm.boardParticipants ?? [];
        const votes = lm.boardVotes ?? [];

        const participantIds = participants.map((p) => p.userId);
        const participantUsers =
          participantIds.length > 0
            ? await db.query.user.findMany({
                where: (u, { inArray }) => inArray(u.id, participantIds),
                columns: {
                  id: true,
                  firstName: true,
                  lastName: true,
                },
              })
            : [];

        const userNameById = new Map(
          participantUsers.map((u) => [
            u.id,
            { firstName: u.firstName, lastName: u.lastName },
          ]),
        );

        const mappedParticipants = participants.map((p) => {
          const names = userNameById.get(p.userId);
          return {
            userId: p.userId,
            name: names
              ? `${names.firstName} ${names.lastName}`.trim()
              : p.userId,
            officerFunction: p.officerFunction,
          };
        });

        const mappedVotes = votes.map((v) => {
          const voterNames = userNameById.get(v.voterUserId);
          return {
            voterUserId: v.voterUserId,
            voterName: voterNames
              ? `${voterNames.firstName} ${voterNames.lastName}`.trim()
              : v.voterUserId,
            value: v.value,
            castAt: new Date(v.castAt),
          };
        });

        const roles = computeResolutionRoles(
          participants.map((p) => ({
            userId: p.userId,
            officerFunction: p.officerFunction,
          })),
          votes.map((v) => ({ voterUserId: v.voterUserId, value: v.value })),
        );

        if (!roles) {
          throw new Error(
            `Cannot determine Sitzungsleiter/Protokollführer for ${legalMembershipId}: fewer than 2 yes-voting participants found`,
          );
        }

        const sitzungsleiterNames = userNameById.get(
          roles.sitzungsleiter.userId,
        );
        const protokollfuehrerNames = userNameById.get(
          roles.protokollfuehrer.userId,
        );

        const { renderToBuffer } = await import("@react-pdf/renderer");
        const element = renderBoardResolutionTemplate({
          legalMembershipId,
          resolutionId: legalMembershipId,
          resolutionText: lm.boardResolutionText,
          resolutionTextHash: lm.boardResolutionHash,
          subjectName,
          sitzungsleiter: {
            name: sitzungsleiterNames
              ? `${sitzungsleiterNames.firstName} ${sitzungsleiterNames.lastName}`.trim()
              : roles.sitzungsleiter.userId,
            officerFunction: roles.sitzungsleiter.officerFunction,
          },
          protokollfuehrer: {
            name: protokollfuehrerNames
              ? `${protokollfuehrerNames.firstName} ${protokollfuehrerNames.lastName}`.trim()
              : roles.protokollfuehrer.userId,
            officerFunction: roles.protokollfuehrer.officerFunction,
          },
          participants: mappedParticipants,
          votes: mappedVotes,
          renderedAt: new Date(),
        });

        const buffer = Buffer.from(await renderToBuffer(element));

        return archiveLegalDocument({
          legalMembershipId,
          buffer,
          fileName: `board-resolution-${subject.firstName}-${subject.lastName}-${legalMembershipId}.pdf`,
          firstName: subject.firstName,
          lastName: subject.lastName,
        });
      },
    );

    // Step 9b: Render and archive membership application PDF.
    const { driveFileId: applicationFileDriveId } = await step.run(
      "archive-membership-application",
      async () => {
        const application = await db.query.membershipApplication.findFirst({
          where: (ma, { eq: eqFn }) =>
            eqFn(ma.legalMembershipId, legalMembershipId),
        });

        if (!application) {
          throw new Error(
            `No membership_application found for ${legalMembershipId}`,
          );
        }

        if (application.subjectUserId !== subjectUserId) {
          throw new Error(
            `Ownership mismatch: application subjectUserId ${application.subjectUserId} does not match expected ${subjectUserId} for legal membership ${legalMembershipId}`,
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

        return archiveMembershipApplicationPdf({
          legalMembershipId,
          applicationId: application.id,
          subjectName,
          firstName: subject.firstName,
          lastName: subject.lastName,
          email: application.personalEmail ?? undefined,
          birthDate: application.birthDate,
          address: {
            street: application.street,
            city: application.city,
            state: application.state ?? "",
            zip: application.zip,
            country: application.country,
          },
          declarations: application.declarations,
          feeTextVersion: application.feeTextVersion,
          applicationVersion: application.applicationVersion,
          submittedAt: application.submittedAt,
        });
      },
    );

    // Send the applicant a confirmation email with the application PDF attached.
    const submissionDelivery = await step.run(
      "send-application-submitted-email",
      async () => {
        if (!subject.email) {
          throw new Error(`Missing email for subject user ${subjectUserId}`);
        }

        const attachments = applicationFileDriveId
          ? [
              {
                filename: `membership-application-${subject.firstName}-${subject.lastName}-${legalMembershipId}.pdf`,
                content: await downloadArchivedDocument(applicationFileDriveId),
                contentType: "application/pdf",
              },
            ]
          : undefined;

        return sendEmail({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: subject.email,
          userId: subjectUserId,
          subject: "Your membership application has been received",
          react: MembershipApplicationSubmittedEmail({
            firstName: subject.firstName,
          }),
          attachments,
        });
      },
    );

    await step.run(
      "capture-analytics-application-submitted-email",
      async () => {
        if (submissionDelivery === "paused") return;
        track({
          distinctId: subjectUserId,
          event: "workflow_email_sent",
          properties: {
            email_type: "membership_application_submitted",
            subject_id: subjectUserId,
          },
        });
      },
    );

    // Step 9d: Read user state before activation (replay-safe before-state).
    const userBeforeActivation = await step.run(
      "read-user-state-before-activation",
      async () => {
        const u = await db.query.user.findFirst({
          where: (u, { eq: eqFn }) => eqFn(u.id, subjectUserId),
          columns: { status: true, department: true, batchNumber: true },
        });
        return {
          status: u?.status ?? null,
          department: u?.department ?? null,
          batchNumber: u?.batchNumber ?? null,
        };
      },
    );

    // Step 10: Activate only the submitted tenure, even if an old run resumes
    // after the person has left.
    const activatedAt = await step.run("activate-legal-membership", () =>
      db.transaction(async (tx) => {
        const person = await lockMembershipUser(tx, subjectUserId);
        if (!person || !isActiveCockpitStatus(person.status)) return null;
        const now = new Date();
        const [activated] = await tx
          .update(legalMembership)
          .set({ status: "active", activatedAt: now })
          .where(
            and(
              eq(legalMembership.id, legalMembershipId),
              eq(legalMembership.status, "processing"),
            ),
          )
          .returning({ id: legalMembership.id });
        if (!activated) {
          // A retry can follow a committed activation whose step result was lost.
          const current = await tx.query.legalMembership.findFirst({
            where: and(
              eq(legalMembership.id, legalMembershipId),
              eq(legalMembership.status, "active"),
              eq(legalMembership.inngestRunId, runId),
            ),
            columns: { activatedAt: true },
          });
          return current?.activatedAt?.toISOString() ?? null;
        }
        await tx
          .update(user)
          .set({ legalMembershipState: "active_member" })
          .where(eq(user.id, subjectUserId));
        await tx
          .update(user)
          .set({ status: "member" })
          .where(
            and(eq(user.id, subjectUserId), eq(user.status, "onboarding")),
          );
        return now.toISOString();
      }),
    );
    if (!activatedAt) return { outcome: "closed", legalMembershipId };

    await step.sendEvent("user-status-changed", {
      name: events.cockpitUserUpdated.name,
      data: { id: subjectUserId },
    });

    await step.sendEvent("sync-system-groups-after-activation", {
      name: events.userSystemGroupsSync.name,
      data: {
        userId: subjectUserId,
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
    });

    // Kick off the mandate-setup reminder workflow; it self-checks current
    // mandate state at each tick so it's a no-op if the user already has one.
    await step.sendEvent("kick-mandate-setup-reminder", {
      name: events.mandateSetupNeeded.name,
      data: { userId: subjectUserId },
    });

    await step.run("write-audit-log-activated", async () => {
      await writeAuditLog({
        category: "membership",
        eventType: "membership.activated",
        subject: { id: subjectUserId, name: subjectName },
        metadata: { legalMembershipId },
      });
    });

    // Step 9c: Render and archive admission confirmation PDF.
    const { driveFileId: confirmationFileDriveId } = await step.run(
      "archive-admission-confirmation",
      async () => {
        const [lm, application] = await Promise.all([
          db.query.legalMembership.findFirst({
            where: (l, { eq: eqFn }) => eqFn(l.id, legalMembershipId),
            columns: { boardParticipants: true },
          }),
          db.query.membershipApplication.findFirst({
            where: (ma, { eq: eqFn }) =>
              eqFn(ma.legalMembershipId, legalMembershipId),
            columns: { street: true, zip: true, city: true, country: true },
          }),
        ]);

        const participants = lm?.boardParticipants ?? [];
        const participantIds = participants.map((p) => p.userId);

        const participantUsers =
          participantIds.length > 0
            ? await db.query.user.findMany({
                where: (u, { inArray }) => inArray(u.id, participantIds),
                columns: { id: true, firstName: true, lastName: true },
              })
            : [];

        const userNameById = new Map(participantUsers.map((u) => [u.id, u]));

        const board = participants.map((p) => {
          const names = userNameById.get(p.userId);
          return {
            name: names
              ? `${names.firstName} ${names.lastName}`.trim()
              : p.userId,
            role: ROLE_DISPLAY[p.officerFunction] ?? p.officerFunction,
          };
        });

        const subjectAddress = application?.street
          ? [
              application.street,
              `${application.zip} ${application.city}`.trim(),
              application.country,
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined;

        const { renderToBuffer } = await import("@react-pdf/renderer");
        const element = renderAdmissionConfirmationTemplate({
          legalMembershipId,
          subjectName,
          subjectAddress,
          board,
          activatedAt: new Date(activatedAt),
          renderedAt: new Date(),
        });

        const buffer = Buffer.from(await renderToBuffer(element));

        return archiveLegalDocument({
          legalMembershipId,
          buffer,
          fileName: `admission-confirmation-${subject.firstName}-${subject.lastName}-${legalMembershipId}.pdf`,
          firstName: subject.firstName,
          lastName: subject.lastName,
        });
      },
    );

    // Step 11: Send admission confirmation to the new member.
    const admissionDelivery = await step.run(
      "send-admission-confirmed-email",
      async () => {
        if (!subject.email) {
          throw new Error(`Missing email for subject user ${subjectUserId}`);
        }

        const attachments = confirmationFileDriveId
          ? [
              {
                filename: `admission-confirmation-${subject.firstName}-${subject.lastName}-${legalMembershipId}.pdf`,
                content: await downloadArchivedDocument(
                  confirmationFileDriveId,
                ),
                contentType: "application/pdf",
              },
            ]
          : undefined;

        return sendEmail({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: subject.email,
          userId: subjectUserId,
          subject: "Your START Berlin membership is active",
          react: MembershipAdmissionConfirmedEmail({
            firstName: subject.firstName,
          }),
          attachments,
        });
      },
    );

    await step.run("capture-analytics-admission-confirmed-email", async () => {
      if (admissionDelivery === "paused") return;
      track({
        distinctId: subjectUserId,
        event: "workflow_email_sent",
        properties: {
          email_type: "membership_admission_confirmed",
          subject_id: subjectUserId,
        },
      });
    });

    // Step 11b: Load admission completion notification data. This notice goes
    // only to the department head of the subject's department — not the wider
    // board — so the full legal board isn't emailed on every admission.
    const boardCompletionData = await step.run(
      "load-board-completion-data",
      async () => {
        const [positions, subjectUser] = await Promise.all([
          getPositionAssignments(),
          db.query.user.findFirst({
            where: (u, { eq: eqFn }) => eqFn(u.id, subjectUserId),
            columns: { department: true },
          }),
        ]);

        const department = subjectUser?.department ?? null;
        const deptHead = department
          ? (positions.departmentHeads[department] ?? null)
          : null;

        // Only the department head is notified, and never when they are the
        // subject of their own admission.
        const recipients =
          deptHead && deptHead.userId !== subjectUserId ? [deptHead] : [];

        const subjectDepartmentLabel = department
          ? DEPARTMENT_NAMES[department]
          : null;

        return {
          subjectName,
          participants: recipients.map((r) => ({
            userId: r.userId,
            email: r.email,
            firstName: r.firstName,
            receivingReason: `You're receiving this because you're the department head of ${subjectDepartmentLabel}.`,
          })),
          boardResolutionDriveFileId: boardResolutionFileDriveId,
        };
      },
    );

    // Step 11c: Send the completion email to the department head.
    for (const participant of boardCompletionData.participants) {
      await step.run(
        `send-board-completion-email-${participant.userId}`,
        async () => {
          if (!participant.email) return;
          const attachments = boardCompletionData.boardResolutionDriveFileId
            ? [
                {
                  filename: `board-resolution-${subject.firstName}-${subject.lastName}-${legalMembershipId}.pdf`,
                  content: await downloadArchivedDocument(
                    boardCompletionData.boardResolutionDriveFileId,
                  ),
                  contentType: "application/pdf",
                },
              ]
            : undefined;

          await sendEmail({
            from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
            to: participant.email,
            userId: participant.userId,
            subject: `Admission complete: ${boardCompletionData.subjectName} is now a member`,
            react: MembershipAdmissionCompletedBoardEmail({
              firstName: participant.firstName ?? "",
              subjectName: boardCompletionData.subjectName,
              legalMembershipId,
              receivingReason: participant.receivingReason,
            }),
            attachments,
          });
        },
      );
    }

    return { outcome: "activated", legalMembershipId };
  },
);

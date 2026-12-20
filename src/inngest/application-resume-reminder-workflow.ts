import db from "@/db";
import ApplicationResumeReminderEmail from "@/emails/membership/admission/application-resume-reminder";
import { env } from "@/env";
import { sendEmail } from "@/lib/email";
import { events, inngest } from "@/lib/inngest";
import { track } from "@/lib/posthog-server";

const INACTIVE_STATUSES: readonly string[] = ["cancelled", "alumni"];

// Board admissions already send a profile or application reminder every three days.
// Only reconfirmation drafts use this additional one-shot reminder.
export const applicationResumeReminderWorkflow = inngest.createFunction(
  {
    id: "application-resume-reminder-workflow",
    name: "Application Resume Reminder Workflow",
    triggers: [{ event: events.applicationDraftStarted }],
    idempotency: "event.data.legalMembershipId",
    cancelOn: [
      {
        event: events.applicationSubmitted.name,
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      },
      {
        event: events.reconfirmationSubmitted.name,
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      },
      {
        event: events.membershipTenureEnded.name,
        if: "async.data.legalMembershipId == event.data.legalMembershipId",
      },
    ],
  },
  async ({ event, step }) => {
    const { userId, legalMembershipId } = event.data;

    await step.sleep("wait-30m", "30m");

    await step.run("send-application-resume-reminder", async () => {
      const u = await db.query.user.findFirst({
        where: (uu, { eq }) => eq(uu.id, userId),
        columns: { email: true, firstName: true, status: true },
      });
      if (!u?.email) return;
      if (u.status && INACTIVE_STATUSES.includes(u.status)) return;

      const lm = await db.query.legalMembership.findFirst({
        where: (l, { and, eq }) =>
          and(eq(l.id, legalMembershipId), eq(l.userId, userId)),
        columns: { status: true },
      });
      if (lm?.status !== "membership_reconfirmation_pending") return;

      const draft = await db.query.membershipApplication.findFirst({
        where: (ma, { eq }) => eq(ma.legalMembershipId, legalMembershipId),
        columns: { status: true },
      });
      if (!draft || draft.status !== "draft") return;

      const delivery = await sendEmail({
        from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
        to: u.email,
        userId,
        subject: "Finish confirming your membership",
        react: ApplicationResumeReminderEmail({
          firstName: u.firstName ?? "",
          applicationUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}/membership`,
          isReconfirmation: true,
        }),
      });

      if (delivery === "paused") return;
      track({
        distinctId: userId,
        event: "workflow_email_sent",
        properties: {
          email_type: "application_resume_reminder",
          subject_id: userId,
        },
      });
    });
  },
);

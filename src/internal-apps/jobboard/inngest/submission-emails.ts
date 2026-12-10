import "server-only";
import db from "@/db";
import {
  JOBBOARD_SUBMISSION_EMAIL_SUBJECT,
  JobboardSubmissionReceivedEmail,
} from "@/emails/jobboard/submission-received";
import { env } from "@/env";
import { sendEmailOnce } from "@/lib/email";
import { JOBBOARD_SUBMISSION_EMAIL_TYPE } from "@/lib/email-engagement";
import { events, inngest } from "@/lib/inngest";
import { createJobboardEmailQueue } from "../db/email-queue";
import {
  drainSubmissionEmailQueue,
  SUBMISSION_EMAIL_RETRY_SECONDS,
} from "../lib/submission-email-delivery";

export const jobboardSubmissionEmails = inngest.createFunction(
  {
    id: "jobboard-submission-emails",
    name: "Jobboard submission emails",
    triggers: [
      { event: events.jobboardSubmissionReceived.name },
      { event: events.jobboardSubmissionEmailsDue.name },
      ...(process.env.VERCEL_ENV === "production"
        ? [{ cron: "TZ=Europe/Berlin 15 6 * * *" }]
        : []),
    ],
    concurrency: { limit: 1 },
  },
  async ({ step }) => {
    const queue = createJobboardEmailQueue(db);
    const totals = await step.run("deliver-committed-submissions", () =>
      drainSubmissionEmailQueue(queue, async (claim) => {
        if (env.DISABLE_EMAIL) return "disabled";
        const prefix = process.env.VERCEL_ENV === "preview" ? "[Staging] " : "";
        return sendEmailOnce({
          from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
          to: claim.email,
          subject: prefix + JOBBOARD_SUBMISSION_EMAIL_SUBJECT,
          react: JobboardSubmissionReceivedEmail({
            submissionId: claim.submissionId,
            jobTitle: claim.jobTitle,
            companyName: claim.companyName,
          }),
          userId: claim.userId,
          emailType: JOBBOARD_SUBMISSION_EMAIL_TYPE,
        });
      }),
    );
    const wakeAt = await step.run("find-next-submission-email", () =>
      queue.nextWakeAt(
        totals.throttled || totals.exhausted
          ? SUBMISSION_EMAIL_RETRY_SECONDS
          : 0,
      ),
    );
    if (wakeAt !== null) {
      await step.sendEvent("wake-remaining-submission-emails", {
        id: `jobboard-mail-due-${wakeAt}`,
        name: events.jobboardSubmissionEmailsDue.name,
        data: {},
        ts: wakeAt,
      });
    }
    return totals;
  },
);

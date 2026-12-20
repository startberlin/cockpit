import { and, eq, isNull, or } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import db from "@/db";
import { user as userTable } from "@/db/schema/auth";
import {
  cockpitAccessMessage,
  signInMessage,
} from "@/emails/auth/welcome-messages";
import { env } from "@/env";
import { writeAuditLog } from "@/lib/audit-log";
import { sendEmail } from "@/lib/email";
import {
  createWelcomeAccount,
  setWelcomePassword,
  WorkspaceAddressTaken,
} from "@/lib/google-workspace/welcome";
import { events, inngest } from "@/lib/inngest";
import { track } from "@/lib/posthog-server";

export const onboardNewUserWorkflow = inngest.createFunction(
  {
    id: "onboard-new-user",
    idempotency: "event.data.personalEmail",
    triggers: [{ event: events.userCreated }],
  },
  async ({ event, step }) => {
    const {
      firstName,
      lastName,
      personalEmail,
      companyEmail,
      batchNumber,
      department,
      status,
    } = event.data;

    const profile = { firstName, lastName, personalEmail, companyEmail };
    // The creation action reserves the local row before publishing this event.
    // A replay must never upsert over a later owner of the same address.
    const loadTarget = async () => {
      const row = await db.query.user.findFirst({
        columns: { id: true, status: true, participationPausedAt: true },
        where: and(
          eq(userTable.email, companyEmail),
          eq(userTable.personalEmail, personalEmail),
          event.data.userId ? eq(userTable.id, event.data.userId) : undefined,
        ),
      });
      if (!row)
        throw new NonRetriableError(
          "The invitation's Cockpit profile has changed.",
        );
      return row;
    };
    const googleUser = await step.run("create-google-user", async () => {
      await loadTarget();
      try {
        const workspaceId = await createWelcomeAccount(profile);
        return { companyEmail, personalEmail, workspaceId };
      } catch (error) {
        if (error instanceof WorkspaceAddressTaken)
          throw new NonRetriableError(error.message);
        throw error;
      }
    });

    if (googleUser.workspaceId && !env.DISABLE_GOOGLE_WORKSPACE) {
      await step.run("bind-workspace-subject", async () => {
        const owner = await loadTarget();
        const [bound] = await db
          .update(userTable)
          .set({ googleWorkspaceSubject: googleUser.workspaceId })
          .where(
            and(
              eq(userTable.id, owner.id),
              eq(userTable.email, companyEmail),
              eq(userTable.personalEmail, personalEmail),
              or(
                isNull(userTable.googleWorkspaceSubject),
                eq(userTable.googleWorkspaceSubject, googleUser.workspaceId),
              ),
            ),
          )
          .returning({ id: userTable.id });
        if (!bound)
          throw new NonRetriableError(
            "The invitation's Workspace identity has changed.",
          );
      });
    }
    await step.sleep("wait-for-google-account-ready", "5m");

    await step.run("send-signin-instructions-email", async () => {
      const target = await loadTarget();
      if (target.status === "member" && target.participationPausedAt) return;
      // Runs started before immutable IDs were checkpointed have only the email.
      const password = await setWelcomePassword(
        googleUser.workspaceId ?? googleUser.companyEmail,
      );
      await sendEmail({
        ...signInMessage(profile, password),
        userId: target.id,
      });
    });

    const dbUser = await step.run("insert-db-user", loadTarget);

    await step.sendEvent("trigger-group-reconciliation", {
      name: events.cockpitUserUpdated.name,
      data: { id: dbUser.id },
    });

    await step.sendEvent("sync-system-groups-for-new-user", {
      name: events.userSystemGroupsSync.name,
      data: {
        userId: dbUser.id,
        before: { status: null, department: null, batchNumber: null },
        after: {
          status: status ?? "onboarding",
          department: department || null,
          batchNumber: batchNumber ?? null,
        },
      },
    });

    await step.run("write-audit-log-onboarded", async () => {
      await writeAuditLog({
        category: "user",
        eventType: "user.onboarded",
        subject: {
          id: dbUser.id,
          name: `${firstName} ${lastName}`.trim(),
        },
        metadata: { companyEmail, department: department?.trim() || null },
        description: companyEmail,
      });
    });

    const delivery = await step.run("send-cockpit-access-email", async () => {
      return sendEmail({ ...cockpitAccessMessage(profile), userId: dbUser.id });
    });

    await step.run("capture-analytics-welcome-email", async () => {
      if (delivery === "paused") return;
      track({
        distinctId: dbUser.id,
        event: "workflow_email_sent",
        properties: {
          email_type: "welcome",
          subject_id: dbUser.id,
        },
      });
    });
  },
);

import db from "@/db";
import {
  deliverInvitationMessage,
  invitationGroupState,
} from "@/db/reinvitation-delivery";
import {
  cockpitAccessMessage,
  signInMessage,
} from "@/emails/auth/welcome-messages";
import { sendEmailOnce } from "@/lib/email";
import {
  findInvitationAccount,
  setWelcomePassword,
} from "@/lib/google-workspace/welcome";
import { events, inngest } from "@/lib/inngest";

export const profileReinvitationWorkflow = inngest.createFunction(
  {
    id: "profile-reinvitation",
    triggers: [{ event: events.profileReinvited }],
    concurrency: { key: "event.data.userId", limit: 1 },
  },
  async ({ event, step }) => {
    const { invitationId, userId } = event.data;
    await step.sleep("wait-for-google-account-ready", "5m");
    const providers = {
      verifyAccount: findInvitationAccount,
      password: setWelcomePassword,
      send: (
        profile: Parameters<typeof signInMessage>[0],
        password: string | null,
      ) =>
        sendEmailOnce({
          ...(password === null
            ? cockpitAccessMessage(profile)
            : signInMessage(profile, password)),
          userId,
        }),
    };
    await step.run("send-signin-instructions", () =>
      deliverInvitationMessage(db, event.data, "signin", providers),
    );
    const after = await step.run("read-invited-profile", () =>
      invitationGroupState(db, event.data),
    );
    if (!after) return;
    await step.sendEvent("reconcile-groups", [
      {
        id: `${invitationId}-updated`,
        name: events.cockpitUserUpdated.name,
        data: { id: userId },
      },
      {
        id: `${invitationId}-groups`,
        name: events.userSystemGroupsSync.name,
        data: {
          userId,
          before: { status: null, department: null, batchNumber: null },
          after,
        },
      },
    ]);
    await step.run("send-cockpit-access", () =>
      deliverInvitationMessage(db, event.data, "access", providers),
    );
  },
);

import "server-only";

import { eq } from "drizzle-orm";
import db from "@/db";
import { currentManualGroupMembership } from "@/db/current-group-membership";
import { user } from "@/db/schema/auth";
import { group } from "@/db/schema/group";
import {
  addGroupMember,
  removeGroupMember,
} from "@/lib/google-workspace/directory";
import { events, inngest } from "@/lib/inngest";

export async function syncManualGroupMember(
  userId: string,
  email: string,
  groupId: string,
  googleGroupEmail: string,
) {
  const member = await currentManualGroupMembership(userId, email, groupId);
  if (member === null) return;
  if (member) await addGroupMember(googleGroupEmail, email);
  else await removeGroupMember(googleGroupEmail, email);
}

export const syncManualGroupMemberWorkflow = inngest.createFunction(
  {
    id: "sync-manual-group-member",
    triggers: [
      { event: events.groupMemberAdded },
      { event: events.groupMemberRemoved },
    ],
    // Share the per-user concurrency key with participation and position changes.
    concurrency: {
      scope: "account",
      key: "event.data.userId",
      limit: 1,
    },
  },
  async ({ event, step }) => {
    const { groupId, userId } = event.data;

    const { googleGroupEmail, email } = await step.run(
      "load-data",
      async () => {
        const [g, u] = await Promise.all([
          db.query.group.findFirst({
            where: eq(group.id, groupId),
            columns: { googleGroupEmail: true },
          }),
          db.query.user.findFirst({
            where: eq(user.id, userId),
            columns: { email: true },
          }),
        ]);
        return {
          googleGroupEmail: g?.googleGroupEmail ?? null,
          email: u?.email ?? null,
        };
      },
    );

    if (!googleGroupEmail || !email) return { skipped: true };

    const adding = event.name === events.groupMemberAdded.name;
    await step.run(
      adding ? "add-to-google-group" : "remove-from-google-group",
      () => syncManualGroupMember(userId, email, groupId, googleGroupEmail),
    );
  },
);

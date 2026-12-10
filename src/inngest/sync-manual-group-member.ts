import "server-only";

import { and, eq } from "drizzle-orm";
import db from "@/db";
import { user } from "@/db/schema/auth";
import { group, usersToGroups } from "@/db/schema/group";
import {
  addGroupMember,
  removeGroupMember,
} from "@/lib/google-workspace/directory";
import { events, inngest } from "@/lib/inngest";

export const syncManualGroupMemberWorkflow = inngest.createFunction(
  {
    id: "sync-manual-group-member",
    triggers: [
      { event: events.groupMemberAdded },
      { event: events.groupMemberRemoved },
    ],
    // Serialize all operations for the same user+group pair to preserve time order.
    concurrency: {
      key: "event.data.userId + '-' + event.data.groupId",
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
      async () => {
        const [current, membership] = await Promise.all([
          db.query.user.findFirst({
            where: eq(user.id, userId),
            columns: { email: true },
          }),
          db.query.usersToGroups.findFirst({
            where: and(
              eq(usersToGroups.groupId, groupId),
              eq(usersToGroups.userId, userId),
            ),
            columns: { userId: true },
          }),
        ]);
        if (current?.email !== email || Boolean(membership) !== adding) return;
        if (adding) await addGroupMember(googleGroupEmail, email);
        else await removeGroupMember(googleGroupEmail, email);
      },
    );
  },
);

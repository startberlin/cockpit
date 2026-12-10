import "server-only";

import db from "@/db";
import { currentSystemGroupMembership } from "@/db/current-group-membership";
import {
  addGroupMember,
  createGoogleGroup,
  listGroupMemberEmails,
  removeGroupMember,
} from "@/lib/google-workspace/directory";
import {
  getAllSystemGroups,
  getEnvEmailPrefix,
  getSystemGroupBySlug,
} from "@/lib/groups/system-groups";
import { events, inngest } from "@/lib/inngest";
import { syncGroupMembership } from "./lib/sync-group-membership";

const googleDeps = {
  listGroupMemberEmails,
  addGroupMember,
  removeGroupMember,
  createGoogleGroup,
  getGroupName: (prefix: string) => {
    const envPrefix = getEnvEmailPrefix();
    const slug =
      envPrefix && prefix.startsWith(envPrefix)
        ? prefix.slice(envPrefix.length)
        : prefix;
    return getSystemGroupBySlug(slug)?.name ?? prefix;
  },
};

export const syncPositionSystemGroupsWorkflow = inngest.createFunction(
  {
    id: "sync-position-system-groups",
    triggers: [{ event: events.positionsSystemGroupsSync }],
    concurrency: {
      scope: "account",
      key: "event.data.userId",
      limit: 1,
    },
  },
  async ({ event, step }) => {
    const { userId } = event.data;

    const { user, batches } = await step.run("load-data", async () => {
      const [user, batches] = await Promise.all([
        db.query.user.findFirst({
          where: (u, { eq }) => eq(u.id, userId),
          columns: { email: true },
        }),
        db.query.batch.findMany({ columns: { number: true } }),
      ]);
      return { user, batches };
    });
    if (!user?.email) return { skipped: true };
    const { email } = user;
    const allGroups = getAllSystemGroups(batches);

    for (const group of allGroups) {
      await step.run(`sync-${group.slug}`, async () => {
        const member = await currentSystemGroupMembership(
          userId,
          email,
          group.slug,
        );
        if (member !== null)
          await syncGroupMembership(
            group.googleGroupEmail,
            member,
            email,
            googleDeps,
          );
      });
    }

    return { synced: true };
  },
);

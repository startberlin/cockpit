import "server-only";

import db from "@/db";
import { currentSystemGroupMembership } from "@/db/current-group-membership";
import { listManualGroupsForUser } from "@/db/groups";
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
import { syncManualGroupMember } from "./sync-manual-group-member";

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
    triggers: [
      { event: events.positionsSystemGroupsSync },
      { event: events.participationChanged },
    ],
    concurrency: {
      scope: "account",
      key: "event.data.userId",
      limit: 1,
    },
  },
  async ({ event, step }) => {
    const { userId } = event.data;
    if (!userId) return { skipped: true };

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

    // Keep local roles intact. A pause changes delivery, even in manual groups.
    const manual =
      "auditId" in event.data || event.data.includeManual
        ? await step.run("load-manual-memberships", () =>
            listManualGroupsForUser(userId),
          )
        : [];

    await Promise.all([
      ...allGroups.map((group) =>
        step.run(`sync-${group.slug}`, () =>
          syncGroupMembership(
            group.googleGroupEmail,
            () => currentSystemGroupMembership(userId, email, group.slug),
            email,
            googleDeps,
          ),
        ),
      ),
      ...manual.flatMap(({ id, googleGroupEmail }) =>
        googleGroupEmail
          ? [
              step.run(`sync-manual-${id}`, () =>
                syncManualGroupMember(userId, email, id, googleGroupEmail),
              ),
            ]
          : [],
      ),
    ]);

    return { synced: true };
  },
);

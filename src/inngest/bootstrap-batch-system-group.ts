import "server-only";

import db from "@/db";
import { currentSystemGroupMembership } from "@/db/current-group-membership";
import {
  addGroupMember,
  createGoogleGroup,
} from "@/lib/google-workspace/directory";
import {
  getMembersOfSystemGroup,
  getSystemGroupBySlug,
} from "@/lib/groups/system-groups";
import { events, inngest } from "@/lib/inngest";
import { track } from "@/lib/posthog-server";

export const bootstrapBatchSystemGroupWorkflow = inngest.createFunction(
  {
    id: "bootstrap-batch-system-group",
    idempotency: "event.data.batchNumber",
    triggers: [{ event: events.batchCreated }],
  },
  async ({ event, step }) => {
    const { batchNumber } = event.data;
    const slug = `batch-${batchNumber}`;
    const systemGroup = getSystemGroupBySlug(slug);
    const groupEmail =
      systemGroup?.googleGroupEmail ?? `${slug}@start-berlin.com`;
    const googleEmailPrefix = systemGroup?.googleEmailPrefix ?? slug;

    await step.run("create-google-group", () =>
      createGoogleGroup(googleEmailPrefix, `Batch ${batchNumber}`),
    );

    const members = await step.run("load-members", async () => {
      const userRows = await db.query.user.findMany({
        columns: {
          id: true,
          status: true,
          participationPausedAt: true,
          department: true,
          batchNumber: true,
          email: true,
        },
        with: { accessGrants: { columns: { grant: true } } },
      });
      const users = userRows.map((u) => ({
        id: u.id,
        status: u.status,
        participationPausedAt: u.participationPausedAt,
        department: u.department,
        batchNumber: u.batchNumber,
        email: u.email,
        grants: u.accessGrants.map((g) => g.grant),
      }));
      const memberWithEmail: { id: string; email: string }[] = [];
      for (const u of getMembersOfSystemGroup(slug, users, [])) {
        if (u.email) memberWithEmail.push({ id: u.id, email: u.email });
      }
      return memberWithEmail;
    });

    for (const member of members) {
      await step.run(`add-member-${member.id}`, async () => {
        if (await currentSystemGroupMembership(member.id, member.email, slug))
          await addGroupMember(groupEmail, member.email);
      });
    }

    await step.run("capture-analytics-batch-group-bootstrapped", async () => {
      track({
        distinctId: "system",
        event: "workflow_batch_group_bootstrapped",
        properties: {
          batch_number: batchNumber,
          member_count: members.length,
        },
      });
    });

    return { groupEmail, memberCount: members.length };
  },
);

import "server-only";

import { pausedMemberGroupTargets } from "@/db/current-group-membership";
import { listManualGroupsForUser } from "@/db/groups";
import { removeGroupMember } from "@/lib/google-workspace/directory";

// Remove known memberships before confirming the pause in the UI. The
// independent Inngest reconciliation also catches drift and failed requests.
export async function removePausedMemberFromGroups(
  userId: string,
  pausedAt: Date,
) {
  const manual = await listManualGroupsForUser(userId);
  const target = await pausedMemberGroupTargets(userId, pausedAt);
  if (!target) return;

  const addresses = new Set(
    [...target.groups, ...manual].flatMap(({ googleGroupEmail }) =>
      googleGroupEmail ? [googleGroupEmail] : [],
    ),
  );
  const results = await Promise.allSettled(
    [...addresses].map((address) =>
      removeGroupMember(address, target.email, 5_000),
    ),
  );
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length)
    throw new Error(
      `Could not remove ${failed.length} Google group memberships.`,
    );
}

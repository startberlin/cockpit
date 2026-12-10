import db from "@/db";
import { getSystemGroupsForUser } from "@/lib/groups/system-groups";

// The event's diff chooses which groups to visit. A delayed or checkpointed
// step must apply today's membership to today's owner of the address.
export async function currentSystemGroupMembership(
  userId: string,
  email: string,
  slug: string,
) {
  const profile = await db.query.user.findFirst({
    where: (u, { eq }) => eq(u.id, userId),
    columns: {
      id: true,
      email: true,
      status: true,
      department: true,
      batchNumber: true,
    },
    with: {
      accessGrants: { columns: { grant: true } },
      organizationPositions: {
        columns: { position: true, scope: true, department: true },
      },
    },
  });
  if (profile?.email !== email) return null;
  const groups = getSystemGroupsForUser(
    { ...profile, grants: profile.accessGrants.map((row) => row.grant) },
    profile.organizationPositions,
    profile.batchNumber === null ? [] : [{ number: profile.batchNumber }],
  );
  return groups.some((group) => group.slug === slug);
}

import { eq, sql } from "drizzle-orm";
import db from "@/db";
import { user } from "@/db/schema/auth";
import { getSystemGroupsForUser } from "@/lib/groups/system-groups";
import { isParticipationPaused } from "@/lib/user-status";

// The nightly Google snapshot only has addresses. Events also pin the owner.
function owner(userId: string | null, email: string) {
  return userId === null
    ? eq(sql<string>`lower(${user.email})`, email.toLowerCase())
    : eq(user.id, userId);
}

export async function currentManualGroupMembership(
  userId: string | null,
  email: string,
  groupId: string,
) {
  const profile = await db.query.user.findFirst({
    where: owner(userId, email),
    columns: { email: true, status: true, participationPausedAt: true },
    with: {
      usersToGroups: {
        where: (g, { eq }) => eq(g.groupId, groupId),
        columns: { groupId: true },
      },
    },
  });
  if (!profile || profile.email?.toLowerCase() !== email.toLowerCase())
    return userId === null ? false : null;
  return (
    profile.usersToGroups.length > 0 &&
    !isParticipationPaused(profile.status, profile.participationPausedAt)
  );
}

function loadGroupProfile(where: ReturnType<typeof owner>) {
  return db.query.user.findFirst({
    where,
    columns: {
      id: true,
      email: true,
      status: true,
      participationPausedAt: true,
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
}

function systemGroups(
  profile: NonNullable<Awaited<ReturnType<typeof loadGroupProfile>>>,
) {
  return getSystemGroupsForUser(
    { ...profile, grants: profile.accessGrants.map((row) => row.grant) },
    profile.organizationPositions,
    profile.batchNumber === null ? [] : [{ number: profile.batchNumber }],
  );
}

// The event's diff chooses which groups to visit. A delayed or checkpointed
// step must apply today's membership to today's owner of the address.
export async function currentSystemGroupMembership(
  userId: string | null,
  email: string,
  slug: string,
) {
  const profile = await loadGroupProfile(owner(userId, email));
  if (!profile || profile.email?.toLowerCase() !== email.toLowerCase())
    return userId === null ? false : null;
  return systemGroups(profile).some((group) => group.slug === slug);
}

/** Only this exact pause may remove the unpaused profile's usual groups. */
export async function pausedMemberGroupTargets(userId: string, pausedAt: Date) {
  const profile = await loadGroupProfile(eq(user.id, userId));
  if (
    !profile?.email ||
    profile.status !== "member" ||
    profile.participationPausedAt?.getTime() !== pausedAt.getTime()
  )
    return null;
  return {
    email: profile.email,
    groups: systemGroups({ ...profile, participationPausedAt: null }),
  };
}

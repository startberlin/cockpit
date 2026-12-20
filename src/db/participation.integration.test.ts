import assert from "node:assert/strict";
import { it } from "node:test";
import { count, eq, inArray } from "drizzle-orm";
import {
  auditLog,
  group,
  user,
  userOrganizationPosition,
  usersToGroups,
} from "@/db/schema";
import { newId } from "@/lib/id";

const connectionString = process.env.PARTICIPATION_TEST_DATABASE_URL;

// Run against a migrated localhost QA database with --conditions=react-server.
it("preserves direct notifications and removes paused members only from group distribution", {
  skip: !connectionString,
}, async (t) => {
  assert.ok(connectionString);
  const url = new URL(connectionString);
  assert.ok(
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      /^\/start_cockpit_participation_qa_\d+$/.test(url.pathname),
    "Participation integration tests require an isolated localhost QA database",
  );

  process.env.DATABASE_URL = connectionString;
  process.env.ENABLE_DEV_LOGIN = "true";
  process.env.DISABLE_GOOGLE_WORKSPACE = "true";
  process.env.DISABLE_EMAIL = "true";
  process.env.BETTER_AUTH_SECRET ??= "participation-test-only";
  process.env.AWS_REGION ??= "eu-central-1";
  process.env.AWS_ACCESS_KEY_ID ??= "test";
  process.env.AWS_SECRET_ACCESS_KEY ??= "test";
  process.env.AWS_SES_SNS_TOPIC_ARN ??= "test";
  process.env.NEXT_PUBLIC_COCKPIT_URL ??= "http://localhost:3000";

  const { default: db } = await import("./index");
  const {
    changeParticipationPause,
    getCurrentParticipationChange,
    getParticipationRecipients,
  } = await import("./participation");
  const {
    currentSystemGroupMembership,
    currentManualGroupMembership,
    pausedMemberGroupTargets,
  } = await import("./current-group-membership");
  const { getAllGroupMembersForExport, getAllGroupMembersForPhoneExport } =
    await import("./groups");
  const userId = newId("user");
  const groupId = newId("group");
  const email = `${userId}@example.invalid`;
  const leadId = newId("user");
  const pausedLeadId = newId("user");
  t.after(async () => {
    try {
      await db.delete(auditLog).where(eq(auditLog.subjectId, userId));
      await db.delete(usersToGroups).where(eq(usersToGroups.groupId, groupId));
      await db.delete(group).where(eq(group.id, groupId));
      await db
        .delete(user)
        .where(inArray(user.id, [userId, leadId, pausedLeadId]));
    } finally {
      await db.$client.end();
    }
  });

  const readParticipation = async () => {
    const member = await db.query.user.findFirst({
      where: eq(user.id, userId),
      columns: { participationPausedAt: true },
    });
    assert.ok(member);
    const [audit] = await db
      .select({ total: count() })
      .from(auditLog)
      .where(eq(auditLog.subjectId, userId));
    return {
      timestamp: member.participationPausedAt?.toISOString() ?? null,
      audits: audit?.total,
    };
  };

  await db.insert(user).values({
    id: userId,
    name: "QA Member",
    firstName: "QA",
    lastName: "Member",
    email,
    personalEmail: `private-${email}`,
    status: "member",
    department: "events",
  });
  await db.update(user).set({ department: null }).where(eq(user.id, userId));
  await db.insert(group).values({
    id: groupId,
    name: "QA Group",
    slug: groupId,
    googleGroupEmail: `${groupId}@example.invalid`,
  });
  await db.insert(usersToGroups).values({ groupId, userId, role: "manager" });
  assert.equal(
    await currentManualGroupMembership(userId, email, groupId),
    true,
  );
  assert.equal(
    await currentSystemGroupMembership(userId, email, "members"),
    true,
  );

  assert.equal(
    await changeParticipationPause({
      userId,
      actor: "system",
      expectedDepartment: "events",
      expectedPausedAt: null,
    }),
    null,
  );
  assert.deepEqual(await readParticipation(), { timestamp: null, audits: 0 });

  const pause = await changeParticipationPause({
    userId,
    actor: "system",
    expectedDepartment: null,
    expectedPausedAt: null,
  });
  assert.equal(pause?.paused, true);
  const paused = await readParticipation();
  assert.ok(paused.timestamp);
  assert.equal(paused.audits, 1);
  assert.ok(pause);
  const targets = await pausedMemberGroupTargets(userId, pause.changedAt);
  assert.equal(targets?.email, email);
  assert.deepEqual(
    targets?.groups.map((g) => g.slug),
    ["members"],
  );
  assert.equal(await pausedMemberGroupTargets(userId, new Date(0)), null);
  assert.equal(
    await currentManualGroupMembership(userId, email, groupId),
    false,
  );
  assert.equal(
    await currentSystemGroupMembership(userId, email, "members"),
    false,
  );
  assert.equal(
    await currentSystemGroupMembership(null, email.toLowerCase(), "members"),
    false,
  );
  assert.equal(
    await currentManualGroupMembership(null, email.toLowerCase(), groupId),
    false,
  );
  assert.equal(
    await currentManualGroupMembership(
      userId,
      "changed@example.invalid",
      groupId,
    ),
    null,
  );
  assert.equal(
    await currentSystemGroupMembership(
      userId,
      "changed@example.invalid",
      "members",
    ),
    null,
  );
  assert.deepEqual(await getAllGroupMembersForExport(groupId), []);
  assert.equal((await getAllGroupMembersForPhoneExport(groupId)).length, 1);

  await db
    .update(user)
    .set({ department: "growth" })
    .where(eq(user.id, userId));
  assert.equal(
    await changeParticipationPause({
      userId,
      actor: "system",
      expectedDepartment: null,
      expectedPausedAt: paused.timestamp,
    }),
    null,
  );
  assert.deepEqual(await readParticipation(), paused);

  await db.insert(user).values(
    [leadId, pausedLeadId].map((id) => ({
      id,
      name: "QA Lead",
      firstName: "QA",
      lastName: "Lead",
      email: `${id}@example.invalid`,
      status: "member" as const,
      department: "growth" as const,
      participationPausedAt: id === pausedLeadId ? new Date() : null,
    })),
  );
  await db.insert(userOrganizationPosition).values(
    [leadId, pausedLeadId].map((id) => ({
      userId: id,
      position: "department_co_lead" as const,
      scope: "department" as const,
      department: "growth" as const,
    })),
  );
  const change = await getCurrentParticipationChange(pause.auditId);
  assert.ok(change);
  const recipients = await getParticipationRecipients(change.member);
  assert.deepEqual(
    recipients.map((r) => r.id).sort(),
    [userId, leadId, pausedLeadId].sort(),
  );
  assert.equal(
    recipients.find((r) => r.id === userId)?.email,
    `private-${email}`,
  );
  assert.equal(
    await currentSystemGroupMembership(
      pausedLeadId,
      `${pausedLeadId}@example.invalid`,
      "growth",
    ),
    false,
  );
  const resume = await changeParticipationPause({
    userId,
    expectedPausedAt: paused.timestamp,
    expectedDepartment: "growth",
    actor: "system",
  });
  assert.ok(resume && !resume.paused);
  assert.equal(await pausedMemberGroupTargets(userId, pause.changedAt), null);
  assert.equal(await getCurrentParticipationChange(pause.auditId), null);
  const resumed = await getCurrentParticipationChange(resume.auditId);
  assert.ok(resumed);
  assert.deepEqual(
    (await getParticipationRecipients(resumed.member)).map((r) => r.id).sort(),
    [userId, leadId, pausedLeadId].sort(),
  );
  assert.equal(await currentManualGroupMembership(null, email, groupId), true);
  assert.equal(
    await currentSystemGroupMembership(null, email, "members"),
    true,
  );
  assert.equal(
    await currentSystemGroupMembership(userId, email, "events-members"),
    false,
  );
  assert.equal(
    await currentSystemGroupMembership(userId, email, "growth-members"),
    true,
  );
  assert.equal((await getAllGroupMembersForExport(groupId))[0]?.email, email);
  assert.equal(
    (
      await db.query.usersToGroups.findFirst({
        where: eq(usersToGroups.groupId, groupId),
      })
    )?.role,
    "manager",
  );
});

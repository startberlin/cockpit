import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import { eq, inArray, or } from "drizzle-orm";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { render } from "react-email";
import type { User } from "@/db/schema/auth";

function proposalMenuFlag(node: ReactNode): boolean | undefined {
  if (Array.isArray(node))
    return node.map(proposalMenuFlag).find((flag) => flag !== undefined);
  if (!isValidElement<{ canPropose?: boolean; children?: ReactNode }>(node))
    return undefined;
  return node.props.canPropose ?? proposalMenuFlag(node.props.children);
}

const connectionString = process.env.MEMBERSHIP_PROPOSAL_TEST_DATABASE_URL;

// Run against a freshly migrated private QA database. Actions, queries and workflow
// handlers are real. Authentication and the external services are test doubles.
test("a Supporting Alumni profile completes board admission through its own membership application", {
  skip: !connectionString,
}, async (t) => {
  assert.ok(connectionString);
  const url = new URL(connectionString);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.match(url.pathname, /^\/start_cockpit_proposals_qa_\d+$/);
  for (const [key, value] of url.searchParams) {
    assert.ok(
      key === "host" && isAbsolute(value) && !value.includes(","),
      "expected a local PostgreSQL socket",
    );
  }
  Object.assign(process.env, {
    DATABASE_URL: connectionString,
    ENABLE_DEV_LOGIN: "true",
    DISABLE_EMAIL: "true",
    DISABLE_GOOGLE_WORKSPACE: "true",
    DISABLE_SLACK: "true",
    BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
    AWS_REGION: "eu-central-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    AWS_SES_SNS_TOPIC_ARN: "test",
    NEXT_PUBLIC_COCKPIT_URL: "https://cockpit.example.invalid",
  });

  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const originalLoad = modules._load;
  const messages: { to: string; subject: string; html: string }[] = [];
  let signedIn: User;
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "next/server": { after: () => {} },
    "@/db/user": { getCurrentUser: () => signedIn },
    "@/lib/email": {
      sendEmail: async (mail: {
        to: string;
        subject: string;
        react: ReactElement;
      }) => {
        messages.push({
          to: mail.to,
          subject: mail.subject,
          html: await render(mail.react),
        });
      },
    },
    "@/lib/legal-documents/drive-archive": {},
  };
  t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, isMain: boolean) =>
      Object.hasOwn(stubs, request)
        ? stubs[request]
        : originalLoad.call(modules, request, parent, isMain),
  );
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected external request");
  });

  const db = (load("@/db") as typeof import("@/db")).default;
  const {
    auditLog,
    legalMembership,
    membershipApplication,
    user,
    userOrganizationPosition,
  } = load("@/db/schema") as typeof import("@/db/schema");
  const { newId } = load("@/lib/id") as typeof import("@/lib/id");
  const { events, inngest } = load(
    "@/lib/inngest",
  ) as typeof import("@/lib/inngest");
  const actions = "@/app/(authenticated)/(app)/(default)";
  const onboarding =
    "@/app/(authenticated)/(onboarding)/onboarding/[step]/(steps)";
  const steps = `${actions}/membership/application/[step]`;
  const { proposeMembershipAction: propose } = load(
    `${actions}/people/propose-membership-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/people/propose-membership-action");
  const { castVoteAction: vote } = load(
    `${actions}/admin/tasks/vote-admission/[legalMembershipId]/vote-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/admin/tasks/vote-admission/[legalMembershipId]/vote-action");
  const { submitApplicationAction: submit } = load(
    `${steps}/submit-application-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/application/[step]/submit-application-action");
  const { saveApplicationPersonalInfoAction: saveInfo } = load(
    `${steps}/(steps)/step-address-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/application/[step]/(steps)/step-address-action");
  const ids = [
    "candidate",
    "president",
    "vice",
    "finance",
    "outsider",
    "returning",
  ].map(() => newId("user"));
  t.after(async () => {
    try {
      await db
        .delete(auditLog)
        .where(
          or(inArray(auditLog.actorId, ids), inArray(auditLog.subjectId, ids)),
        );
      await db
        .delete(membershipApplication)
        .where(inArray(membershipApplication.subjectUserId, ids));
      await db
        .delete(legalMembership)
        .where(inArray(legalMembership.userId, ids));
      await db.delete(user).where(inArray(user.id, ids));
    } finally {
      await db.$client.end();
    }
  });

  const [candidate, president, vice, finance, outsider, returning] = await db
    .insert(user)
    .values(
      ids.map((id, i) => ({
        id,
        name: `Fixture ${i}`,
        firstName: "Fixture",
        lastName: String(i),
        email: `${id}@example.invalid`,
        status: i === 0 ? ("supporting_alumni" as const) : ("member" as const),
      })),
    )
    .returning();
  await db.insert(userOrganizationPosition).values([
    { userId: president.id, position: "president", scope: "global" },
    { userId: vice.id, position: "vice_president", scope: "global" },
    { userId: finance.id, position: "head_of_finance", scope: "global" },
  ]);

  const routes = `${actions}/admin/people/[id]`;
  const detailPage = load(`${routes}/page`).default;
  const proposePage = load(`${routes}/propose/page`).default;
  async function checkProfile(id: string, allowed: boolean) {
    const props = { params: Promise.resolve({ id }) };
    assert.equal(proposalMenuFlag(await detailPage(props)), allowed);
    if (allowed) assert.ok(await proposePage(props));
    else await assert.rejects(proposePage(props), /NEXT_REDIRECT/);
  }

  const subject = { userId: candidate.id };
  let failDispatch = true;
  const sent = t.mock.method(inngest, "send", async () => {
    if (failDispatch) throw new Error("Simulated dispatch failure");
    return { ids: ["fixture-event"] };
  });
  const forCandidate = () =>
    db.query.legalMembership.findMany({
      where: eq(legalMembership.userId, candidate.id),
    });
  signedIn = outsider;
  await assert.rejects(
    proposePage({ params: Promise.resolve({ id: candidate.id }) }),
    /NEXT_REDIRECT/,
  );
  assert.ok((await propose(subject)).serverError);
  assert.equal((await forCandidate()).length, 0);
  signedIn = president;
  await checkProfile(candidate.id, true);
  assert.ok((await propose(subject)).serverError);
  const [admission] = await forCandidate();
  const resolutionHash = admission.boardResolutionHash;
  assert.ok(resolutionHash);
  const input = { legalMembershipId: admission.id };
  failDispatch = false;
  const repeated = await Promise.all(
    Array.from({ length: 5 }, () => propose(subject)),
  );
  assert.ok(
    repeated.every((result) => result.data?.legalMembershipId === admission.id),
  );
  assert.equal((await forCandidate()).length, 1);
  assert.equal(
    (
      await db.query.auditLog.findMany({
        where: eq(auditLog.subjectId, candidate.id),
      })
    ).length,
    1,
  );
  const start = {
    id: `membership-admission-${admission.id}`,
    name: events.admissionWorkflowStarted.name,
    data: { ...input, subjectUserId: candidate.id },
  };
  for (const call of sent.mock.calls)
    assert.deepEqual(call.arguments[0], start);

  const profile = {
    personalEmail: "candidate@example.invalid",
    phone: "+12025550123",
    birthDate: "2000-01-15",
  };
  const info = {
    ...input,
    ...profile,
    street: "1 Example Street",
    city: "Berlin",
    state: "",
    zip: "10115",
    country: "DE",
  };
  const register = t.mock.method(inngest, "createFunction");
  load("@/inngest/membership-admission-workflow");
  const [options, handler] = register.mock.calls[0].arguments;
  assert.equal(options.idempotency, "event.data.legalMembershipId");
  const applicantEmails = () =>
    messages.filter((mail) => mail.to === candidate.email);
  const step = {
    // Archives use a Drive test double. All database and notification steps run.
    run: async (name: string, work: () => Promise<unknown>) =>
      name.startsWith("archive-") ? { driveFileId: null } : work(),
    sendEvent: async (_id: string, event: { name: string }) => {
      assert.notEqual(event.name, events.userCreated.name);
    },
    waitForEvent: async (name: string) => {
      if (name.startsWith("wait-board-vote-")) {
        assert.equal(applicantEmails().length, 0);
        const boardMailCount = messages.length;
        assert.deepEqual(
          await run({ event: start, runId: "duplicate-during-vote", step }),
          { outcome: "closed", legalMembershipId: admission.id },
        );
        assert.equal(messages.length, boardMailCount);
        signedIn = candidate;
        assert.ok((await saveInfo(info)).validationErrors);
        assert.ok((await submit(input)).validationErrors);
        signedIn = name === "wait-board-vote-0" ? president : vice;
        assert.ok((await propose(subject)).validationErrors);
        assert.ok(
          (
            await vote({
              ...input,
              value: "yes",
              displayedResolutionHash: resolutionHash,
            })
          ).data?.success,
        );
        return { data: input };
      }

      signedIn = candidate;
      const notices = applicantEmails();
      const last = notices.at(-1);
      assert.ok(last);
      if (name === "wait-application-0d") {
        assert.equal(notices.length, 1);
        assert.match(last.html, /\/onboarding\/my-profile/);
        const { completeOnboardingMasterDataStep } = load(
          `${onboarding}/step-master-data-action`,
        );
        assert.equal(
          (await completeOnboardingMasterDataStep(profile)).data.nextPath,
          "/onboarding/event-invites",
        );
      } else if (name === "wait-application-3d") {
        assert.equal(notices.length, 2);
        assert.match(last.html, /\/onboarding\/event-invites/);
        const { saveEventEmailPreferenceAction } = load(
          `${onboarding}/step-event-email-action`,
        );
        assert.ok(
          (
            await saveEventEmailPreferenceAction({
              eventEmailPreference: "start_email",
            })
          ).data.success,
        );
      } else {
        assert.equal(name, "wait-application-6d");
        assert.equal(notices.length, 3);
        assert.match(
          last.html,
          /\/membership\/application\/personal-information/,
        );
        assert.ok((await saveInfo(info)).data?.success);
        const { saveIdentityDeclarationsAction } = load(
          `${steps}/(steps)/step-identity-action`,
        );
        const { saveBylawsDeclarationsAction } = load(
          `${steps}/(steps)/step-bylaws-action`,
        );
        const { saveFeesDeclarationsAction } = load(
          `${steps}/(steps)/step-fees-action`,
        );
        for (const save of [
          saveIdentityDeclarationsAction,
          saveBylawsDeclarationsAction,
          saveFeesDeclarationsAction,
        ]) {
          assert.ok((await save(input)).data.success);
        }
        signedIn = outsider;
        assert.ok((await submit(input)).validationErrors);
        signedIn = candidate;
        assert.ok((await submit(input)).data?.success);
      }
      return null; // Exercise recovery when the submitted event misses the wait.
    },
  };
  const run = handler as unknown as (ctx: {
    event: typeof start;
    runId: string;
    step: typeof step;
  }) => Promise<unknown>;
  assert.deepEqual(await run({ event: start, runId: "fixture-run", step }), {
    outcome: "activated",
    legalMembershipId: admission.id,
  });
  const member = await db.query.user.findFirst({
    where: eq(user.id, candidate.id),
  });
  assert.equal(member?.status, "supporting_alumni");
  assert.equal(member.legalMembershipState, "active_member");
  assert.equal((await forCandidate())[0].status, "active");
  const count = messages.length;
  assert.deepEqual(await run({ event: start, runId: "late-duplicate", step }), {
    outcome: "closed",
    legalMembershipId: admission.id,
  });
  assert.equal(messages.length, count);
  assert.ok(
    !sent.mock.calls.some((call) => {
      const event = call.arguments[0];
      return (
        !Array.isArray(event) &&
        event?.name === events.applicationDraftStarted.name
      );
    }),
  );
  signedIn = president;
  await checkProfile(candidate.id, false);

  await t.test(
    "the existing former member needs restored access; simultaneous first proposals preserve the ended tenure",
    async () => {
      const historyId = newId("legalMembership");
      await db.insert(legalMembership).values({
        id: historyId,
        userId: returning.id,
        status: "cancelled",
        endedAt: new Date(),
      });
      await db
        .update(user)
        .set({
          status: "cancelled",
          legalMembershipState: "former_member",
          email: null,
        })
        .where(eq(user.id, returning.id));
      await checkProfile(returning.id, false);
      assert.ok((await propose({ userId: returning.id })).validationErrors);
      // Model the completed, separate re-invitation on this same profile.
      await db
        .update(user)
        .set({ status: "supporting_alumni", email: returning.email })
        .where(eq(user.id, returning.id));
      await checkProfile(returning.id, true);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => propose({ userId: returning.id })),
      );
      const newIdAfterReturn = results[0].data?.legalMembershipId;
      assert.ok(newIdAfterReturn);
      assert.notEqual(newIdAfterReturn, historyId);
      assert.ok(
        results.every(
          (result) => result.data?.legalMembershipId === newIdAfterReturn,
        ),
      );
      const tenures = await db.query.legalMembership.findMany({
        where: eq(legalMembership.userId, returning.id),
      });
      assert.equal(tenures.length, 2);
      assert.equal(
        tenures.find((tenure) => tenure.id === historyId)?.status,
        "cancelled",
      );
      assert.equal(
        tenures.find((tenure) => tenure.id === newIdAfterReturn)?.status,
        "admission_pending",
      );
      assert.equal(
        (
          await db.query.auditLog.findMany({
            where: eq(auditLog.subjectId, returning.id),
          })
        ).length,
        1,
      );
      const account = await db.query.user.findFirst({
        where: eq(user.id, returning.id),
      });
      assert.equal(account?.legalMembershipState, "former_member");
      assert.equal(account.status, "supporting_alumni");
    },
  );
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { it } from "node:test";
import { SESv2ServiceException } from "@aws-sdk/client-sesv2";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Common } from "googleapis";
import { Pool } from "pg";
import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { z } from "zod";
import { EmailRecipientLookupError } from "@/lib/email-recipient-error";
import type { ReinviteProfileInput } from "@/lib/profile-reinvitation";
import { schema } from "./schema";

const connectionString = process.env.REINVITE_TEST_DATABASE_URL;
const {
  account,
  auditLog,
  batch,
  group,
  legalMembership,
  membershipApplication,
  membershipPayments,
  membershipTransitionRequest,
  profileReinvitation,
  session,
  user,
  userAccessGrant,
  userOrganizationPosition,
  usersToGroups,
} = schema;

it("reinvites the same former profile through the admin action and welcome workflow", {
  skip: !connectionString,
}, async (t) => {
  assert.ok(connectionString);
  const url = new URL(connectionString);
  assert.ok(
    ["localhost", "127.0.0.1"].includes(url.hostname) &&
      /^\/start_cockpit_reinvite_qa(?:_\d+)?$/.test(url.pathname),
  );
  const socket = url.searchParams.get("host");
  if (socket)
    assert.match(socket, /^\/private\/tmp\/start-cockpit-reinvite\.[\w]+$/);
  process.env.NEXT_PUBLIC_COCKPIT_URL = "http://localhost:3000";
  const pool = new Pool({ connectionString });
  t.after(() => pool.end());
  const db = drizzle(pool, { schema });
  const run = randomUUID().slice(0, 8);
  const uid = (name: string) => `qa-${run}-${name}`;
  const events: Array<{
    name: string;
    data: { userId: string; invitationId: string };
  }> = [];
  const groupEvents: Array<{ name: string; data: unknown }> = [];
  const messages: Array<{ to: string; subject: string }> = [];
  const rotations: string[] = [];
  const cancelledMandates: string[] = [];
  const workspaceMutations: string[] = [];
  let queueFails = false;
  let insertResponseLost = false;
  let emailFailure: "lookup" | "throttle" | "uncertain" | null = null;
  let actorId = uid("admin");
  const actor = () => db.query.user.findFirst({ where: eq(user.id, actorId) });
  const defaults = {
    firstName: "Fixture",
    lastName: "Profile",
    name: "Fixture Profile",
  };
  async function former(
    name: string,
    extra: Partial<typeof user.$inferInsert> = {},
  ): Promise<ReinviteProfileInput> {
    const userId = uid(name);
    await db.insert(user).values({
      ...defaults,
      id: userId,
      status: "cancelled",
      legalMembershipState: "former_member",
      ...extra,
    });
    return {
      userId,
      departureId: null,
      personalEmail: `${userId}@example.invalid`,
      companyEmail: `qa.${userId}@start-berlin.com`,
      confirmed: true,
    };
  }

  type External = {
    id: string;
    primaryEmail: string;
    suspended?: boolean;
    externalIds?: unknown;
  };
  const directory = new Map<string, External>();
  const lookup = (key: string) =>
    [...directory.values()].find(
      (row) => row.id === key || row.primaryEmail === key,
    );
  const httpError = (status: number) =>
    Object.assign(Object.create(Common.GaxiosError.prototype), {
      message: "Synthetic response",
      response: { status },
    });
  const users = {
    get: async ({ userKey }: { userKey: string }) => {
      const row = lookup(userKey);
      if (!row) throw httpError(404);
      return { data: row };
    },
    insert: async ({ requestBody }: { requestBody: External }) => {
      if (lookup(requestBody.primaryEmail)) throw httpError(409);
      const data = {
        id: uid(`workspace-${directory.size}`),
        primaryEmail: requestBody.primaryEmail,
        externalIds: requestBody.externalIds,
      };
      directory.set(data.id, data);
      if (insertResponseLost) {
        insertResponseLost = false;
        throw new Error("Lost Workspace acknowledgement");
      }
      return { data };
    },
    update: async ({ userKey }: { userKey: string }) => {
      assert.ok(directory.has(userKey));
      rotations.push(userKey);
    },
  };

  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const original = modules._load;
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "@/env": {
      env: {
        DISABLE_GOOGLE_WORKSPACE: false,
        BETTER_AUTH_SECRET: "synthetic-local-reinvitation-fixtures-secret",
        BETTER_AUTH_URL: "http://localhost:3000",
        NEXT_PUBLIC_COCKPIT_URL: "http://localhost:3000",
      },
    },
    "@/db": { __esModule: true, default: db },
    "@/db/user": { getCurrentUser: actor },
    "@/lib/auth": { auth: {} },
    "@/lib/gocardless/membership-cancellation": {
      cancelMembershipMandate: async (id: string) => {
        cancelledMandates.push(id);
      },
    },
    "@/lib/legal-documents/drive-archive": {},
    "@/lib/google-workspace/directory": {
      getDirectoryClient: () => ({ users }),
      suspendWorkspaceUser: async (id: string) => {
        workspaceMutations.push(`suspend ${id}`);
      },
      deleteWorkspaceUser: async (id: string) => {
        workspaceMutations.push(`delete ${id}`);
      },
      findWorkspaceUserByEmail: async (email: string) => lookup(email) ?? null,
      getWorkspaceUser: async (key: string) => lookup(key) ?? null,
      lookupDepartingWorkspaceUser: async (key: string) => lookup(key) ?? null,
    },
    "@/lib/email": {
      sendEmail: async (mail: { to: string; subject: string }) => {
        messages.push({ to: mail.to, subject: mail.subject });
      },
      sendEmailOnce: async (mail: { to: string; subject: string }) => {
        if (emailFailure === "lookup")
          throw new EmailRecipientLookupError(
            new Error("Database unavailable"),
          );
        if (emailFailure === "throttle")
          throw new SESv2ServiceException({
            name: "TooManyRequestsException",
            $fault: "client",
            $metadata: { httpStatusCode: 429 },
          });
        messages.push({ to: mail.to, subject: mail.subject });
        if (emailFailure === "uncertain")
          throw new Error("Lost SES acknowledgement");
        return "accepted";
      },
    },
    "@/lib/action-client": {
      actionClient: {
        action: (handler: (arg: unknown) => unknown) => async () =>
          handler({ ctx: { user: await actor() } }),
        inputSchema: (input: z.ZodType) => ({
          action:
            (handler: (arg: unknown) => unknown) => async (data: unknown) =>
              handler({
                parsedInput: input.parse(data),
                ctx: { user: await actor() },
              }),
        }),
      },
    },
    "next/cache": { revalidatePath: () => {} },
    "next/server": { after: () => {} },
    "@/lib/posthog-server": { track: () => {} },
  };
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected network request");
  });
  t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, isMain: boolean) =>
      request === "./directory" && parent.path.endsWith("/lib/google-workspace")
        ? stubs["@/lib/google-workspace/directory"]
        : request === "." && parent.path.endsWith("/src/db")
          ? stubs["@/db"]
          : Object.hasOwn(stubs, request)
            ? stubs[request]
            : original.call(modules, request, parent, isMain),
  );
  const realEvents = (load("@/lib/inngest") as typeof import("@/lib/inngest"))
    .events;
  stubs["@/lib/inngest"] = {
    events: realEvents,
    inngest: {
      send: async (event: (typeof events)[number]) => {
        if (queueFails) throw new Error("Queue unavailable");
        events.push(event);
      },
      createFunction: (_: unknown, handler: unknown) => handler,
    },
  };
  const path = "@/app/(authenticated)/(app)/(default)/admin/people/[id]/";
  const submit: (
    input: ReinviteProfileInput,
  ) => Promise<{ error: string | null }> = load(
    `${path}reinvite-action`,
  ).reinviteProfileAction;
  const header: (props: {
    userId: string;
    canImpersonate: boolean;
  }) => Promise<ReactElement> = load(`${path}member-header`).MemberHeader;
  const workflow = load(
    "@/inngest/profile-reinvitation",
  ).profileReinvitationWorkflow;
  const { finishWorkspaceDeparture, lockOpenDeparture } = load(
    "./workspace-offboarding",
  ) as typeof import("./workspace-offboarding");
  const runWorkflow = (event: (typeof events)[number]) =>
    workflow({
      event,
      step: {
        run: (_: string, fn: () => unknown) => fn(),
        sleep: (_: string, duration: string) => assert.equal(duration, "5m"),
        sendEvent: (_: string, data: typeof groupEvents) =>
          groupEvents.push(...data),
      },
    });
  const profile = (id: string) =>
    db.query.user.findFirst({ where: eq(user.id, id) });
  const request = (id: string) =>
    db.query.profileReinvitation.findFirst({
      where: eq(profileReinvitation.userId, id),
    });
  await db.insert(user).values({ ...defaults, id: actorId, status: "member" });
  await db
    .insert(userAccessGrant)
    .values({ userId: actorId, grant: "super_admin" });

  await t.test(
    "render, cancellation and authorization have no provider effects",
    async () => {
      const input = await former("view");
      const markup = renderToStaticMarkup(
        await header({ userId: input.userId, canImpersonate: false }),
      );
      assert.match(markup, /Profile actions/);
      await assert.rejects(submit({ ...input, confirmed: false }));
      await assert.rejects(
        submit({ ...input, personalEmail: input.companyEmail }),
      );
      await assert.rejects(
        submit({ ...input, companyEmail: "fixture@example.invalid" }),
      );
      const regular = await former("viewer", {
        status: "member",
        legalMembershipState: "not_member",
      });
      actorId = regular.userId;
      assert.doesNotMatch(
        renderToStaticMarkup(
          await header({ userId: input.userId, canImpersonate: false }),
        ),
        /Profile actions/,
      );
      await assert.rejects(submit(input), /authorized/);
      await db
        .insert(userAccessGrant)
        .values({ userId: regular.userId, grant: "admin" });
      await db
        .insert(userAccessGrant)
        .values({ userId: input.userId, grant: "super_admin" });
      await assert.rejects(submit(input), /authorized/);
      actorId = uid("admin");
      assert.equal(await request(input.userId), undefined);
      assert.deepEqual(
        [directory.size, rotations.length, messages.length, events.length],
        [0, 0, 0, 0],
      );
    },
  );

  await t.test(
    "recovers both provider and queue failures, keeps history and welcomes exactly once on replay",
    async () => {
      const batchNumber = 10000000 + parseInt(run.slice(0, 5), 16);
      await db
        .insert(batch)
        .values({ number: batchNumber, startDate: "2001-01-01" });
      const input = await former("return", {
        status: "alumni",
        batchNumber,
        gocardlessMandateId: "old-mandate",
        gocardlessCustomerId: "old-customer",
        gocardlessSetupSessionId: "old-setup",
        gocardlessBillingRequestId: "old-request",
        department: "events",
        eventInviteEmail: "old-fixture@example.invalid",
        eventEmailPreference: "custom",
      });
      const { userId } = input;
      const tenure = {
        id: uid("tenure"),
        userId,
        status: "cancelled" as const,
        endedAt: new Date("2003-01-01"),
      };
      await db.insert(legalMembership).values(tenure);
      await db.insert(membershipApplication).values({
        id: uid("application"),
        legalMembershipId: tenure.id,
        subjectUserId: userId,
        status: "submitted",
      });
      await db.insert(membershipPayments).values({
        id: uid("payment"),
        userId,
        activationDate: "2002-01-01",
        status: "paid_out",
      });
      await db.insert(membershipTransitionRequest).values({
        id: uid("departure"),
        userId,
        type: "alumni_request",
        status: "executed",
      });
      input.departureId = uid("departure");
      await db.insert(account).values({
        id: uid("account"),
        userId,
        accountId: uid("deleted-google"),
        providerId: "google",
      });
      await db.insert(session).values([
        {
          id: uid("session"),
          userId,
          token: uid("token"),
          updatedAt: new Date(),
          expiresAt: new Date("2099-01-01"),
        },
        {
          id: uid("impersonation"),
          userId: actorId,
          impersonatedBy: userId,
          token: uid("impersonated"),
          updatedAt: new Date(),
          expiresAt: new Date("2099-01-01"),
        },
      ]);
      await db.insert(userAccessGrant).values({ userId, grant: "admin" });
      await db.insert(userOrganizationPosition).values({
        userId,
        position: "department_co_lead",
        scope: "department",
        department: "events",
      });
      await db.insert(group).values({
        id: uid("group"),
        name: "Fixture group",
        slug: uid("group"),
      });
      await db
        .insert(usersToGroups)
        .values({ userId, groupId: uid("group"), role: "manager" });

      insertResponseLost = true;
      await assert.rejects(submit(input), /creation was not acknowledged/);
      const reserved = await request(userId);
      assert.equal(reserved?.stage, "reserved");
      assert.equal((await profile(userId))?.email, null);
      queueFails = true;
      await assert.rejects(submit(input), /Queue unavailable/);
      queueFails = false;
      assert.equal((await request(userId))?.stage, "ready");
      assert.deepEqual(await Promise.all([submit(input), submit(input)]), [
        { error: null },
        { error: null },
      ]);
      assert.equal(directory.size, 1);
      assert.equal(new Set(events.map((e) => e.data.invitationId)).size, 1);
      assert.equal(messages.length, 0);
      const row = await profile(userId);
      assert.ok(row);
      assert.equal(row.batchNumber, batchNumber);
      assert.equal(row.status, "supporting_alumni");
      assert.equal(row.legalMembershipState, "former_member");
      assert.deepEqual(
        [row.email, row.personalEmail],
        [input.companyEmail, input.personalEmail],
      );
      assert.deepEqual(
        [
          row.gocardlessMandateId,
          row.gocardlessCustomerId,
          row.gocardlessSetupSessionId,
          row.gocardlessBillingRequestId,
          row.department,
          row.eventEmailPreference,
          row.eventInviteEmail,
        ],
        Array(7).fill(null),
      );
      assert.equal(
        (await db.select().from(session)).filter(
          (s) => s.userId === userId || s.impersonatedBy === userId,
        ).length,
        0,
      );
      for (const table of [
        account,
        usersToGroups,
        userAccessGrant,
        userOrganizationPosition,
      ]) {
        assert.equal(
          (await db.select().from(table).where(eq(table.userId, userId)))
            .length,
          0,
        );
      }
      const [closed] = await db
        .select()
        .from(legalMembership)
        .where(eq(legalMembership.userId, userId));
      assert.equal(closed.id, tenure.id);
      assert.deepEqual(closed.endedAt, tenure.endedAt);
      assert.equal(
        (
          await db
            .select()
            .from(membershipApplication)
            .where(eq(membershipApplication.subjectUserId, userId))
        )[0]?.status,
        "submitted",
      );
      assert.deepEqual(
        (
          await db
            .select()
            .from(membershipPayments)
            .where(eq(membershipPayments.userId, userId))
        ).map((p) => p.status),
        ["paid_out"],
      );

      const stale = {
        userId,
        startEmail: input.companyEmail,
        status: "alumni" as const,
        transitionRequestId: input.departureId,
      };
      await finishWorkspaceDeparture(db, stale, {
        workspaceId: row.id,
        lookup: async () => assert.fail(),
        remove: async () => assert.fail(),
      });
      await finishWorkspaceDeparture(db, stale);
      await assert.rejects(
        db.transaction((tx) => lockOpenDeparture(tx, userId, uid("departure"))),
        /already closed/,
      );
      assert.equal((await profile(userId))?.email, input.companyEmail);

      for (const reason of ["lookup", "throttle"] as const) {
        emailFailure = reason;
        await assert.rejects(runWorkflow(events[0]), /can be retried/);
        assert.equal((await request(userId))?.stage, "ready");
        assert.equal(messages.length, 0);
      }
      emailFailure = null;
      await Promise.all(events.map(runWorkflow));
      await runWorkflow(events[0]);
      assert.deepEqual(
        messages.map(({ to }) => to),
        [input.personalEmail, input.companyEmail],
      );
      assert.equal(new Set(rotations).size, 1);
      assert.equal(rotations.length, 3); // Neither failed attempt delivered a password.
      assert.equal(await request(userId), undefined);
      assert.ok(
        groupEvents.every((e) =>
          [
            realEvents.cockpitUserUpdated.name,
            realEvents.userSystemGroupsSync.name,
          ].includes(e.name as never),
        ),
      );
      assert.ok(
        groupEvents.some((e) =>
          JSON.stringify(e.data).includes(String(batchNumber)),
        ),
      );
      assert.deepEqual(
        (await db.select().from(auditLog).where(eq(auditLog.subjectId, userId)))
          .map((a) => a.eventType)
          .sort(),
        [
          "user.reinvitation_requested",
          "user.reinvited",
          "user.workspace_access_restored",
        ],
      );
    },
  );

  await t.test(
    "rejects normalized address collisions, occupied Workspace identities and simultaneous claims",
    async () => {
      const input = await former("collision");
      await former("owner", {
        personalEmail: input.personalEmail.toUpperCase(),
      });
      assert.match((await submit(input)).error ?? "", /another Cockpit/);
      assert.equal(await request(input.userId), undefined);
      const a = await former("race-a");
      const b = await former("race-b");
      b.personalEmail = a.personalEmail.toUpperCase();
      const results = await Promise.all([submit(a), submit(b)]);
      assert.equal(results.filter((r) => r.error === null).length, 1);
      const occupied = await former("occupied");
      directory.set("other-id", {
        id: "other-id",
        primaryEmail: occupied.companyEmail,
      });
      assert.match((await submit(occupied)).error ?? "", /already in use/);
      assert.equal(await request(occupied.userId), undefined);
      assert.equal((await profile(occupied.userId))?.status, "cancelled");
      const linked = await former("still-linked");
      await db.insert(account).values({
        id: uid("live-link"),
        userId: linked.userId,
        accountId: "other-id",
        providerId: "google",
      });
      assert.match(
        (await submit(linked)).error ?? "",
        /previous Google identity/,
      );
    },
  );

  await t.test(
    "holds pending departures, the seven-day deletion and live tenures",
    async () => {
      const input = await former("grace");
      await db
        .update(user)
        .set({ email: input.companyEmail })
        .where(eq(user.id, input.userId));
      const departureId = uid("grace-departure");
      await db.insert(membershipTransitionRequest).values({
        id: departureId,
        userId: input.userId,
        type: "cancellation",
        status: "pending",
      });
      assert.match((await submit(input)).error ?? "", /offboarding/);
      await db
        .update(membershipTransitionRequest)
        .set({ status: "executed" })
        .where(eq(membershipTransitionRequest.id, departureId));
      input.departureId = departureId;
      assert.match((await submit(input)).error ?? "", /offboarding/);
      const deleted: string[] = [];
      const departure = {
        userId: input.userId,
        transitionRequestId: departureId,
        startEmail: input.companyEmail,
        status: "cancelled" as const,
      };
      await finishWorkspaceDeparture(db, departure, {
        workspaceId: uid("old-google-id"),
        lookup: async () => ({
          id: uid("old-google-id"),
          primaryEmail: input.companyEmail,
          creationTime: "2001-01-01",
          suspended: true,
        }),
        remove: async (id) => {
          deleted.push(id);
        },
      });
      assert.deepEqual(deleted, [uid("old-google-id")]);
      assert.deepEqual(await submit(input), { error: null });
      await finishWorkspaceDeparture(db, departure);
      assert.equal((await profile(input.userId))?.email, input.companyEmail);
      const live = await former("live");
      await db.insert(legalMembership).values({
        id: uid("live-tenure"),
        userId: live.userId,
        status: "application_pending",
      });
      assert.match((await submit(live)).error ?? "", /open legal membership/);
    },
  );

  await t.test(
    "an ambiguous welcome acknowledgement never rotates the password or sends again",
    async () => {
      const input = await former("ambiguous");
      assert.deepEqual(await submit(input), { error: null });
      const event = events.at(-1);
      assert.ok(event);
      const before = messages.length;
      const passwords = rotations.length;
      emailFailure = "uncertain";
      await assert.rejects(runWorkflow(event), /acceptance is uncertain/);
      emailFailure = null;
      await runWorkflow(event);
      assert.match((await submit(input)).error ?? "", /awaiting review/);
      assert.equal(messages.length, before + 1);
      assert.equal(rotations.length, passwords + 1);
      assert.equal((await request(input.userId))?.stage, "sending_signin");
    },
  );

  await t.test(
    "a stale deletion, cached group update and changed recipient cannot affect a later tenure",
    async () => {
      const input = await former("second-term");
      const old = uid("first-departure");
      const next = uid("next-departure");
      await db.insert(membershipTransitionRequest).values({
        id: old,
        userId: input.userId,
        type: "cancellation",
        status: "executed",
        requestedAt: new Date("2001-01-01"),
      });
      input.departureId = old;
      assert.deepEqual(await submit(input), { error: null });
      const delivery = events.at(-1);
      assert.ok(delivery);
      const { currentSystemGroupMembership } = load(
        "./current-group-membership",
      ) as typeof import("./current-group-membership");
      assert.equal(
        await currentSystemGroupMembership(
          input.userId,
          input.companyEmail,
          "members",
        ),
        true,
      );
      assert.equal(
        await currentSystemGroupMembership(
          input.userId,
          input.companyEmail,
          "legal-board",
        ),
        false,
      );
      await db
        .update(user)
        .set({ personalEmail: "changed@example.invalid" })
        .where(eq(user.id, input.userId));
      const sent = messages.length;
      const passwords = rotations.length;
      await runWorkflow(delivery);
      assert.deepEqual([messages.length, rotations.length], [sent, passwords]);
      await db.insert(membershipTransitionRequest).values({
        id: next,
        userId: input.userId,
        type: "cancellation",
        status: "acknowledged",
      });
      await db
        .update(user)
        .set({ status: "cancelled" })
        .where(eq(user.id, input.userId));
      await finishWorkspaceDeparture(
        db,
        {
          userId: input.userId,
          transitionRequestId: old,
          status: "cancelled",
          startEmail: input.companyEmail,
        },
        {
          workspaceId: undefined,
          lookup: async () => assert.fail(),
          remove: async () => assert.fail(),
        },
      );
      assert.equal((await profile(input.userId))?.email, input.companyEmail);
    },
  );

  await t.test(
    "old payment setup replies cannot reattach payment references",
    async () => {
      const input = await former("payment-race", {
        status: "member",
        legalMembershipState: "active_member",
        email: `qa.${uid("payment-setup")}@start-berlin.com`,
        gocardlessSetupSessionId: uid("old-setup"),
      });
      const originalActor = actorId;
      actorId = input.userId;
      stubs["@/lib/gocardless/membership-flow"] = {
        createMembershipFlow: async () => {
          await db
            .update(user)
            .set({
              status: "supporting_alumni",
              legalMembershipState: "former_member",
              gocardlessSetupSessionId: null,
            })
            .where(eq(user.id, actorId));
          return {
            billingRequestId: "obsolete-billing-request",
            customerId: "obsolete-customer",
            hostedUrl: "https://example.invalid",
          };
        },
      };
      try {
        const { startMembershipPaymentAction } = load(
          "@/app/(authenticated)/(app)/(default)/membership/start-payment-action",
        );
        await assert.rejects(
          startMembershipPaymentAction(),
          /no longer active/,
        );
        const current = await profile(input.userId);
        assert.ok(current);
        assert.deepEqual(
          [
            current.gocardlessBillingRequestId,
            current.gocardlessCustomerId,
            current.gocardlessMandateId,
          ],
          [null, null, null],
        );
      } finally {
        actorId = originalActor;
      }
    },
  );

  await t.test(
    "a retained local address can be used after verifying it is free; a Google ID linked elsewhere cannot",
    async () => {
      const input = await former("retained", {
        status: "alumni",
        legalMembershipState: "not_member",
      });
      await db
        .update(user)
        .set({ email: input.companyEmail })
        .where(eq(user.id, input.userId));
      assert.deepEqual(await submit(input), { error: null });
      assert.equal(
        (await profile(input.userId))?.legalMembershipState,
        "not_member",
      );
      const collision = await former("foreign-identity");
      insertResponseLost = true;
      await assert.rejects(submit(collision), /creation was not acknowledged/);
      const google = lookup(collision.companyEmail);
      assert.ok(google);
      await db.insert(account).values({
        id: uid("other-google-link"),
        userId: input.userId,
        accountId: google.id,
        providerId: "google",
      });
      assert.match(
        (await submit(collision)).error ?? "",
        /linked to another Cockpit profile/,
      );
      assert.equal((await profile(collision.userId))?.email, null);
    },
  );

  await t.test(
    "both offboarding workflows ignore an already executed request on a fresh replay",
    async () => {
      const input = await former("closed-replay", {
        status: "supporting_alumni",
      });
      for (const [type, workflow, firstStep] of [
        [
          "cancellation",
          load("@/inngest/membership-cancellation-workflow")
            .membershipCancellationWorkflow,
          "read-user-data",
        ],
        [
          "alumni_request",
          load("@/inngest/membership-transition-workflow")
            .membershipTransitionWorkflow,
          "read-request-data",
        ],
      ] as const) {
        const transitionRequestId = uid(`replay-${type}`);
        await db.insert(membershipTransitionRequest).values({
          id: transitionRequestId,
          userId: input.userId,
          type,
          status: "executed",
        });
        await workflow({
          event: {
            data: {
              userId: input.userId,
              transitionRequestId,
              type,
              requiresAcknowledgement: true,
            },
          },
          step: {
            run: (id: string, fn: () => unknown) => {
              assert.equal(id, firstStep);
              return fn();
            },
          },
        });
      }
    },
  );

  await t.test(
    "a pre-deployment deletion checks the suspended immutable identity before clearing the old address",
    async () => {
      const input = await former("legacy");
      const startEmail = input.companyEmail;
      await db
        .update(user)
        .set({ email: startEmail })
        .where(eq(user.id, input.userId));
      const transitionRequestId = uid("legacy-departure");
      await db.insert(membershipTransitionRequest).values({
        id: transitionRequestId,
        userId: input.userId,
        type: "cancellation",
        status: "executed",
        requestedAt: new Date("2003-01-01"),
      });
      const data = {
        userId: input.userId,
        startEmail,
        transitionRequestId,
        status: "cancelled" as const,
      };
      const candidate = {
        id: uid("immutable"),
        primaryEmail: startEmail,
        creationTime: "2001-01-01",
        suspended: false,
      };
      await db.insert(account).values({
        id: uid("legacy-google-link"),
        userId: input.userId,
        providerId: "google",
        accountId: candidate.id,
      });
      const removed: string[] = [];
      const legacy = {
        workspaceId: undefined,
        lookup: async () => candidate,
        remove: async (id: string) => {
          removed.push(id);
        },
      };
      await assert.rejects(
        finishWorkspaceDeparture(db, data, legacy),
        /no longer suspended/,
      );
      assert.deepEqual(removed, []);
      assert.equal((await profile(input.userId))?.email, startEmail);
      candidate.suspended = true;
      await finishWorkspaceDeparture(db, data, legacy);
      assert.deepEqual(removed, [candidate.id]);
      assert.equal((await profile(input.userId))?.email, null);
    },
  );

  await t.test(
    "the profile menu resumes a prepared welcome after a board proposal starts",
    async () => {
      const input = await former("pending-admission");
      queueFails = true;
      try {
        await assert.rejects(submit(input), /Queue unavailable/);
      } finally {
        queueFails = false;
      }
      await db.insert(legalMembership).values({
        id: uid("fresh-proposal"),
        userId: input.userId,
        status: "admission_pending",
      });
      type Details = { pending: boolean; blocked: string | null };
      function invitationFromMenu(node: ReactNode): Details | undefined {
        if (
          !isValidElement<{ children?: ReactNode; reinvitation?: Details }>(
            node,
          )
        )
          return;
        return (
          node.props.reinvitation ??
          Children.toArray(node.props.children)
            .map(invitationFromMenu)
            .find(Boolean)
        );
      }
      const model = invitationFromMenu(
        await header({ userId: input.userId, canImpersonate: false }),
      );
      assert.ok(model?.pending);
      assert.equal(model.blocked, null);

      const sent = messages.length;
      const googleAccounts = directory.size;
      assert.deepEqual(await submit(input), { error: null });
      const resume = events.at(-1);
      assert.ok(resume);
      await runWorkflow(resume);
      assert.deepEqual(
        messages.slice(sent).map((m) => m.to),
        [input.personalEmail, input.companyEmail],
      );
      assert.equal(directory.size, googleAccounts);
      assert.equal(
        (await profile(input.userId))?.legalMembershipState,
        "former_member",
      );
      assert.equal(
        (
          await db.query.legalMembership.findFirst({
            where: eq(legalMembership.userId, input.userId),
          })
        )?.status,
        "admission_pending",
      );
    },
  );

  await t.test(
    "Finance resolves each open previous cycle; paid or resolved history stays attached to the original profile",
    async () => {
      const payments = load(
        "./membership-payments",
      ) as typeof import("./membership-payments");
      for (const status of ["proposed", "pending", "submitted"] as const) {
        const input = await former(`finance-${status}`);
        const data = {
          id: uid(`open-${status}`),
          userId: input.userId,
          status,
          activationDate: "2090-01-01",
          amount: 4000,
          gocardlessPaymentId:
            status === "proposed" ? null : uid(`provider-${status}`),
        };
        await db.insert(membershipPayments).values(data);
        const prior = await db
          .select()
          .from(membershipPayments)
          .where(eq(membershipPayments.id, data.id));
        const size = directory.size;
        assert.match(
          (await submit(input)).error ?? "",
          /Finance needs to resolve/,
        );
        assert.equal(directory.size, size);
        assert.equal(await request(input.userId), undefined);
        assert.deepEqual(
          await db
            .select()
            .from(membershipPayments)
            .where(eq(membershipPayments.id, data.id)),
          prior,
        );
        if (status === "proposed")
          assert.ok(
            (await payments.getProposedPayments()).some(
              (payment) => payment.id === data.id,
            ),
          );
        // The independent finance process has settled or explicitly waived the old case.
        await db
          .update(membershipPayments)
          .set({ status: status === "proposed" ? "declined" : "paid_out" })
          .where(eq(membershipPayments.id, data.id));
        const settled = await db
          .select()
          .from(membershipPayments)
          .where(eq(membershipPayments.id, data.id));
        assert.deepEqual(await submit(input), { error: null });
        assert.deepEqual(
          await db
            .select()
            .from(membershipPayments)
            .where(eq(membershipPayments.id, data.id)),
          settled,
        );
        assert.equal((await profile(input.userId))?.gocardlessMandateId, null);
      }

      const input = await former("fresh-cycle");
      await db.insert(legalMembership).values({
        id: uid("past-finance-tenure"),
        userId: input.userId,
        status: "cancelled",
        startedAt: new Date("2000-01-01"),
        endedAt: new Date("2001-01-01"),
      });
      const old = {
        id: uid("past-paid"),
        userId: input.userId,
        status: "paid_out" as const,
        activationDate: "2000-01-01",
        amount: 4000,
        gocardlessPaymentId: uid("paid-provider"),
      };
      await db.insert(membershipPayments).values(old);
      assert.deepEqual(await submit(input), { error: null });
      await db.insert(legalMembership).values({
        id: uid("new-finance-tenure"),
        userId: input.userId,
        status: "active",
        startedAt: new Date("2025-01-01"),
        activatedAt: new Date("2025-01-10"),
      });
      await db
        .update(user)
        .set({
          legalMembershipState: "active_member",
          gocardlessMandateId: uid("new-mandate"),
        })
        .where(eq(user.id, input.userId));
      const candidate = (await payments.getMembersNeedingProposal()).find(
        (p) => p.id === input.userId,
      );
      assert.ok(candidate);
      assert.equal(
        await payments.batchCreateProposedPayments([
          { ...candidate, gocardlessMandateId: uid("old-mandate") },
        ]),
        0,
      );
      assert.equal(await payments.batchCreateProposedPayments([candidate]), 1);
      const periods = await db
        .select()
        .from(membershipPayments)
        .where(eq(membershipPayments.userId, input.userId));
      assert.equal(
        periods.find((p) => p.status === "proposed")?.activationDate,
        "2025-01-10",
      );
      assert.equal(
        periods.find((p) => p.id === old.id)?.gocardlessPaymentId,
        old.gocardlessPaymentId,
      );
    },
  );

  await t.test(
    "admin and self-service edits cannot change the confirmed recipient during delivery",
    async () => {
      const input = await former("contact-hold");
      assert.deepEqual(await submit(input), { error: null });
      const job = events.at(-1);
      assert.ok(job);
      const before = messages.length;
      const change = load(
        `${path}change-personal-email-action`,
      ).changePersonalEmailAction;
      const other = await former("other-contact");
      await assert.rejects(
        change({
          userId: input.userId,
          personalEmail: "replacement@example.invalid",
        }),
        /welcome invitation/,
      );
      await assert.rejects(
        change({ userId: other.userId, personalEmail: input.personalEmail }),
        /welcome invitation/,
      );
      const original = actorId;
      actorId = input.userId;
      const master = load(
        "@/app/(authenticated)/(onboarding)/onboarding/[step]/(steps)/step-master-data-action",
      ).completeOnboardingMasterDataStep;
      try {
        await assert.rejects(
          master({
            personalEmail: "replacement@example.invalid",
            phone: "+4915100000000",
            birthDate: "2000-01-01",
          }),
          /welcome invitation/,
        );
        await master({
          personalEmail: input.personalEmail.toUpperCase(),
          phone: "+4915100000000",
          birthDate: "2000-01-01",
        });
      } finally {
        actorId = original;
      }
      assert.equal(
        (await profile(input.userId))?.personalEmail,
        input.personalEmail,
      );
      assert.equal(messages.length, before);
      assert.equal(
        (
          await db
            .select()
            .from(auditLog)
            .where(eq(auditLog.subjectId, input.userId))
        ).filter((a) => a.eventType === "user.personal_email_changed").length,
        0,
      );
      await runWorkflow(job);
      assert.deepEqual(
        messages.slice(before).map((m) => m.to),
        [input.personalEmail, input.companyEmail],
      );
      const replacement = `${uid("new-private")}@example.invalid`;
      await change({ userId: input.userId, personalEmail: replacement });
      assert.equal((await profile(input.userId))?.personalEmail, replacement);
    },
  );

  await t.test(
    "Better Auth keeps the returning subject bound after welcome, while an unlinked ordinary profile can sign in",
    async () => {
      const input = await former("pinned");
      assert.deepEqual(await submit(input), { error: null });
      const job = events.at(-1);
      assert.ok(job);
      await runWorkflow(job);
      const subject = lookup(input.companyEmail)?.id;
      assert.ok(subject);
      assert.equal(
        (await profile(input.userId))?.googleWorkspaceSubject,
        subject,
      );
      assert.equal(await request(input.userId), undefined);
      // Exercise the configured provider-validation gate and the real adapter's account-creation hook with provider doubles.
      const { auth } = load("../lib/auth.ts");
      const verify = (id: string, email: string, sub: string, action: string) =>
        auth.options.user.validateUserInfo({
          user: { id, email },
          source: {
            method: "oauth",
            action,
            oauth: { providerId: "google", profile: { sub } },
          },
        });
      const ctx = await auth.$context;
      const foreign = uid("replacement-subject");
      for (const action of ["link-account", "sign-in"]) {
        assert.equal(
          await verify(input.userId, input.companyEmail, subject, action),
          undefined,
        );
        assert.equal(
          (await verify(input.userId, input.companyEmail, foreign, action))
            ?.error,
          "workspace_identity_mismatch",
        );
      }
      const blocked = await ctx.internalAdapter.linkAccount({
        userId: input.userId,
        providerId: "google",
        accountId: foreign,
      });
      assert.ok(!blocked);
      const bound = await ctx.internalAdapter.linkAccount({
        userId: input.userId,
        providerId: "google",
        accountId: subject,
      });
      assert.equal(bound?.userId, input.userId);
      const ordinary = await former("unlinked-login", {
        status: "onboarding",
        legalMembershipState: "not_member",
      });
      await db
        .update(user)
        .set({ email: ordinary.companyEmail })
        .where(eq(user.id, ordinary.userId));
      assert.equal(
        await verify(
          ordinary.userId,
          ordinary.companyEmail,
          foreign,
          "link-account",
        ),
        undefined,
      );
      assert.equal(
        (
          await ctx.internalAdapter.linkAccount({
            userId: ordinary.userId,
            providerId: "google",
            accountId: foreign,
          })
        )?.userId,
        ordinary.userId,
      );
      assert.equal(
        (
          await verify(
            ordinary.userId,
            ordinary.companyEmail,
            subject,
            "sign-in",
          )
        )?.error,
        "workspace_identity_mismatch",
      );
    },
  );

  await t.test(
    "Workspace suspension and deletion require the saved subject, same primary address and current suspension",
    async () => {
      const input = await former("directory-check");
      const original = uid("original-directory"),
        replacement = uid("replacement-directory");
      await db
        .update(user)
        .set({ email: input.companyEmail, googleWorkspaceSubject: original })
        .where(eq(user.id, input.userId));
      const req = uid("directory-request");
      await db.insert(membershipTransitionRequest).values({
        id: req,
        userId: input.userId,
        type: "cancellation",
        status: "acknowledged",
      });
      const departure = {
        userId: input.userId,
        transitionRequestId: req,
        startEmail: input.companyEmail,
        status: "cancelled" as const,
      };
      const candidate = {
        id: original,
        primaryEmail: input.companyEmail,
        creationTime: "2000-01-01",
        suspended: false,
        etag: "test-version",
      };
      const other = { ...candidate, id: replacement };
      let addressOwner = candidate;
      const read = async (key: string) =>
        key === input.companyEmail
          ? addressOwner
          : key === original
            ? candidate
            : null;
      const { suspendDepartingAccount } = load(
        "./workspace-offboarding",
      ) as typeof import("./workspace-offboarding");
      const suspended: string[] = [];
      const suspend = async (id: string) => {
        suspended.push(id);
        candidate.suspended = true;
      };
      addressOwner = other;
      await assert.rejects(
        suspendDepartingAccount(db, departure, read, suspend),
        /subject or primary address/,
      );
      assert.deepEqual(suspended, []);
      addressOwner = candidate;
      assert.deepEqual(
        await suspendDepartingAccount(db, departure, read, suspend),
        { workspaceId: original },
      );
      assert.deepEqual(suspended, [original]);
      await db
        .update(membershipTransitionRequest)
        .set({ status: "executed" })
        .where(eq(membershipTransitionRequest.id, req));
      const removed: string[] = [];
      const cleanup = {
        workspaceId: original,
        lookup: read,
        remove: async (id: string, etag?: string) => {
          assert.equal(etag, candidate.etag);
          removed.push(id);
        },
      };
      candidate.suspended = false;
      await assert.rejects(
        finishWorkspaceDeparture(db, departure, cleanup),
        /no longer suspended/,
      );
      candidate.suspended = true;
      candidate.primaryEmail = "qa.renamed@start-berlin.com";
      await assert.rejects(
        finishWorkspaceDeparture(db, departure, cleanup),
        /subject or primary address/,
      );
      candidate.primaryEmail = input.companyEmail;
      addressOwner = other;
      await assert.rejects(
        finishWorkspaceDeparture(db, departure, cleanup),
        /subject or primary address/,
      );
      assert.deepEqual(removed, []);
      assert.equal((await profile(input.userId))?.email, input.companyEmail);
      addressOwner = candidate;
      const conflictingOwner = await former("other-link-owner");
      await db.insert(account).values({
        id: uid("conflicting-link"),
        userId: conflictingOwner.userId,
        providerId: "google",
        accountId: original,
      });
      await assert.rejects(
        finishWorkspaceDeparture(db, departure, cleanup),
        /Another Cockpit profile owns/,
      );
      assert.deepEqual(removed, []);
      await db.delete(account).where(eq(account.id, uid("conflicting-link")));
      await finishWorkspaceDeparture(db, departure, cleanup);
      assert.deepEqual(removed, [original]);
    },
  );

  await t.test(
    "a checkpointed reconfirmation can neither reactivate a closed tenure nor propose a payment for it after return",
    async () => {
      const input = await former("stale-reconfirm");
      const term = uid("closed-reconfirmation");
      await db.insert(legalMembership).values({
        id: term,
        userId: input.userId,
        status: "cancelled",
        endedAt: new Date("2001-01-01"),
      });
      assert.deepEqual(await submit(input), { error: null });
      const reconfirm = load(
        "@/inngest/membership-reconfirmation-workflow",
      ).membershipReconfirmationWorkflow;
      const checkpoint = (target: string, period = term) =>
        reconfirm({
          event: { data: { userId: input.userId, legalMembershipId: period } },
          runId: uid("reconfirmation-run"),
          step: {
            run: async (id: string, fn: () => unknown) => {
              if (id === "archive-admission-confirmation")
                return { driveFileId: null };
              if (id === "send-confirmation-email") return;
              if (id === target) return fn();
              if (id === "load-subject-data")
                return {
                  userId: input.userId,
                  firstName: "Fixture",
                  lastName: "Return",
                  email: input.companyEmail,
                  userStatus: "supporting_alumni",
                };
              if (id === "archive-membership-application")
                return { driveFileId: null };
              if (id === "read-user-state-before-activation")
                return {
                  status: "supporting_alumni",
                  department: null,
                  batchNumber: null,
                };
              if (id === "activate-legal-membership") return true;
              if (
                [
                  "write-audit-log-reconfirmed",
                  "user-status-changed",
                  "sync-system-groups-after-activation",
                  "kick-mandate-setup-reminder",
                ].includes(id)
              )
                return;
              throw Error(`Unexpected step ${id}`);
            },
            sendEvent: async () => {},
          },
        });
      assert.deepEqual(await checkpoint("activate-legal-membership"), {
        outcome: "closed",
        legalMembershipId: term,
      });
      await assert.rejects(
        checkpoint("create-proposed-payment"),
        /membership has ended/,
      );
      assert.equal(
        (await profile(input.userId))?.legalMembershipState,
        "former_member",
      );
      assert.equal(
        (
          await db.query.legalMembership.findFirst({
            where: eq(legalMembership.id, term),
          })
        )?.status,
        "cancelled",
      );
      assert.deepEqual(
        await db
          .select()
          .from(membershipPayments)
          .where(eq(membershipPayments.userId, input.userId)),
        [],
      );
      const otherRun = uid("different-processing-run");
      await db.insert(legalMembership).values({
        id: otherRun,
        userId: input.userId,
        status: "processing",
        inngestRunId: uid("other-run"),
      });
      assert.deepEqual(
        await checkpoint("activate-legal-membership", otherRun),
        { outcome: "closed", legalMembershipId: otherRun },
      );
      assert.equal(
        (await profile(input.userId))?.legalMembershipState,
        "former_member",
      );
      await db
        .update(legalMembership)
        .set({ status: "cancelled", endedAt: new Date() })
        .where(eq(legalMembership.id, otherRun));
      const next = uid("later-active-tenure");
      await db.insert(legalMembership).values({
        id: next,
        userId: input.userId,
        status: "active",
        inngestRunId: uid("reconfirmation-run"),
      });
      await db
        .update(user)
        .set({ legalMembershipState: "active_member" })
        .where(eq(user.id, input.userId));
      assert.deepEqual(await checkpoint("create-proposed-payment", next), {
        outcome: "reconfirmed",
        legalMembershipId: next,
      });
      assert.equal(
        (
          await db
            .select()
            .from(membershipPayments)
            .where(eq(membershipPayments.userId, input.userId))
        ).length,
        1,
      );
    },
  );

  for (const exitType of ["cancellation", "alumni_request"] as const) {
    await t.test(
      `${exitType} finishes offboarding an unlinked legacy profile while Workspace is under manual review`,
      async () => {
        const wasAlumniRequest = exitType === "alumni_request";
        const outcome = wasAlumniRequest ? "alumni" : "cancelled";
        const mandate = uid(`legacy-mandate-${exitType}`);
        const input = await former(`legacy-exit-${exitType}`, {
          status: wasAlumniRequest ? "supporting_alumni" : "member",
          legalMembershipState: "active_member",
          phone: "+4915100000000",
          birthDate: "2000-01-01",
          street: "Fixture street",
          city: "Fixture City",
          eventInviteEmail: `${uid(`event-${exitType}`)}@example.invalid`,
          eventEmailPreference: "custom",
          gocardlessMandateId: mandate,
          gocardlessCustomerId: uid(`customer-${exitType}`),
        });
        const { userId, companyEmail, personalEmail } = input;
        await db
          .update(user)
          .set({ email: companyEmail, personalEmail })
          .where(eq(user.id, userId));
        const requestId = uid(`review-request-${exitType}`);
        await db.insert(legalMembership).values({
          id: uid(`review-tenure-${exitType}`),
          userId,
          status: "active",
        });
        await db
          .insert(membershipTransitionRequest)
          .values({ id: requestId, userId, type: exitType, status: "pending" });
        const foreign = uid(`unproven-google-${exitType}`);
        directory.set(foreign, { id: foreign, primaryEmail: companyEmail });
        const workflow = wasAlumniRequest
          ? load("@/inngest/membership-transition-workflow")
              .membershipTransitionWorkflow
          : load("@/inngest/membership-cancellation-workflow")
              .membershipCancellationWorkflow;
        const effects = new Set([
          "read-user-data",
          "read-request-data",
          "read-user-state-before-cancellation",
          "read-user-state-before-alumni-transition",
          "execute-cancellation-transaction",
          "execute-alumni-transition",
          "suspend-google-account",
          "cancel-gocardless-mandate",
          "erase-personal-data",
          "hard-delete-google-account",
          "null-start-email",
        ]);
        const visited: string[] = [];
        const exit = () =>
          workflow({
            runId: uid(`legacy-run-${exitType}`),
            event: {
              data: {
                userId,
                transitionRequestId: requestId,
                type: exitType,
                reason: "resigned",
                requiresAcknowledgement: false,
                keepPersonalEmail: wasAlumniRequest,
              },
            },
            step: {
              run: async (id: string, perform: () => unknown) => {
                visited.push(id);
                if (effects.has(id)) return perform();
              },
              waitForEvent: async () => ({
                data: { acknowledgedByUserId: actorId },
              }),
              sendEvent: async () => {},
              sleep: () =>
                assert.fail(
                  "Manual Workspace review must not schedule an automatic deletion",
                ),
            },
          });
        const mutations = workspaceMutations.length;
        assert.deepEqual(await exit(), {
          outcome,
          transitionRequestId: requestId,
          workspaceCleanup: "manual_review",
        });
        assert.ok(
          visited.includes("cancel-gocardless-mandate") &&
            visited.includes("erase-personal-data"),
        );
        const readExit = () =>
          db.query.membershipTransitionRequest.findFirst({
            where: eq(membershipTransitionRequest.id, requestId),
          });
        const finished = await readExit();
        assert.equal(finished?.status, "executed");
        assert.equal(finished.workspaceReview?.status, "manual_review");
        assert.equal(finished.workspaceReview.phase, "suspension");
        assert.match(
          finished.workspaceReview.reason,
          /No saved Google subject/,
        );
        const person = await profile(userId);
        assert.ok(person);
        assert.equal(person.status, outcome);
        assert.equal(person.legalMembershipState, "former_member");
        assert.deepEqual(
          [
            person.email,
            person.phone,
            person.birthDate,
            person.street,
            person.eventInviteEmail,
            person.gocardlessMandateId,
            person.gocardlessCustomerId,
          ],
          Array(7).fill(null),
        );
        assert.equal(
          person.personalEmail,
          wasAlumniRequest ? personalEmail : null,
        );
        assert.deepEqual(
          cancelledMandates.filter((id) => id === mandate),
          [mandate],
        );
        assert.equal(
          (
            await db.query.legalMembership.findFirst({
              where: eq(legalMembership.userId, userId),
            })
          )?.status,
          "cancelled",
        );
        assert.equal((await exit()).outcome, "closed");
        const logs = await db
          .select()
          .from(auditLog)
          .where(eq(auditLog.subjectId, userId));
        const reviews = logs.filter(
          (l) => l.eventType === "membership.workspace_review_required",
        );
        assert.equal(reviews.length, 1);
        assert.equal(
          reviews[0].metadata.reason,
          finished.workspaceReview.reason,
        );

        input.departureId = requestId;
        assert.match((await submit(input)).error ?? "", /manual review/);
        assert.match(
          (
            await submit({
              ...input,
              companyEmail: `qa.alternative-${userId}@start-berlin.com`,
            })
          ).error ?? "",
          /manual review/,
        );
        const otherProfile = await former(`hold-competitor-${exitType}`);
        assert.match(
          (await submit({ ...otherProfile, companyEmail })).error ?? "",
          /another Cockpit profile or pending invitation/,
        );
        const recheck = load(
          `${path}reinvite-action`,
        ).recheckWorkspaceReviewAction;
        assert.match(
          (await recheck({ userId, requestId })).error ?? "",
          /still reports/,
        );
        const groups = load(
          "../lib/google-workspace/directory.ts",
        ) as typeof import("@/lib/google-workspace/directory");
        await groups.addGroupMember("qa-group@example.invalid", companyEmail);
        await groups.removeGroupMember(
          "qa-group@example.invalid",
          companyEmail,
        );
        assert.equal(workspaceMutations.length, mutations);
        assert.deepEqual(directory.get(foreign), {
          id: foreign,
          primaryEmail: companyEmail,
        });
        const queued = events.length,
          sent = messages.length;
        directory.delete(foreign); // An administrator reconciles the external directory fixture.
        assert.deepEqual(await recheck({ userId, requestId }), { error: null });
        assert.deepEqual(await recheck({ userId, requestId }), { error: null });
        assert.equal((await readExit())?.workspaceReview, null);
        assert.equal(events.length, queued);
        assert.equal(messages.length, sent);
        assert.equal(await request(userId), undefined);
        assert.deepEqual(await submit(input), { error: null }); // A separate explicit confirmation.
        assert.equal(workspaceMutations.length, mutations);
      },
    );
  }

  await t.test(
    "a disputed delayed Google deletion stays in review while its immutable subject still exists",
    async () => {
      const input = await former("manual-deletion");
      const id = uid("held-google-subject"),
        requestId = uid("held-deletion-request");
      await db
        .update(user)
        .set({ email: input.companyEmail, googleWorkspaceSubject: id })
        .where(eq(user.id, input.userId));
      await db.insert(membershipTransitionRequest).values({
        id: requestId,
        userId: input.userId,
        type: "cancellation",
        status: "executed",
      });
      const dep = {
        userId: input.userId,
        transitionRequestId: requestId,
        startEmail: input.companyEmail,
        status: "cancelled" as const,
      };
      const candidate = {
        id,
        primaryEmail: input.companyEmail,
        suspended: false,
        creationTime: "2000-01-01",
      };
      const read = async (key: string) =>
        key === id || key === candidate.primaryEmail ? candidate : null;
      const api = load(
        "./workspace-offboarding",
      ) as typeof import("./workspace-offboarding");
      const perform = () =>
        api.runWorkspaceDepartureStep(db, dep, "deletion", id, () =>
          api.finishWorkspaceDeparture(db, dep, {
            workspaceId: id,
            lookup: read,
            remove: async () => assert.fail(),
          }),
        );
      assert.deepEqual(await perform(), {
        status: "manual_review",
        workspaceId: null,
      });
      assert.deepEqual(await perform(), {
        status: "manual_review",
        workspaceId: null,
      });
      await api.finishWorkspaceDeparture(db, dep); // A legacy null-email checkpoint does not release the hold.
      const record = () =>
        db.query.membershipTransitionRequest.findFirst({
          where: eq(membershipTransitionRequest.id, requestId),
        });
      assert.equal((await record())?.workspaceReview?.phase, "deletion");
      assert.equal((await record())?.workspaceReview?.workspaceId, id);
      candidate.primaryEmail = "qa.renamed-manual@start-berlin.com";
      const administrator = { id: actorId, name: "Fixture Admin" };
      assert.match(
        (
          await api.recheckWorkspaceDeparture(
            db,
            input.userId,
            requestId,
            administrator,
            read,
          )
        ).error ?? "",
        /still reports/,
      );
      const unavailable = async () => {
        throw new Error("Synthetic Directory outage");
      };
      assert.match(
        (
          await api.recheckWorkspaceDeparture(
            db,
            input.userId,
            requestId,
            administrator,
            unavailable,
          )
        ).error ?? "",
        /remains open/,
      );
      assert.ok((await record())?.workspaceReview);
      assert.deepEqual(
        await api.recheckWorkspaceDeparture(
          db,
          input.userId,
          requestId,
          administrator,
          async () => null,
        ),
        { error: null },
      );
    },
  );

  await t.test(
    "Finance can cancel a former member's uncharged proposal and bill from readmission",
    async () => {
      const payments = load(
        "./membership-payments",
      ) as typeof import("./membership-payments");
      const { cancelProposalAction: cancel } = load(
        "@/app/(authenticated)/(app)/(default)/payments/cancel-proposal-action",
      );
      const { declineAction: waive } = load(
        "@/app/(authenticated)/(app)/(default)/payments/decline-action",
      );
      type Charge = Parameters<
        typeof import("@/lib/gocardless/payments").createOneTimePayment
      >[0];
      const charges: Charge[] = [];
      stubs["@/lib/gocardless/payments"] = {
        createOneTimePayment: async (charge: Charge) => {
          charges.push(charge);
          return { id: uid("simulated-collection") };
        },
      };
      const { chargeAction: charge } = load(
        "@/app/(authenticated)/(app)/(default)/payments/charge-action",
      );
      const input = await former("cancel-old-fee");
      const old = await payments.createProposedPayment(
        input.userId,
        "2090-01-16",
      );
      const decision = { id: old.id, reason: "  Previous membership ended  " };
      assert.equal(
        (await payments.getProposedPayments()).find((p) => p.id === old.id)
          ?.canCancelProposal,
        true,
      );
      assert.match((await submit(input)).error ?? "", /Finance/);

      // Managing people alone does not grant Finance authority.
      await assert.rejects(cancel(decision), /authorized/);
      await db
        .insert(userAccessGrant)
        .values({ userId: actorId, grant: "finance_admin" });
      await assert.rejects(cancel({ ...decision, reason: " " }));
      assert.equal((await payments.getPaymentById(old.id))?.status, "proposed");

      const effectsBefore = [directory.size, messages.length, events.length];
      const attempts = await Promise.all([cancel(decision), cancel(decision)]);
      assert.equal(attempts.filter((a) => a.notice === null).length, 1);
      const closed =
        "Finance already cancelled this proposal without waiving the fee.";
      assert.equal(attempts.filter((a) => a.notice === closed).length, 1);
      assert.equal((await waive(decision)).notice, closed);
      const audits = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.subjectId, input.userId));
      const receipts = audits.filter(
        (a) => a.eventType === "payment.proposal_cancelled",
      );
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].actorId, actorId);
      assert.equal(receipts[0].description, decision.reason.trim());
      assert.equal(receipts[0].metadata.paymentId, old.id);
      assert.equal(
        (await payments.getPaymentById(old.id))?.gocardlessPaymentId,
        null,
      );
      assert.equal(await payments.isMemberCovered(input.userId), false);
      assert.deepEqual(
        [directory.size, messages.length, events.length],
        effectsBefore,
      );
      assert.equal(
        (await payments.getMembersNeedingProposal(db, [input.userId])).length,
        0,
      );
      assert.deepEqual(await submit(input), { error: null });

      const admitted = new Date();
      admitted.setUTCDate(admitted.getUTCDate() - 3);
      const admissionDate = admitted.toISOString().slice(0, 10);
      await db.insert(legalMembership).values({
        id: uid("fresh-fee-term"),
        userId: input.userId,
        status: "active",
        startedAt: admitted,
        activatedAt: admitted,
      });
      await db
        .update(user)
        .set({ legalMembershipState: "active_member" })
        .where(eq(user.id, input.userId));
      assert.equal(
        (await payments.getMembersNeedingProposal(db, [input.userId])).length,
        0,
      );
      await db
        .update(user)
        .set({ gocardlessMandateId: uid("fresh-fee-mandate") })
        .where(eq(user.id, input.userId));
      const eligible = await payments.getMembersNeedingProposal(db, [
        input.userId,
      ]);
      assert.equal(await payments.batchCreateProposedPayments(eligible), 1);
      assert.equal(await payments.batchCreateProposedPayments(eligible), 0);
      const history = await db
        .select()
        .from(membershipPayments)
        .where(eq(membershipPayments.userId, input.userId));
      assert.equal(history.length, 2);
      assert.equal(history.find((p) => p.id === old.id)?.status, "cancelled");
      assert.equal(
        history.find((p) => p.id === old.id)?.activationDate,
        "2090-01-16",
      );
      const newFee = history.find((p) => p.status === "proposed");
      assert.equal(newFee?.activationDate, admissionDate);
      assert.equal(newFee?.amount, 4000);
      assert.equal(newFee?.gocardlessPaymentId, null);

      assert.deepEqual(charges, []);
      assert.ok(newFee);
      await charge({ id: newFee.id });
      await charge({ id: newFee.id });
      assert.deepEqual(charges, [
        {
          mandateId: uid("fresh-fee-mandate"),
          amount: 4000,
          idempotencyKey: newFee.id,
        },
      ]);

      const waived = await former("waived-fee", {
        status: "alumni",
        legalMembershipState: "not_member",
      });
      const waivedFee = await payments.createProposedPayment(
        waived.userId,
        "2090-01-16",
      );
      assert.equal(
        (await payments.getProposedPayments()).find(
          (p) => p.id === waivedFee.id,
        )?.canCancelProposal,
        true,
      );
      await waive({ id: waivedFee.id, reason: "Fee waived by Finance" });
      assert.equal(
        (await cancel({ ...decision, id: waivedFee.id })).notice,
        "Finance already waived the fee for this membership year.",
      );
      assert.equal(await payments.isMemberCovered(waived.userId), true);
    },
  );

  await t.test(
    "a cancelled proposal preserves fees actually paid before an import",
    async () => {
      const payments = load(
        "./membership-payments",
      ) as typeof import("./membership-payments");
      const { cancelProposalAction: cancel } = load(
        "@/app/(authenticated)/(app)/(default)/payments/cancel-proposal-action",
      );
      const admitted = new Date();
      admitted.setUTCDate(admitted.getUTCDate() - 7);
      for (const daysToRenewal of [30, -2]) {
        const input = await former(`imported-payment-${daysToRenewal}`);
        const renewal = new Date();
        renewal.setUTCDate(renewal.getUTCDate() + daysToRenewal);
        const renewalDate = renewal.toISOString().slice(0, 10);
        const lastPayment = new Date(renewal);
        lastPayment.setUTCFullYear(lastPayment.getUTCFullYear() - 1);
        await db.insert(legalMembership).values({
          id: uid(`old-import-${daysToRenewal}`),
          userId: input.userId,
          status: "cancelled",
          startedAt: lastPayment,
          importedPaidThroughAt: lastPayment,
        });
        const old = await payments.createProposedPayment(
          input.userId,
          renewalDate,
        );
        assert.equal(
          (await cancel({ id: old.id, reason: "Old membership ended." }))
            .notice,
          null,
        );
        assert.deepEqual(await submit(input), { error: null });
        await db.insert(legalMembership).values({
          id: uid(`readmission-${daysToRenewal}`),
          userId: input.userId,
          status: "active",
          startedAt: admitted,
          activatedAt: admitted,
        });
        await db
          .update(user)
          .set({
            legalMembershipState: "active_member",
            gocardlessMandateId: uid(`new-import-mandate-${daysToRenewal}`),
          })
          .where(eq(user.id, input.userId));
        assert.equal(
          await payments.isMemberCovered(input.userId),
          daysToRenewal > 0,
        );
        const candidates = await payments.getMembersNeedingProposal(db, [
          input.userId,
        ]);
        assert.equal(
          await payments.batchCreateProposedPayments(candidates),
          daysToRenewal > 0 ? 0 : 1,
        );
        const rows = await db
          .select()
          .from(membershipPayments)
          .where(eq(membershipPayments.userId, input.userId));
        assert.equal(
          rows.find((row) => row.status === "proposed")?.activationDate,
          daysToRenewal > 0 ? undefined : renewalDate,
        );
        assert.equal(
          rows.find((row) => row.id === old.id)?.status,
          "cancelled",
        );
      }
    },
  );

  await t.test(
    "cannot cancel a current member's proposal or a payment already with the provider",
    async () => {
      const { cancelProposalAction: cancel } = load(
        "@/app/(authenticated)/(app)/(default)/payments/cancel-proposal-action",
      );
      const payments = load(
        "./membership-payments",
      ) as typeof import("./membership-payments");
      for (const [status, legal, paymentStatus, providerId] of [
        ["supporting_alumni", "active_member", "proposed", null],
        ["cancelled", "active_member", "proposed", null],
        ["member", "not_member", "proposed", null],
        ["alumni", "former_member", "proposed", uid("external-proposal")],
        ["cancelled", "former_member", "pending", null],
        ["cancelled", "former_member", "submitted", uid("external-payment")],
      ] as const) {
        const input = await former(
          `guard-${status}-${legal}-${paymentStatus}`,
          { status, legalMembershipState: legal },
        );
        const id = uid(`guard-fee-${input.userId}`);
        await db.insert(membershipPayments).values({
          id,
          userId: input.userId,
          status: paymentStatus,
          activationDate: "2001-01-16",
          gocardlessPaymentId: providerId,
        });
        const visible = (await payments.getProposedPayments()).find(
          (row) => row.id === id,
        );
        assert.equal(visible?.canCancelProposal ?? false, false);
        const stale = await cancel({
          id,
          reason: "Attempt from a stale drawer",
        });
        assert.match(stale.notice, /no longer available/);
        const stored = await payments.getPaymentById(id);
        assert.equal(stored?.status, paymentStatus);
        assert.equal(stored?.gocardlessPaymentId, providerId);
      }
    },
  );

  await t.test(
    "a returned legacy alumnus with only an old batch starts at the new admission, without a backdated follow-up",
    async () => {
      const payments = load(
        "./membership-payments",
      ) as typeof import("./membership-payments");
      const batchNumber = 20000000 + parseInt(run.slice(0, 5), 16);
      const oldBatchDate = "2001-04-15";
      await db
        .insert(batch)
        .values({ number: batchNumber, startDate: oldBatchDate });
      const returning = await former("imported-alumni", {
        status: "alumni",
        legalMembershipState: "not_member",
        batchNumber,
      });
      assert.deepEqual(await submit(returning), { error: null });
      const welcome = events.at(-1);
      assert.ok(welcome);
      await runWorkflow(welcome);
      assert.equal(await request(returning.userId), undefined);
      assert.equal(
        await db.query.legalMembership.findFirst({
          where: eq(legalMembership.userId, returning.userId),
        }),
        undefined,
      );
      assert.equal(
        await db.query.membershipTransitionRequest.findFirst({
          where: eq(membershipTransitionRequest.userId, returning.userId),
        }),
        undefined,
      );
      assert.equal(
        await db.query.membershipPayments.findFirst({
          where: eq(membershipPayments.userId, returning.userId),
        }),
        undefined,
      );
      const now = new Date();
      const admissionDate = now.toISOString().slice(0, 10);
      await db.insert(legalMembership).values({
        id: uid("first-return-tenure"),
        userId: returning.userId,
        status: "active",
        startedAt: now,
        activatedAt: now,
      });
      await db
        .update(user)
        .set({
          legalMembershipState: "active_member",
          gocardlessMandateId: uid("first-return-mandate"),
        })
        .where(eq(user.id, returning.userId));
      const selected = await payments.getMembersNeedingProposal(db, [
        returning.userId,
      ]);
      assert.equal(selected[0]?.returnAdmissionDate, admissionDate);
      assert.equal(await payments.batchCreateProposedPayments(selected), 1);
      const proposal = await db.query.membershipPayments.findFirst({
        where: eq(membershipPayments.userId, returning.userId),
      });
      assert.ok(proposal);
      assert.equal(proposal.activationDate, admissionDate);
      await db
        .update(membershipPayments)
        .set({ status: "paid_out", gocardlessPaymentId: uid("settled-return") })
        .where(eq(membershipPayments.id, proposal.id));
      const next = await payments.getMembersNeedingProposal(db, [
        returning.userId,
      ]);
      assert.equal(await payments.batchCreateProposedPayments(next), 0);
      assert.equal(await payments.batchCreateProposedPayments(selected), 0); // A delayed copy of the first selection is safe too.
      const history = await db
        .select()
        .from(membershipPayments)
        .where(eq(membershipPayments.userId, returning.userId));
      assert.deepEqual(
        history.map((p) => [
          p.id,
          p.status,
          p.activationDate,
          p.gocardlessPaymentId,
        ]),
        [[proposal.id, "paid_out", admissionDate, uid("settled-return")]],
      );

      // Normal first admission still starts with the cohort. A mere invitation request is insufficient.
      const first = await former("ordinary-first-cycle", {
        status: "member",
        legalMembershipState: "active_member",
        batchNumber,
        gocardlessMandateId: uid("ordinary-first-mandate"),
      });
      await db.insert(legalMembership).values({
        id: uid("ordinary-first-tenure"),
        userId: first.userId,
        status: "active",
        startedAt: now,
        activatedAt: now,
      });
      await db.insert(auditLog).values({
        id: uid("unfulfilled-request"),
        category: "user",
        eventType: "user.reinvitation_requested",
        subjectId: first.userId,
      });
      const ordinary = await payments.getMembersNeedingProposal(db, [
        first.userId,
      ]);
      assert.equal(ordinary[0]?.returnAdmissionDate, null);
      assert.equal(await payments.batchCreateProposedPayments(ordinary), 1);
      assert.equal(
        (
          await db.query.membershipPayments.findFirst({
            where: eq(membershipPayments.userId, first.userId),
          })
        )?.activationDate,
        oldBatchDate,
      );
    },
  );

  await t.test(
    "ordinary account creation still queues the two welcome messages for its own profile",
    async () => {
      const { createUserAction } = load(
        "@/app/(authenticated)/(app)/(default)/admin/people/create-user-action",
      );
      const { onboardNewUserWorkflow } = load("@/inngest/new-user-workflow");
      const personalEmail = `${uid("ordinary")}@example.invalid`;
      const companyEmail = `qa.${uid("ordinary")}@start-berlin.com`;
      const fields = {
        ...defaults,
        personalEmail,
        companyEmail,
        status: "onboarding",
        department: "events",
      };
      await createUserAction(fields);
      const created = events.at(-1);
      assert.ok(created);
      assert.equal(created.name, realEvents.userCreated.name);
      const offset = messages.length;
      await onboardNewUserWorkflow({
        event: created,
        step: {
          run: (_id: string, callback: () => unknown) => callback(),
          sendEvent: () => {},
          sleep: () => {},
        },
      });
      assert.deepEqual(
        messages.slice(offset).map((message) => message.to),
        [personalEmail, companyEmail],
      );
      assert.equal((await profile(created.data.userId))?.status, "onboarding");
    },
  );
});

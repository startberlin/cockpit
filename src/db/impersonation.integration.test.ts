import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { it } from "node:test";
import { eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { signCookieValue } from "@/lib/auth-cookies";
import { auditLog, session, user, userAccessGrant } from "./schema";

// Set IMPERSONATION_TEST_DATABASE_URL to a migrated local start_cockpit_impersonation_qa database.
const url = process.env.IMPERSONATION_TEST_DATABASE_URL;

it("switches and restores through the server actions with real sessions", {
  skip: !url,
}, async (t) => {
  assert.ok(url);
  const local = new URL(url);
  assert.ok(["localhost", "127.0.0.1"].includes(local.hostname));
  assert.equal(local.pathname, "/start_cockpit_impersonation_qa");
  for (const [key, value] of local.searchParams) {
    assert.ok(key === "host" && isAbsolute(value) && !value.includes(","));
  }
  const secret = randomBytes(32).toString("hex");
  const { cookies } = new NextResponse();
  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const originalLoad = modules._load;
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "next/headers": {
      cookies: () => cookies,
      headers: () =>
        new Headers({
          cookie: cookies
            .getAll()
            .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
            .join("; "),
        }),
    },
    "@/env": {
      env: {
        DATABASE_URL: url,
        BETTER_AUTH_URL: "https://cockpit.example.test",
        NEXT_PUBLIC_COCKPIT_URL: "https://cockpit.example.test",
        BETTER_AUTH_SECRET: secret,
      },
    },
  };
  t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, main: boolean) =>
      Object.hasOwn(stubs, request)
        ? stubs[request]
        : originalLoad.call(modules, request, parent, main),
  );
  const db = (load("@/db") as typeof import("@/db")).default;
  const { getCurrentSession } = load("@/db/user") as typeof import("@/db/user");
  const { impersonateAction: start } = load(
    "@/app/(authenticated)/(app)/(default)/admin/people/[id]/impersonate-action",
  ) as typeof import("@/app/(authenticated)/(app)/(default)/admin/people/[id]/impersonate-action");
  const { stopImpersonatingAction: stop } = load(
    "@/components/stop-impersonating-action",
  ) as typeof import("@/components/stop-impersonating-action");
  const admin = randomUUID();
  const member = randomUUID();
  t.after(async () => {
    await db.delete(auditLog).where(eq(auditLog.actorId, admin));
    await db.delete(user).where(inArray(user.id, [admin, member]));
    await db.$client.end();
  });
  await db.insert(user).values(
    [admin, member].map((id) => ({
      id,
      name: "Test User",
      email: `${id}@example.test`,
      firstName: "Test",
      lastName: "User",
      status: "member" as const,
    })),
  );
  const login = async () => {
    const token = randomUUID();
    const id = randomUUID();
    await db.insert(session).values({
      id,
      userId: admin,
      token,
      expiresAt: new Date(Date.now() + 7 * 86400000),
    });
    cookies.set(
      "__Secure-better-auth.session_token",
      await signCookieValue(token, secret),
    );
    return id;
  };
  const first = await login();
  await db
    .insert(userAccessGrant)
    .values({ userId: member, grant: "super_admin" });
  assert.ok((await start({ userId: member })).serverError);
  await db
    .insert(userAccessGrant)
    .values({ userId: admin, grant: "super_admin" });
  assert.ok((await start({ userId: admin })).serverError);
  assert.equal((await getCurrentSession())?.session.id, first);
  const switchToMember = async () => {
    assert.ok((await start({ userId: member })).data?.started);
    const switched = await getCurrentSession();
    assert.equal(switched?.user.id, member);
    assert.equal(switched?.session.impersonatedBy, admin);
    return switched.session.id;
  };
  const temporary = await switchToMember();
  assert.ok((await start({ userId: admin })).serverError);
  assert.equal((await stop()).data?.restored, true);
  assert.equal((await getCurrentSession())?.session.id, first);
  assert.equal(
    await db.query.session.findFirst({ where: eq(session.id, temporary) }),
    undefined,
  );
  const log = await db
    .select({ type: auditLog.eventType, subject: auditLog.subjectId })
    .from(auditLog)
    .where(eq(auditLog.actorId, admin))
    .orderBy(auditLog.createdAt);
  assert.deepEqual(log, [
    { type: "user.impersonated", subject: member },
    { type: "user.impersonation_stopped", subject: member },
  ]);

  for (const condition of [
    "expired",
    "revoked",
    "wrong owner",
    "missing proof",
    "lost grant",
  ]) {
    await t.test(condition, async () => {
      const id = await login();
      const switched = await switchToMember();
      if (condition === "expired")
        await db
          .update(session)
          .set({ expiresAt: new Date(0) })
          .where(eq(session.id, id));
      if (condition === "revoked")
        await db.delete(session).where(eq(session.id, id));
      if (condition === "wrong owner")
        await db
          .update(session)
          .set({ userId: member })
          .where(eq(session.id, id));
      if (condition === "missing proof")
        cookies.delete("__Secure-better-auth.admin_session");
      if (condition === "lost grant")
        await db
          .delete(userAccessGrant)
          .where(eq(userAccessGrant.userId, admin));
      assert.equal((await stop()).data?.restored, false);
      assert.equal(await getCurrentSession(), null);
      assert.equal(
        await db.query.session.findFirst({ where: eq(session.id, switched) }),
        undefined,
      );
    });
  }
});

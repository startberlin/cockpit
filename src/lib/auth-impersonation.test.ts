import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { it } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { NextResponse } from "next/server";
import {
  IMPERSONATION_DURATION_MS,
  IMPERSONATION_TOKEN_PREFIX,
  impersonationCookies,
  impersonationHooks,
} from "./auth-impersonation";

async function setup(baseURL = "https://cockpit.example.test") {
  const auth = betterAuth({
    baseURL,
    secret: randomBytes(32).toString("hex"),
    database: memoryAdapter({ user: [], session: [], account: [] }),
    session: {
      cookieCache: { enabled: false },
      additionalFields: { impersonatedBy: { type: "string", input: false } },
    },
    hooks: impersonationHooks,
  });
  const context = await auth.$context;
  const adapter = context.internalAdapter;
  async function createUser(name: string) {
    return adapter.createUser(
      {
        name,
        email: `${name}@example.test`,
        emailVerified: true,
      },
      { method: "admin" },
    );
  }
  const admin = await createUser("admin");
  const member = await createUser("member");
  const original = await adapter.createSession(admin.id);
  const temporary = await adapter.createSession(
    member.id,
    false,
    {
      token: IMPERSONATION_TOKEN_PREFIX + randomBytes(32).toString("hex"),
      impersonatedBy: admin.id,
      expiresAt: new Date(Date.now() + IMPERSONATION_DURATION_MS),
    },
    true,
  );
  const { cookies } = new NextResponse();
  const jar = impersonationCookies(context, cookies);
  const headers = () =>
    new Headers({
      cookie: cookies
        .getAll()
        .filter((c) => c.value)
        .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
        .join("; "),
    });
  const read = () => auth.api.getSession({ headers: headers() });
  return { auth, cookies, jar, original, temporary, read, headers };
}

for (const secure of [true, false]) {
  const prefix = secure ? "__Secure-" : "";
  it(`Better Auth resolves the switched and restored identity over ${secure ? "HTTPS" : "HTTP"}`, async () => {
    const { jar, cookies, original, temporary, read } = await setup(
      secure ? "https://cockpit.example.test" : "http://localhost:3000",
    );
    await jar.stop(original);
    assert.equal((await read())?.user.id, original.userId);
    if (secure) {
      cookies.set("better-auth.session_token", "obsolete");
      cookies.set("better-auth.admin_session", "obsolete");
    }

    await jar.start(original.id, temporary);
    const active = await read();
    assert.equal(active?.user.id, temporary.userId);
    assert.equal(active?.session.impersonatedBy, original.userId);
    assert.equal(
      active?.session.expiresAt.getTime(),
      temporary.expiresAt.getTime(),
    );
    for (const name of ["session_token", "admin_session"]) {
      const cookie = cookies.get(`${prefix}better-auth.${name}`);
      assert.ok(cookie?.value);
      assert.equal(cookie.httpOnly, true);
      assert.equal(cookie.secure, secure);
      assert.equal(cookie.sameSite, "lax");
      assert.equal(cookie.path, "/");
      assert.ok(!cookie.value.includes(original.token));
      if (secure) assert.equal(cookies.get(`better-auth.${name}`)?.maxAge, 0);
    }
    assert.equal(await jar.originalId(temporary.id), original.id);
    await jar.stop(original);
    assert.equal((await read())?.session.id, original.id);
    assert.equal(await jar.originalId(temporary.id), null);
  });
}

it("rejects a return cookie for a different switch or with an invalid signature", async () => {
  const { cookies, jar, original, temporary, read } = await setup();
  await jar.start(original.id, temporary);
  assert.equal(await jar.originalId("another-session"), null);
  const name = "__Secure-better-auth.admin_session";
  const cookie = cookies.get(name);
  assert.ok(cookie);
  cookies.set(name, cookie.value.replace(original.id, "different"));
  assert.equal(await jar.originalId(temporary.id), null);
  await jar.stop(null);
  assert.equal(await read(), null);
  assert.equal(cookies.get(name)?.maxAge, 0);
});

it("clears the return cookie on ordinary sign-out", async () => {
  const { auth, jar, original, temporary, headers } = await setup();
  await jar.start(original.id, temporary);
  const response = await auth.api.signOut({
    headers: headers(),
    asResponse: true,
  });
  assert.ok(
    response.headers
      .getSetCookie()
      .some(
        (cookie) =>
          cookie.startsWith("__Secure-better-auth.admin_session=;") &&
          cookie.includes("Max-Age=0"),
      ),
  );
});

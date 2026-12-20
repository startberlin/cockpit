import type { AuthContext, BetterAuthCookie } from "better-auth";
import {
  createAuthMiddleware,
  setShouldSkipSessionRefresh,
} from "better-auth/api";
import { expireCookie } from "better-auth/cookies";
import type { cookies } from "next/headers";
import { signCookieValue, verifySignedCookie } from "./auth-cookies";

export const IMPERSONATION_TOKEN_PREFIX = "imp_";
export const IMPERSONATION_DURATION_MS = 60 * 60 * 1000;

export const impersonationHooks = {
  before: createAuthMiddleware(async (ctx) => {
    // A short-lived session would otherwise immediately qualify for the
    // normal sliding renewal. The marker is part of the signed token.
    const { sessionToken } = ctx.context.authCookies;
    if (
      ctx.getCookie(sessionToken.name)?.startsWith(IMPERSONATION_TOKEN_PREFIX)
    ) {
      await setShouldSkipSessionRefresh(true);
    }
    if (ctx.path === "/sign-out") {
      expireCookie(ctx, ctx.context.createAuthCookie("admin_session"));
    }
  }),
};

type Session = { id: string; token: string; expiresAt: Date };
type CookieStore = Pick<Awaited<ReturnType<typeof cookies>>, "get" | "set">;

export function impersonationCookies(
  {
    authCookies,
    createAuthCookie,
    secret,
  }: Pick<AuthContext, "authCookies" | "createAuthCookie" | "secret">,
  store: CookieStore,
) {
  const { sessionToken, dontRememberToken } = authCookies;
  const admin = createAuthCookie("admin_session");
  const sessionOnly = !!store.get(dontRememberToken.name)?.value;

  function write(cookie: BetterAuthCookie, value: string, expiresAt?: Date) {
    store.set(cookie.name, value, {
      ...cookie.attributes,
      sameSite: "lax",
      httpOnly: true,
      maxAge: value ? undefined : 0,
      expires: sessionOnly ? undefined : expiresAt,
    });
  }

  return {
    async start(originalId: string, temporary: Session) {
      // Only a signed reference to this pair of sessions is kept in the
      // browser. It cannot itself be used as an admin session token.
      const [reference, token] = await Promise.all([
        signCookieValue(`impersonation:${temporary.id}:${originalId}`, secret),
        signCookieValue(temporary.token, secret),
      ]);
      // Remove cookies left by the former HTTPS implementation.
      for (const name of [
        "better-auth.admin_session",
        "better-auth.session_token",
      ]) {
        if (
          name !== sessionToken.name &&
          name !== admin.name &&
          store.get(name)
        ) {
          write({ name, attributes: sessionToken.attributes }, "");
        }
      }
      write(admin, reference, temporary.expiresAt);
      write(sessionToken, token, temporary.expiresAt);
    },
    async originalId(temporaryId: string) {
      const raw = store.get(admin.name)?.value;
      if (!raw) return null;
      const value = await verifySignedCookie(raw, secret);
      const prefix = `impersonation:${temporaryId}:`;
      return value?.startsWith(prefix) ? value.slice(prefix.length) : null;
    },
    async stop(original: Pick<Session, "token" | "expiresAt"> | null) {
      const token = original
        ? await signCookieValue(original.token, secret)
        : "";
      write(admin, "");
      write(sessionToken, token, original?.expiresAt);
    },
  };
}

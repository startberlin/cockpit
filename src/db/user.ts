import "server-only";

import { headers } from "next/headers";
import { cache } from "react";
import { auth } from "@/lib/auth";
import type { User } from "./schema/auth";

export const getCurrentSession = cache(async () =>
  auth.api.getSession({ headers: await headers() }),
);

export const getCurrentUser = cache(async () => {
  const session = await getCurrentSession();
  return session ? (session.user as unknown as User) : null;
});

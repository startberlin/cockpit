import { and, eq, or, sql } from "drizzle-orm";
import db from "@/db";
import { account, user } from "@/db/schema/auth";

type Store = Pick<typeof db, "query">;

export async function googleIdentityMatches(
  userId: string | undefined,
  subject: unknown,
  email?: string,
  store: Store = db,
) {
  if (typeof subject !== "string" || !subject) return false;
  const [target, pinnedOwner, emailOwner, links] = await Promise.all([
    userId
      ? store.query.user.findFirst({
          where: eq(user.id, userId),
          columns: {
            id: true,
            email: true,
            status: true,
            googleWorkspaceSubject: true,
          },
        })
      : undefined,
    store.query.user.findFirst({
      where: eq(user.googleWorkspaceSubject, subject),
      columns: { id: true },
    }),
    email
      ? store.query.user.findFirst({
          where: sql`lower(${user.email}) = ${email.toLowerCase()}`,
          columns: { id: true, googleWorkspaceSubject: true },
        })
      : undefined,
    store.query.account.findMany({
      where: and(
        eq(account.providerId, "google"),
        or(
          eq(account.accountId, subject),
          userId ? eq(account.userId, userId) : undefined,
        ),
      ),
      columns: { userId: true, accountId: true },
    }),
  ]);
  if (pinnedOwner && pinnedOwner.id !== target?.id) return false;
  if (
    emailOwner?.googleWorkspaceSubject &&
    (emailOwner.id !== target?.id ||
      emailOwner.googleWorkspaceSubject !== subject)
  )
    return false;
  if (
    links.some(
      (link) => link.userId !== target?.id || link.accountId !== subject,
    )
  )
    return false;
  if (!target?.googleWorkspaceSubject) return true; // An ordinary unlinked profile can sign in for the first time.
  return (
    target.googleWorkspaceSubject === subject &&
    target.email !== null &&
    target.status !== "cancelled" &&
    target.status !== "alumni" &&
    (email === undefined || target.email.toLowerCase() === email.toLowerCase())
  );
}

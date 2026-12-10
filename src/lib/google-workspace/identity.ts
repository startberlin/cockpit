import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import db from "@/db";
import { account, user } from "@/db/schema/auth";
import { membershipTransitionRequest as transition } from "@/db/schema/membership-transition-request";
import { profileReinvitation } from "@/db/schema/profile-reinvitation";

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
          where: and(
            isNotNull(user.googleWorkspaceSubject),
            sql`lower(${user.email}) = ${email.toLowerCase()}`,
          ),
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
  if (target && (!target.email || target.status === "cancelled")) return false;
  if (
    target?.status === "alumni" &&
    (await store.query.membershipTransitionRequest.findFirst({
      columns: { id: true },
      where: and(
        eq(transition.userId, target.id),
        eq(transition.type, "alumni_request"),
        inArray(transition.status, ["acknowledged", "executed"]),
      ),
    }))
  )
    return false;
  let expected = target?.googleWorkspaceSubject;
  if (!expected) {
    const reservations = await store.query.profileReinvitation.findMany({
      columns: { userId: true, workspaceId: true },
      where: or(
        eq(profileReinvitation.workspaceId, subject),
        userId ? eq(profileReinvitation.userId, userId) : undefined,
      ),
    });
    if (
      reservations.some(
        (reservation) =>
          reservation.userId !== target?.id ||
          !reservation.workspaceId ||
          reservation.workspaceId !== subject,
      )
    )
      return false;
    expected = reservations[0]?.workspaceId;
  }
  if (!expected) return true; // An ordinary unlinked profile can sign in for the first time.
  return (
    expected === subject &&
    target?.email != null &&
    (email === undefined || target.email.toLowerCase() === email.toLowerCase())
  );
}

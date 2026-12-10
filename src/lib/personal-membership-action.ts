import "server-only";
import { getCurrentSession } from "@/db/user";

export async function hasPersonalMembershipSession(userId: string) {
  const current = await getCurrentSession();
  return current?.user.id === userId && !current.session.impersonatedBy;
}

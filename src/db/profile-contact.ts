import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import db from "@/db";
import { user } from "@/db/schema/auth";
import { profileReinvitation as invitation } from "@/db/schema/profile-reinvitation";
import { InvitationContactError } from "@/lib/invitation-contact-error";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ContactUpdate = Partial<
  Pick<
    typeof user.$inferInsert,
    | "personalEmail"
    | "eventInviteEmail"
    | "eventEmailPreference"
    | "phone"
    | "birthDate"
    | "street"
    | "state"
    | "city"
    | "zip"
    | "country"
    | "dataLastConfirmedAt"
  >
>;

export async function lockInvitationAddresses(tx: Tx, addresses: string[]) {
  // Always take address locks in the same order, before locking a person.
  for (const address of [
    ...new Set(addresses.map((value) => value.trim().toLowerCase())),
  ].sort())
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${address}, 0))`,
    );
}

export function findReservedAddress(
  tx: Tx,
  addresses: string[],
  exceptUserId?: string,
) {
  return tx.query.profileReinvitation.findFirst({
    columns: { id: true },
    where: and(
      exceptUserId ? ne(invitation.userId, exceptUserId) : undefined,
      or(
        inArray(invitation.companyEmail, addresses),
        inArray(invitation.personalEmail, addresses),
      ),
    ),
  });
}

// Keep recipient changes, including self-service onboarding, serialized with
// reservation and delivery. A case-only edit keeps the exact confirmed value.
export async function updateProfileContact(
  userId: string,
  changes: ContactUpdate,
  transaction?: Tx,
) {
  async function apply(tx: Tx) {
    const addresses = [changes.personalEmail, changes.eventInviteEmail].flatMap(
      (email) => (email ? [email.trim().toLowerCase()] : []),
    );
    await lockInvitationAddresses(tx, addresses);
    const [before] = await tx
      .select()
      .from(user)
      .where(eq(user.id, userId))
      .for("update");
    if (!before) throw new Error("Profile not found.");
    const own = await tx.query.profileReinvitation.findFirst({
      where: eq(invitation.userId, userId),
    });
    let personalEmail = changes.personalEmail;
    if (own && personalEmail !== undefined) {
      if (personalEmail?.trim().toLowerCase() === own.personalEmail)
        personalEmail = own.personalEmail;
      else if (
        own.stage !== "reserved" ||
        personalEmail !== before.personalEmail
      )
        throw new InvitationContactError();
    }
    if (addresses.length && (await findReservedAddress(tx, addresses, userId)))
      throw new InvitationContactError();
    await tx
      .update(user)
      .set({ ...changes, personalEmail })
      .where(eq(user.id, userId));
    return before;
  }
  return transaction ? apply(transaction) : db.transaction(apply);
}

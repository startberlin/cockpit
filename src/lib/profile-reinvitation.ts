import { z } from "zod";
import { companyEmailSchema } from "@/app/(authenticated)/(app)/(default)/admin/people/create-user-schema";
import type { LegalMembershipState, UserStatus } from "@/db/schema/auth";

const normalizedEmail = z.string().trim().toLowerCase();

export const reinviteProfileSchema = z.object({
  userId: z.string().min(1),
  departureId: z.string().nullable(),
  personalEmail: normalizedEmail
    .pipe(z.email())
    .refine(
      (email) => !email.endsWith("@start-berlin.com"),
      "Enter the person's private email address.",
    ),
  companyEmail: normalizedEmail.pipe(companyEmailSchema),
  confirmed: z
    .boolean()
    .refine(Boolean, "Confirm the person's identity and private address."),
});

export type ReinviteProfileInput = z.infer<typeof reinviteProfileSchema>;

export function isFormerProfile(profile: {
  status: UserStatus;
  legalMembershipState: LegalMembershipState;
}) {
  return (
    (profile.status === "alumni" || profile.status === "cancelled") &&
    profile.legalMembershipState !== "active_member"
  );
}

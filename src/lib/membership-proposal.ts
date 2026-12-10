import type { User } from "@/db/schema/auth";
import type { LegalMembershipStatus } from "@/db/schema/legal-membership";
import { isLegalMember } from "@/lib/legal-membership/legal-privileges";
import { SYSTEM_USER_EMAIL } from "@/lib/user-status";

type ProposalSubject = Pick<User, "email" | "status" | "legalMembershipState">;

export function getProposalSubjectBlockReason(person: ProposalSubject) {
  if (isLegalMember(person)) {
    return "This person already has an active legal membership.";
  }
  if (
    person.status !== "onboarding" &&
    person.status !== "member" &&
    person.status !== "supporting_alumni"
  ) {
    return "This person must be invited back to Cockpit before a membership proposal.";
  }
  const email = person.email?.trim().toLowerCase();
  if (!email || email === SYSTEM_USER_EMAIL) {
    return "This person needs an individual Cockpit sign-in address.";
  }
  return null;
}

export function getMembershipProposalBlockReason(
  person: ProposalSubject,
  membership: {
    status: LegalMembershipStatus;
    inngestRunId: string | null;
  } | null,
): string | null {
  const subjectBlockReason = getProposalSubjectBlockReason(person);
  if (subjectBlockReason) return subjectBlockReason;

  switch (membership?.status) {
    case "admission_pending":
      return membership.inngestRunId
        ? "A board admission vote is already in progress for this member."
        : null;
    case "application_pending":
      return "The board has already approved this member. They need to submit their membership application in My membership.";
    case "membership_reconfirmation_pending":
      return "This member already has a membership reconfirmation in progress.";
    case "processing":
      return "This member's membership application is already being processed.";
    case "active":
      return "This member already has an active legal membership.";
    default:
      return null;
  }
}

import { getReconfirmationFailureCount } from "@/db/reconfirmation-failures";
import { events, inngest } from "@/lib/inngest";

export async function publishMembershipSubmission(
  legalMembershipId: string,
  userId: string,
  isReconfirmation: boolean,
) {
  // Only a terminal failure opens another delivery window for this signature.
  const failures = isReconfirmation
    ? await getReconfirmationFailureCount(userId, legalMembershipId)
    : 0;
  const id = `membership-submission-${legalMembershipId}${failures ? `-retry-${failures}` : ""}`;
  return inngest.send(
    isReconfirmation
      ? {
          id,
          name: events.reconfirmationSubmitted.name,
          data: { legalMembershipId, userId },
        }
      : {
          id,
          name: events.applicationSubmitted.name,
          data: { legalMembershipId },
        },
  );
}

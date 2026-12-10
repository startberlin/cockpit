import { events, inngest } from "@/lib/inngest";

export function publishMembershipSubmission(
  legalMembershipId: string,
  userId: string,
  isReconfirmation: boolean,
) {
  const id = `membership-submission-${legalMembershipId}`;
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

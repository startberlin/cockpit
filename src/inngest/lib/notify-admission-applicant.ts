import { and, eq } from "drizzle-orm";
import db from "@/db";
import { legalMembership } from "@/db/schema/legal-membership";
import MembershipApplicationReadyEmail from "@/emails/membership/admission/membership-application-ready";
import { env } from "@/env";
import { sendEmail } from "@/lib/email";
import { getProposalSubjectBlockReason } from "@/lib/membership-proposal";
import {
  getOnboardingPath,
  getOnboardingProgress,
} from "@/schema/onboarding-progress";

// Each reminder uses the current recipient and the next step they can take.
export async function notifyAdmissionApplicant(
  legalMembershipId: string,
  subjectUserId: string,
  isReminder: boolean,
) {
  const tenure = await db.query.legalMembership.findFirst({
    where: and(
      eq(legalMembership.id, legalMembershipId),
      eq(legalMembership.userId, subjectUserId),
    ),
    columns: { status: true },
    with: {
      user: {
        columns: {
          email: true,
          firstName: true,
          status: true,
          legalMembershipState: true,
          personalEmail: true,
          phone: true,
          birthDate: true,
          eventEmailPreference: true,
        },
      },
      membershipApplication: { columns: { status: true, subjectUserId: true } },
    },
  });
  if (
    tenure?.status === "processing" &&
    tenure.membershipApplication?.status === "submitted" &&
    tenure.membershipApplication.subjectUserId === subjectUserId
  )
    return "submitted";

  if (tenure?.status !== "application_pending") return "closed";
  if (!tenure.user.email || getProposalSubjectBlockReason(tenure.user))
    return "pending";

  const progress = getOnboardingProgress(tenure.user);
  const needsProfile = progress !== "completed";
  const path = needsProfile
    ? getOnboardingPath(progress)
    : "/membership/application/personal-information";

  const action = needsProfile
    ? "your Cockpit profile"
    : "your START Berlin membership application";
  await sendEmail({
    from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
    to: tenure.user.email,
    subject: isReminder ? `Reminder: complete ${action}` : `Complete ${action}`,
    react: MembershipApplicationReadyEmail({
      firstName: tenure.user.firstName,
      applicationUrl: `${env.NEXT_PUBLIC_COCKPIT_URL}${path}`,
      isReminder,
      needsProfile,
    }),
  });
  return "pending";
}

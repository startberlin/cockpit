import { Suspense } from "react";
import { PeopleStatusBadge } from "@/components/people-status-badge";
import { getReconfirmationDeliveryState } from "@/db/membership";
import { getNextPaymentDueDate } from "@/db/membership-payments";
import type { MembershipTransitionRequest } from "@/db/membership-transitions";
import type { User } from "@/db/schema/auth";
import type { LegalMembershipStatus } from "@/db/schema/legal-membership";
import { getStructuredMembershipState } from "@/lib/membership-status";
import { hasPersonalMembershipSession } from "@/lib/personal-membership-action";
import {
  formatParticipationDate,
  isActiveCockpitStatus,
} from "@/lib/user-status";
import { ContactDetailsCard } from "./contact-details-card";
import { MembershipDetailsCard } from "./membership-details-card";
import { MembershipDetailsSkeleton } from "./membership-details-skeleton";
import { MembershipHeroCard } from "./membership-hero-card";
import { MembershipNoticeBlock } from "./membership-notice-block";
import { deriveMembershipNotice } from "./membership-notice-state";
import { MembershipOptions } from "./membership-options";
import { RetryConfirmationButton } from "./retry-confirmation-button";

interface MembershipPageContentProps {
  user: User;
  activeLegalMembership: { id: string; status: LegalMembershipStatus } | null;
  pendingTransition: MembershipTransitionRequest | null;
  participationPausedAt: Date | null;
}

export async function MembershipPageContent({
  user,
  activeLegalMembership,
  pendingTransition,
  participationPausedAt,
}: MembershipPageContentProps) {
  const membershipState = getStructuredMembershipState(user);
  const legalMembershipStatus = activeLegalMembership?.status ?? null;
  const noticeType = deriveMembershipNotice(
    membershipState,
    legalMembershipStatus,
    user.status,
    pendingTransition,
  );

  const [nextPaymentDate, confirmationState] = await Promise.all([
    noticeType === "payment_not_started"
      ? getNextPaymentDueDate(user.id)
      : null,
    activeLegalMembership?.status === "processing" &&
    isActiveCockpitStatus(user.status)
      ? getReconfirmationDeliveryState(user.id, activeLegalMembership.id)
      : null,
  ]);
  const retryConfirmationId =
    confirmationState === "awaiting_dispatch" &&
    (await hasPersonalMembershipSession(user.id))
      ? activeLegalMembership?.id
      : undefined;

  const showMembershipDetails = user.status !== "onboarding";
  const showMembershipOptions =
    !pendingTransition &&
    (user.status === "member" || user.status === "supporting_alumni");

  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-4">
        <MembershipHeroCard
          confirmationRetry={
            retryConfirmationId ? (
              <RetryConfirmationButton
                legalMembershipId={retryConfirmationId}
              />
            ) : null
          }
          membershipState={membershipState}
          legalMembershipStatus={legalMembershipStatus}
          userStatus={user.status}
          firstName={user.firstName}
          noticeType={noticeType}
        />
        {participationPausedAt && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card p-4">
            <PeopleStatusBadge status="paused" />
            <p className="text-sm">
              Your participation has been paused since{" "}
              {formatParticipationDate(participationPausedAt)}. During your
              pause, you're excluded from Google Groups managed by Cockpit.
              Membership dues continue. You'll still receive direct Cockpit
              emails, including payment reminders.
            </p>
          </div>
        )}
        <MembershipNoticeBlock
          membershipState={membershipState}
          legalMembershipStatus={legalMembershipStatus}
          userStatus={user.status}
          pendingTransition={pendingTransition}
          nextPaymentDate={nextPaymentDate}
        />
      </div>
      {showMembershipDetails && (
        <Suspense fallback={<MembershipDetailsSkeleton />}>
          <MembershipDetailsCard user={user} />
        </Suspense>
      )}
      <ContactDetailsCard user={user} />
      {showMembershipOptions && (
        <MembershipOptions
          hasActiveLegalMembership={activeLegalMembership !== null}
          userStatus={user.status}
        />
      )}
    </div>
  );
}

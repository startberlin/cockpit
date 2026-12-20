import { PeopleStatusBadge } from "@/components/people-status-badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import db from "@/db";
import { getUserDetails } from "@/db/people";
import { getReinvitationEligibility } from "@/db/profile-reinvitation";
import type { LegalMembershipState } from "@/db/schema/auth";
import { DEPARTMENT_NAMES } from "@/lib/departments";
import { generateCompanyEmail } from "@/lib/google-workspace/email";
import { can } from "@/lib/permissions/server";
import { isFormerProfile } from "@/lib/profile-reinvitation";
import { getPeopleStatus } from "@/lib/user-status";
import { MemberHeaderMenu } from "./member-header-menu";

const ACTIVE_LEGAL_STATES: LegalMembershipState[] = ["active_member"];

interface MemberHeaderProps {
  userId: string;
  canImpersonate: boolean;
}

export async function MemberHeader({
  userId,
  canImpersonate,
}: MemberHeaderProps) {
  const user = await getUserDetails(userId);

  if (!user) {
    return null;
  }

  let reinvitation = null;
  const former = isFormerProfile(user);
  if (
    (former || user.status === "supporting_alumni") &&
    (await can("user.reinvite", { id: userId }))
  ) {
    const pending = await db.query.profileReinvitation.findFirst({
      where: (i, { eq }) => eq(i.userId, userId),
    });
    if (pending || former) {
      const departure = await getReinvitationEligibility(
        db,
        userId,
        user.email,
        pending && pending.stage !== "reserved" ? "deliver" : "prepare",
      );
      const sending =
        pending?.stage === "sending_signin" ||
        pending?.stage === "sending_access";
      reinvitation = {
        userId,
        name: `${user.firstName} ${user.lastName}`,
        departureId: departure.departureId,
        workspaceReviewId: departure.workspaceReviewId,
        companyEmail:
          pending?.companyEmail ??
          user.email ??
          generateCompanyEmail(user.firstName, user.lastName),
        personalEmail: pending?.personalEmail ?? user.personalEmail ?? "",
        pending: Boolean(pending),
        blocked: sending
          ? "A welcome message is in delivery. If this persists, check its delivery record before taking further action."
          : departure.blocked,
      };
    }
  }

  const initials =
    `${user.firstName[0] ?? ""}${user.lastName[0] ?? ""}`.toUpperCase();
  const peopleStatus = getPeopleStatus(user.status, user.participationPausedAt);
  const isLegalMember = ACTIVE_LEGAL_STATES.includes(user.legalMembershipState);

  return (
    <div className="relative flex flex-col items-center gap-3 sm:flex-row sm:items-start sm:gap-4">
      <Avatar className="h-16 w-16 text-xl sm:h-14 sm:w-14 sm:text-lg">
        <AvatarImage
          src={user.image ?? undefined}
          alt={`${user.firstName} ${user.lastName}`}
        />
        <AvatarFallback>{initials}</AvatarFallback>
      </Avatar>

      <div className="flex flex-col items-center gap-2 sm:items-start">
        <h1 className="text-2xl font-semibold tracking-tight">
          {user.firstName} {user.lastName}
        </h1>
        <p className="text-muted-foreground text-sm">{user.email}</p>

        <div className="flex flex-wrap justify-center gap-1.5 sm:justify-start">
          {user.batchNumber != null && (
            <Badge variant="outline" className="text-xs">
              Batch #{user.batchNumber}
            </Badge>
          )}
          {user.department && (
            <Badge variant="outline" className="text-xs">
              {DEPARTMENT_NAMES[user.department]}
            </Badge>
          )}
          <PeopleStatusBadge status={peopleStatus} className="text-xs" />
          {isLegalMember && (
            <Badge variant="outline" className="text-xs">
              Legal member
            </Badge>
          )}
        </div>
      </div>

      {(canImpersonate || reinvitation) && (
        <div className="absolute right-0 top-0">
          <MemberHeaderMenu
            userId={userId}
            memberName={`${user.firstName} ${user.lastName}`}
            userEmail={user.email}
            canImpersonate={canImpersonate}
            reinvitation={reinvitation}
          />
        </div>
      )}
    </div>
  );
}

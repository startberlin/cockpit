import "server-only";

import { eventType, Inngest, staticSchema } from "inngest";
import { endpointAdapter } from "inngest/next";
import type { Department, UserStatus } from "@/db/schema/auth";

export const events = {
  jobboardSubmissionReceived: eventType("jobboard/submission.received", {
    schema: staticSchema<{ submissionId: string }>(),
  }),
  jobboardSubmissionEmailsDue: eventType("jobboard/submission-emails.due"),
  profileReinvited: eventType("cockpit/profile.reinvited", {
    schema: staticSchema<{ userId: string; invitationId: string }>(),
  }),
  userCreated: eventType("user.created", {
    schema: staticSchema<{
      userId?: string;
      firstName: string;
      lastName: string;
      personalEmail: string;
      companyEmail: string;
      batchNumber?: number;
      department?: Department | null;
      status: UserStatus;
    }>(),
  }),
  cockpitUserUpdated: eventType("cockpit/user.updated", {
    schema: staticSchema<{ id: string }>(),
  }),
  participationChanged: eventType("cockpit/user.participation-changed", {
    schema: staticSchema<{ auditId: string; userId: string }>(),
  }),
  admissionWorkflowStarted: eventType("membership/admission-workflow.started", {
    schema: staticSchema<{
      legalMembershipId: string;
      subjectUserId: string;
    }>(),
  }),
  boardVoteCast: eventType("membership/board-vote.cast", {
    schema: staticSchema<{
      legalMembershipId: string;
      voterId: string;
      value: "yes" | "no";
      castAt: string;
    }>(),
  }),
  applicationSubmitted: eventType("membership/application.submitted", {
    schema: staticSchema<{ legalMembershipId: string }>(),
  }),
  reconfirmationSubmitted: eventType("membership/reconfirmation.submitted", {
    schema: staticSchema<{ legalMembershipId: string; userId: string }>(),
  }),
  groupMemberAdded: eventType("group/member.added", {
    schema: staticSchema<{ groupId: string; userId: string }>(),
  }),
  groupMemberRemoved: eventType("group/member.removed", {
    schema: staticSchema<{ groupId: string; userId: string }>(),
  }),
  batchCreated: eventType("cockpit/batch.created", {
    schema: staticSchema<{ batchNumber: number }>(),
  }),
  positionsSystemGroupsSync: eventType("cockpit/positions.system-groups-sync", {
    schema: staticSchema<{ userId: string; includeManual?: boolean }>(),
  }),
  userSystemGroupsSync: eventType("cockpit/user.system-groups-sync", {
    schema: staticSchema<{
      userId: string;
      before: {
        status: UserStatus | null;
        department: Department | null;
        batchNumber: number | null;
      };
      after: {
        status: UserStatus | null;
        department: Department | null;
        batchNumber: number | null;
      };
    }>(),
  }),
  existingMemberDocumentationRequested: eventType(
    "membership/existing-member-documentation.requested",
    {
      schema: staticSchema<{
        userId: string;
        legalMembershipId: string;
      }>(),
    },
  ),
  positionAssignmentCreated: eventType("settings/position-assignment.created", {
    schema: staticSchema<{
      email: string;
      firstName: string;
      positionLabel: string;
    }>(),
  }),
  positionAssignmentDeleted: eventType("settings/position-assignment.deleted", {
    schema: staticSchema<{
      email: string;
      firstName: string;
      positionLabel: string;
    }>(),
  }),
  cancellationRequested: eventType("membership/cancellation.requested", {
    schema: staticSchema<{
      userId: string;
      transitionRequestId: string;
      requiresAcknowledgement: boolean;
      reason: "resigned" | "removed_by_board";
    }>(),
  }),
  cancellationRetracted: eventType("membership/cancellation.retracted", {
    schema: staticSchema<{
      transitionRequestId: string;
    }>(),
  }),
  membershipTenureEnded: eventType("membership/tenure.ended", {
    schema: staticSchema<{ userId: string; legalMembershipId: string }>(),
  }),
  cancellationAcknowledged: eventType("membership/cancellation.acknowledged", {
    schema: staticSchema<{
      transitionRequestId: string;
      acknowledgedByUserId: string;
    }>(),
  }),
  transitionRequested: eventType("membership/transition.requested", {
    schema: staticSchema<{
      userId: string;
      transitionRequestId: string;
      type: "alumni_request" | "supporting_alumni_request";
      keepPersonalEmail: boolean;
    }>(),
  }),
  transitionRetracted: eventType("membership/transition.retracted", {
    schema: staticSchema<{
      transitionRequestId: string;
    }>(),
  }),
  transitionDecided: eventType("membership/transition.decided", {
    schema: staticSchema<{
      transitionRequestId: string;
      decision: "approved" | "rejected";
      decidedByUserId: string;
    }>(),
  }),
  transitionAcknowledged: eventType("membership/transition.acknowledged", {
    schema: staticSchema<{
      transitionRequestId: string;
      acknowledgedByUserId: string;
    }>(),
  }),
  mandateSetupNeeded: eventType("membership/mandate.setup-needed", {
    schema: staticSchema<{ userId: string }>(),
  }),
  mandateActivated: eventType("membership/mandate.activated", {
    schema: staticSchema<{ userId: string }>(),
  }),
  mandateInvalidated: eventType("membership/mandate.invalidated", {
    schema: staticSchema<{ userId: string }>(),
  }),
  reconfirmationPending: eventType("membership/reconfirmation.pending", {
    schema: staticSchema<{ userId: string; legalMembershipId: string }>(),
  }),
  profileOnboardingCompleted: eventType("onboarding/profile.completed", {
    schema: staticSchema<{ userId: string }>(),
  }),
  applicationDraftStarted: eventType("membership/application-draft.started", {
    schema: staticSchema<{ userId: string; legalMembershipId: string }>(),
  }),
  membershipAnniversaryDue: eventType("membership/anniversary.due", {
    schema: staticSchema<{
      userId: string;
      milestoneMonths: number;
      anniversaryDate: string;
    }>(),
  }),
};

export const inngest = new Inngest({
  id: "start-cockpit",
  endpointAdapter,
  checkpointing: {
    maxRuntime: 240, // 4 minutes
  },
});

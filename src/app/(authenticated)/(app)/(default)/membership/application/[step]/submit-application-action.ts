"use server";

import { and, eq } from "drizzle-orm";
import { after } from "next/server";
import { returnValidationErrors } from "next-safe-action";
import db from "@/db";
import { lockMembershipUser } from "@/db/membership";
import { user as userTable } from "@/db/schema/auth";
import { legalMembership } from "@/db/schema/legal-membership";
import {
  isFullDeclarations,
  membershipApplication,
} from "@/db/schema/membership-application";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { sha256Hex } from "@/lib/legal-documents/document-hash";
import {
  readFinanzordnungBuffer,
  readSatzungBuffer,
} from "@/lib/legal-documents/static-documents";
import { publishMembershipSubmission } from "@/lib/membership-submission";
import { hasPersonalMembershipSession } from "@/lib/personal-membership-action";
import { track } from "@/lib/posthog-server";
import { isActiveCockpitStatus } from "@/lib/user-status";
import { submitApplicationSchema } from "./application-validation";

export const submitApplicationAction = actionClient
  .inputSchema(submitApplicationSchema)
  .action(async ({ ctx, parsedInput }) => {
    const { user } = ctx;
    if (!(await hasPersonalMembershipSession(user.id))) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: {
          _errors: [
            "The applicant must submit this application from their own account.",
          ],
        },
      });
    }

    const draft = await db.query.membershipApplication.findFirst({
      where: eq(
        membershipApplication.legalMembershipId,
        parsedInput.legalMembershipId,
      ),
    });

    if (!draft || draft.subjectUserId !== user.id) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: { _errors: ["Application not found."] },
      });
    }

    const lm = await db.query.legalMembership.findFirst({
      where: eq(legalMembership.id, parsedInput.legalMembershipId),
      columns: {
        status: true,
        userId: true,
        boardResolutionHash: true,
        inngestRunId: true,
      },
    });

    if (!lm || lm.userId !== user.id) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: {
          _errors: ["Membership not found or does not belong to you."],
        },
      });
    }

    async function notifyWorkflow(isReconfirmation: boolean) {
      try {
        await publishMembershipSubmission(
          parsedInput.legalMembershipId,
          user.id,
          isReconfirmation,
        );
      } catch {
        const current = await db.query.legalMembership.findFirst({
          where: eq(legalMembership.id, parsedInput.legalMembershipId),
          columns: { status: true },
        });
        if (current?.status !== "processing") return;
        return returnValidationErrors(submitApplicationSchema, {
          legalMembershipId: {
            _errors: [
              "Your signed application is saved. Please retry to notify Cockpit.",
            ],
          },
        });
      }
    }

    if (draft.status === "submitted") {
      if (
        lm.status === "processing" &&
        (lm.boardResolutionHash || !lm.inngestRunId)
      )
        await notifyWorkflow(!lm.boardResolutionHash);
      return { success: true };
    }

    const preSubmissionStatus = lm.status;
    if (
      preSubmissionStatus !== "application_pending" &&
      preSubmissionStatus !== "membership_reconfirmation_pending"
    ) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: {
          _errors: ["Application is not in the expected state."],
        },
      });
    }

    if (
      !draft.street ||
      !draft.city ||
      !draft.zip ||
      !draft.country ||
      !draft.birthDate
    ) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: {
          _errors: ["Personal information is incomplete."],
        },
      });
    }

    if (!isFullDeclarations(draft.declarations)) {
      return returnValidationErrors(submitApplicationSchema, {
        legalMembershipId: { _errors: ["Declarations are incomplete."] },
      });
    }

    let satzungHash: string;
    let finanzordnungHash: string;
    try {
      [satzungHash, finanzordnungHash] = await Promise.all([
        readSatzungBuffer().then(sha256Hex),
        readFinanzordnungBuffer().then(sha256Hex),
      ]);
    } catch (cause) {
      throw new Error(
        `Failed to read legal documents for application ${parsedInput.legalMembershipId} (user ${user.id})`,
        { cause },
      );
    }

    const isReconfirmation =
      preSubmissionStatus === "membership_reconfirmation_pending";

    const submitted = await db.transaction(async (tx) => {
      const person = await lockMembershipUser(tx, user.id);
      if (!person || !isActiveCockpitStatus(person.status)) {
        return returnValidationErrors(submitApplicationSchema, {
          legalMembershipId: {
            _errors: ["This membership application is closed."],
          },
        });
      }
      const updated = await tx
        .update(membershipApplication)
        .set({
          status: "submitted",
          feeTextVersion: finanzordnungHash,
          applicationVersion: satzungHash,
          submittedAt: new Date(),
        })
        .where(
          and(
            eq(membershipApplication.id, draft.id),
            eq(membershipApplication.status, "draft"),
          ),
        )
        .returning({ id: membershipApplication.id });

      if (updated.length === 0) {
        return false;
      }

      const [pending] = await tx
        .update(legalMembership)
        .set({ status: "processing" })
        .where(
          and(
            eq(legalMembership.id, parsedInput.legalMembershipId),
            eq(legalMembership.status, preSubmissionStatus),
          ),
        )
        .returning({ id: legalMembership.id });
      if (!pending) {
        return returnValidationErrors(submitApplicationSchema, {
          legalMembershipId: {
            _errors: ["This membership is no longer awaiting an application."],
          },
        });
      }

      // Reconfirmation doesn't need board approval, so activate the user's
      // legal state in the same transaction. Otherwise paymentSetupAllowed
      // (gated on legalMembershipState === "active_member") stays false while
      // the membership page already surfaces the "Set up payment" button
      // (triggered by lm.status === "processing"), and clicking before the
      // Inngest workflow catches up throws "An admin needs to complete your
      // onboarding…". The workflow's activate-legal-membership step re-sets
      // this and is idempotent.
      await tx
        .update(userTable)
        .set({
          street: draft.street,
          city: draft.city,
          state: draft.state ?? "",
          zip: draft.zip,
          country: draft.country,
          birthDate: draft.birthDate,
          ...(isReconfirmation
            ? { legalMembershipState: "active_member" as const }
            : {}),
        })
        .where(eq(userTable.id, user.id));

      await writeAuditLog(
        {
          category: "membership",
          eventType: isReconfirmation
            ? "membership.reconfirmation_submitted"
            : "membership.application_submitted",
          actor: { id: user.id, name: user.name },
          subject: { id: user.id, name: user.name },
          metadata: { legalMembershipId: parsedInput.legalMembershipId },
        },
        tx,
      );
      return true;
    });

    if (!submitted) {
      return { success: true };
    }

    await notifyWorkflow(isReconfirmation);

    after(() =>
      track({
        distinctId: ctx.user.id,
        event: "membership_application_submitted",
      }),
    );

    return { success: true };
  });

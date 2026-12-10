"use server";

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { after } from "next/server";
import { returnValidationErrors } from "next-safe-action";
import { z } from "zod";
import db from "@/db";
import { getAllUserAuthorities, getUserAuthority } from "@/db/authority";
import { findLiveLegalMembership } from "@/db/membership";
import { user } from "@/db/schema/auth";
import { legalMembership } from "@/db/schema/legal-membership";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { getBoardRosterSetup } from "@/lib/authority/board-roster";
import { newId } from "@/lib/id";
import { events, inngest } from "@/lib/inngest";
import { getMembershipProposalBlockReason } from "@/lib/membership-proposal";
import { evaluateAuth } from "@/lib/permissions/evaluate";
import { buildSubjectMetadata, track } from "@/lib/posthog-server";

const proposeMembershipSchema = z.object({ userId: z.string().min(1) });

export const proposeMembershipAction = actionClient
  .inputSchema(proposeMembershipSchema)
  .action(async ({ parsedInput, ctx }) => {
    const authority = await getUserAuthority(ctx.user.id);
    const proposal = await db.transaction(async (tx) => {
      // Serialize proposals for this person and authorize against their current department.
      const [person] = await tx
        .select()
        .from(user)
        .where(eq(user.id, parsedInput.userId))
        .for("no key update");

      if (
        !person ||
        !authority ||
        !evaluateAuth(authority, "user.membership.propose", {
          targetDepartment: person.department,
        })
      ) {
        throw new Error(
          "You do not have permission to propose membership for this person.",
        );
      }

      const existing = await findLiveLegalMembership(person.id, tx);
      const reason = getMembershipProposalBlockReason(person, existing);
      if (reason) {
        return returnValidationErrors(proposeMembershipSchema, {
          userId: { _errors: [reason] },
        });
      }
      if (existing) {
        // The transaction may have committed before the previous event was delivered.
        return { id: existing.id, analytics: null };
      }

      const boardRoster = getBoardRosterSetup(await getAllUserAuthorities(tx));
      if (!boardRoster.ok) {
        throw new Error(
          `Board roster is not properly configured: ${boardRoster.reason}`,
        );
      }

      const { presidentId, vicePresidentId, headOfFinanceId } =
        boardRoster.officers;
      const name = `${person.firstName} ${person.lastName}`.trim();
      const resolutionText = `Der Vorstand beschließt die Aufnahme von ${name} als ordentliches Mitglied des Vereins START Berlin e.V., sofern die betreffende Person einen entsprechenden Aufnahmeantrag stellt.`;
      const id = newId("legalMembership");

      await tx.insert(legalMembership).values({
        id,
        userId: person.id,
        status: "admission_pending",
        boardResolutionText: resolutionText,
        boardResolutionHash: createHash("sha256")
          .update(resolutionText)
          .digest("hex"),
        boardParticipants: [
          { userId: presidentId, officerFunction: "president" },
          { userId: vicePresidentId, officerFunction: "vice_president" },
          { userId: headOfFinanceId, officerFunction: "head_of_finance" },
        ],
        boardVotes: [],
      });
      await writeAuditLog(
        {
          category: "membership",
          eventType: "membership.proposed",
          actor: { id: ctx.user.id, name: ctx.user.name },
          subject: { id: person.id, name },
          metadata: { legalMembershipId: id },
        },
        tx,
      );
      return { id, analytics: buildSubjectMetadata(person) };
    });

    const subjectMetadata = proposal.analytics;
    if (subjectMetadata) {
      after(() =>
        track({
          distinctId: parsedInput.userId,
          event: "admin_membership_proposed",
          properties: { actor_id: ctx.user.id, ...subjectMetadata },
        }),
      );
    }

    await inngest.send({
      id: `membership-admission-${proposal.id}`,
      name: events.admissionWorkflowStarted.name,
      data: {
        legalMembershipId: proposal.id,
        subjectUserId: parsedInput.userId,
      },
    });

    return { legalMembershipId: proposal.id };
  });

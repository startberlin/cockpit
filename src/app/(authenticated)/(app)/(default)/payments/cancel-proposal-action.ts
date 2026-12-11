"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import db from "@/db";
import { cancelFormerPaymentProposal } from "@/db/membership-payments";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { can } from "@/lib/permissions/server";

export const cancelProposalAction = actionClient
  .inputSchema(
    z.object({
      id: z.string().min(1),
      reason: z.string().trim().min(1, "Enter a reason for cancelling."),
    }),
  )
  .action(async ({ parsedInput: { id, reason }, ctx }) => {
    if (!(await can("payments.manage"))) throw new Error("Not authorized.");

    const userId = await db.transaction(async (tx) => {
      const proposal = await cancelFormerPaymentProposal(tx, id);
      if (!proposal) {
        throw new Error(
          "This proposal is no longer available to cancel. Refresh Payments to see its current status.",
        );
      }
      await writeAuditLog(
        {
          category: "payment",
          eventType: "payment.proposal_cancelled",
          actor: { id: ctx.user.id, name: ctx.user.name },
          subject: { id: proposal.userId, name: proposal.userName },
          description: reason,
          metadata: {
            paymentId: id,
            activationDate: proposal.activationDate,
            amount: proposal.amount,
          },
        },
        tx,
      );
      return proposal.userId;
    });

    revalidatePath("/admin/payments");
    revalidatePath("/payments");
    revalidatePath(`/admin/people/${userId}`);
  });

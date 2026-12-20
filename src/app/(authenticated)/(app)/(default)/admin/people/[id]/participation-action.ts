"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import db from "@/db";
import { changeParticipationPause } from "@/db/participation";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { removePausedMemberFromGroups } from "@/lib/google-workspace/pause";
import { events, inngest } from "@/lib/inngest";
import { can } from "@/lib/permissions/server";

export const changeParticipationAction = actionClient
  .inputSchema(
    z.object({
      userId: z.string().min(1),
      expectedPausedAt: z.iso.datetime({ precision: 3 }).nullable(),
    }),
  )
  .action(async ({ parsedInput, ctx }) => {
    const member = await db.query.user.findFirst({
      where: (user, { eq }) => eq(user.id, parsedInput.userId),
      columns: { department: true },
    });
    if (!member || !(await can("user.participation.manage", member))) {
      throw new Error("You are not authorized to manage participation.");
    }

    const result = await changeParticipationPause({
      ...parsedInput,
      expectedDepartment: member.department,
      actor: { id: ctx.user.id, name: ctx.user.name },
    });

    revalidatePath(`/admin/people/${parsedInput.userId}`);
    if (!result) return { outcome: "conflict" } as const;

    revalidatePath("/admin/people");
    revalidatePath("/people");
    revalidatePath("/org-chart");
    revalidatePath("/membership");
    revalidatePath("/admin/groups");
    revalidatePath("/groups");
    revalidatePath("/admin/groups/[id]", "page");
    revalidatePath("/groups/[id]", "page");

    let groupSyncPending = false;
    if (result.paused) {
      try {
        await removePausedMemberFromGroups(result.member.id, result.changedAt);
      } catch (error) {
        groupSyncPending = true;
        console.error(
          "Immediate Google group removal failed",
          result.auditId,
          error,
        );
      }
    }

    let notificationQueued = false;
    try {
      await inngest.send({
        id: result.auditId,
        name: events.participationChanged.name,
        data: { auditId: result.auditId, userId: result.member.id },
      });
      notificationQueued = true;
    } catch (error) {
      console.error(
        "Could not queue participation group sync and notifications",
        result.auditId,
        error,
      );
      try {
        await writeAuditLog({
          category: "email",
          eventType: "email.participation_queue_failed",
          subject: result.member,
          metadata: { changeId: result.auditId },
          description:
            "Could not queue participation group sync and notifications",
        });
      } catch (auditError) {
        console.error("Could not log participation queue failure", auditError);
      }
    }

    return {
      outcome: "saved",
      paused: result.paused,
      groupSyncPending,
      notificationQueued,
    } as const;
  });

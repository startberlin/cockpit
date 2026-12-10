"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import db from "@/db";
import {
  prepareReinvitation,
  ReinvitationConflict,
  reserveReinvitation,
} from "@/db/profile-reinvitation";
import { recheckWorkspaceDeparture } from "@/db/workspace-offboarding";
import { env } from "@/env";
import { actionClient } from "@/lib/action-client";
import { getWorkspaceUser } from "@/lib/google-workspace/directory";
import { provisionInvitationAccount } from "@/lib/google-workspace/welcome";
import { events, inngest } from "@/lib/inngest";
import { can } from "@/lib/permissions/server";
import { reinviteProfileSchema } from "@/lib/profile-reinvitation";

export const recheckWorkspaceReviewAction = actionClient
  .inputSchema(
    z.object({ userId: z.string().min(1), requestId: z.string().min(1) }),
  )
  .action(async ({ parsedInput, ctx }) => {
    if (!(await can("user.reinvite", { id: parsedInput.userId })))
      throw new Error("Not authorized.");
    if (env.DISABLE_GOOGLE_WORKSPACE)
      return {
        error: "A live Directory check is required to resolve this review.",
      };
    const result = await recheckWorkspaceDeparture(
      db,
      parsedInput.userId,
      parsedInput.requestId,
      ctx.user,
      getWorkspaceUser,
    );
    revalidatePath(`/admin/people/${parsedInput.userId}`);
    return result;
  });

export const reinviteProfileAction = actionClient
  .inputSchema(reinviteProfileSchema)
  .action(async ({ parsedInput, ctx }) => {
    if (!(await can("user.reinvite", { id: parsedInput.userId })))
      throw new Error("Not authorized.");
    const path = `/admin/people/${parsedInput.userId}`;
    try {
      const invitationId = await reserveReinvitation(db, parsedInput, ctx.user);
      const prepared = await prepareReinvitation(
        db,
        parsedInput,
        invitationId,
        ctx.user,
        {
          exists: async (key) => (await getWorkspaceUser(key)) !== null,
          provision: provisionInvitationAccount,
        },
      );
      if (prepared.error) return { error: prepared.error };
      // A dispatch failure leaves the same invitation resumable from the profile.
      await inngest.send({
        name: events.profileReinvited.name,
        data: { invitationId, userId: parsedInput.userId },
      });
      return { error: null };
    } catch (error) {
      if (error instanceof ReinvitationConflict)
        return { error: error.message };
      throw error;
    } finally {
      revalidatePath(path);
    }
  });

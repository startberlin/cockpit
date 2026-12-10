"use server";

import { z } from "zod";
import { updateProfileContact } from "@/db/profile-contact";
import { actionClient } from "@/lib/action-client";

const schema = z.object({
  personalEmail: z
    .union([z.email("Please enter a valid email address."), z.literal("")])
    .optional(),
});

export const saveAlumniCommunityAction = actionClient
  .inputSchema(schema)
  .action(async ({ ctx, parsedInput }) => {
    if (parsedInput.personalEmail) {
      await updateProfileContact(ctx.user.id, {
        personalEmail: parsedInput.personalEmail,
      });
    }
    return { success: true };
  });

"use server";

import { after } from "next/server";
import { z } from "zod";
import { createTransitionRequest } from "@/db/membership-transitions";
import { updateProfileContact } from "@/db/profile-contact";
import { actionClient } from "@/lib/action-client";
import { events, inngest } from "@/lib/inngest";
import { track } from "@/lib/posthog-server";

const schema = z.object({
  type: z.enum(["alumni_request", "supporting_alumni_request"]),
  keepPersonalEmail: z.boolean(),
  personalEmail: z.string().email().optional(),
});

export const requestTransitionAction = actionClient
  .inputSchema(schema)
  .action(async ({ ctx, parsedInput }) => {
    const { user: currentUser } = ctx;

    const isEligible =
      currentUser.status === "member" ||
      currentUser.status === "supporting_alumni";

    if (!isEligible) {
      throw new Error(
        "You are not authorized to request a membership transition.",
      );
    }

    if (parsedInput.personalEmail) {
      await updateProfileContact(currentUser.id, {
        personalEmail: parsedInput.personalEmail,
      });
    }

    const personalEmailForNotification =
      parsedInput.personalEmail ?? currentUser.personalEmail ?? undefined;

    const request = await createTransitionRequest({
      userId: currentUser.id,
      type: parsedInput.type,
      keepPersonalEmail: parsedInput.keepPersonalEmail,
      personalEmailForNotification,
    });

    await inngest.send({
      name: events.transitionRequested.name,
      data: {
        userId: currentUser.id,
        transitionRequestId: request.id,
        type: parsedInput.type,
        keepPersonalEmail: parsedInput.keepPersonalEmail,
      },
    });

    after(() =>
      track({
        distinctId: currentUser.id,
        event: "membership_transition_requested",
        properties: {
          transition_type: parsedInput.type,
          had_reason: false,
        },
      }),
    );

    return { requestId: request.id };
  });

"use server";

import { redirect } from "next/navigation";
import { after } from "next/server";
import { updateProfileContact } from "@/db/profile-contact";
import { actionClient } from "@/lib/action-client";
import { track } from "@/lib/posthog-server";
import {
  getOnboardingPath,
  getOnboardingProgress,
} from "@/schema/onboarding-progress";
import { stepMasterDataSchema } from "../onboarding-validation";

export const completeOnboardingMasterDataStep = actionClient
  .inputSchema(stepMasterDataSchema)
  .action(async ({ ctx, parsedInput }) => {
    const { user } = ctx;

    if (!user) {
      redirect("/auth");
    }

    await updateProfileContact(user.id, {
      personalEmail: parsedInput.personalEmail,
      phone: parsedInput.phone,
      birthDate: parsedInput.birthDate,
      dataLastConfirmedAt: new Date(),
    });

    after(() =>
      track({
        distinctId: ctx.user.id,
        event: "onboarding_master_data_submitted",
        properties: {
          had_personal_email: Boolean(parsedInput.personalEmail),
          had_phone: Boolean(parsedInput.phone),
          had_birth_date: Boolean(parsedInput.birthDate),
        },
      }),
    );

    return {
      success: true,
      nextPath: getOnboardingPath(
        getOnboardingProgress({ ...user, ...parsedInput }),
      ),
    };
  });

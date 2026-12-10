"use server";

import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { after } from "next/server";
import db from "@/db";
import { user as userTable } from "@/db/schema/auth";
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

    await db
      .update(userTable)
      .set({
        personalEmail: parsedInput.personalEmail,
        phone: parsedInput.phone,
        birthDate: parsedInput.birthDate,
        dataLastConfirmedAt: new Date(),
      })
      .where(eq(userTable.id, user.id));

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

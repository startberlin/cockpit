"use server";

import { and, eq } from "drizzle-orm";
import { after } from "next/server";
import { returnValidationErrors } from "next-safe-action";
import db from "@/db";
import { lockMembershipUser } from "@/db/membership";
import {
  lockInvitationAddresses,
  updateProfileContact,
} from "@/db/profile-contact";
import { membershipApplication } from "@/db/schema/membership-application";
import { actionClient } from "@/lib/action-client";
import { newId } from "@/lib/id";
import { events, inngest } from "@/lib/inngest";
import { track } from "@/lib/posthog-server";
import { isActiveCockpitStatus } from "@/lib/user-status";
import { applicationPersonalInfoSchema } from "../application-validation";

export const saveApplicationPersonalInfoAction = actionClient
  .inputSchema(applicationPersonalInfoSchema)
  .action(async ({ ctx, parsedInput }) => {
    const { user } = ctx;

    const membershipStatus = await db.transaction(async (tx) => {
      await lockInvitationAddresses(tx, [parsedInput.personalEmail]);
      const person = await lockMembershipUser(tx, user.id);
      if (!person || !isActiveCockpitStatus(person.status)) {
        return returnValidationErrors(applicationPersonalInfoSchema, {
          legalMembershipId: {
            _errors: ["This membership application is closed."],
          },
        });
      }
      const ownedMembership = await tx.query.legalMembership.findFirst({
        where: (lm, { and, eq: eqFn, inArray }) =>
          and(
            eqFn(lm.id, parsedInput.legalMembershipId),
            eqFn(lm.userId, user.id),
            inArray(lm.status, [
              "application_pending",
              "membership_reconfirmation_pending",
            ]),
          ),
        columns: { status: true },
      });

      if (!ownedMembership) {
        return returnValidationErrors(applicationPersonalInfoSchema, {
          legalMembershipId: {
            _errors: ["Membership not found or does not belong to you."],
          },
        });
      }

      const [saved] = await tx
        .insert(membershipApplication)
        .values({
          id: newId("membershipApplication"),
          legalMembershipId: parsedInput.legalMembershipId,
          subjectUserId: user.id,
          status: "draft",
          personalEmail: parsedInput.personalEmail,
          phone: parsedInput.phone,
          street: parsedInput.street,
          city: parsedInput.city,
          state: parsedInput.state,
          zip: parsedInput.zip,
          country: parsedInput.country,
          birthDate: parsedInput.birthDate,
        })
        .onConflictDoUpdate({
          target: membershipApplication.legalMembershipId,
          setWhere: and(
            eq(membershipApplication.subjectUserId, user.id),
            eq(membershipApplication.status, "draft"),
          ),
          set: {
            personalEmail: parsedInput.personalEmail,
            phone: parsedInput.phone,
            street: parsedInput.street,
            city: parsedInput.city,
            state: parsedInput.state,
            zip: parsedInput.zip,
            country: parsedInput.country,
            birthDate: parsedInput.birthDate,
          },
        })
        .returning({ id: membershipApplication.id });
      if (!saved) {
        return returnValidationErrors(applicationPersonalInfoSchema, {
          legalMembershipId: {
            _errors: ["This application is no longer editable."],
          },
        });
      }
      await updateProfileContact(
        user.id,
        {
          personalEmail: parsedInput.personalEmail,
          phone: parsedInput.phone,
          street: parsedInput.street,
          city: parsedInput.city,
          state: parsedInput.state,
          zip: parsedInput.zip,
          country: parsedInput.country,
          birthDate: parsedInput.birthDate,
          dataLastConfirmedAt: new Date(),
        },
        tx,
      );

      return ownedMembership.status;
    });

    if (membershipStatus === "membership_reconfirmation_pending") {
      try {
        await inngest.send({
          name: events.applicationDraftStarted.name,
          data: {
            userId: user.id,
            legalMembershipId: parsedInput.legalMembershipId,
          },
        });
      } catch (err) {
        console.error(
          `[step-address] Failed to send applicationDraftStarted event for legalMembership ${parsedInput.legalMembershipId} (user ${user.id})`,
          err,
        );
      }
    }

    after(() =>
      track({
        distinctId: ctx.user.id,
        event: "membership_application_step_completed",
        properties: { step: "personal-information" },
      }),
    );

    return { success: true };
  });

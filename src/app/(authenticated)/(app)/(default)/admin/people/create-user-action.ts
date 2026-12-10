"use server";

import { sql } from "drizzle-orm";
import { after } from "next/server";
import db from "@/db";
import {
  findReservedAddress,
  lockInvitationAddresses,
} from "@/db/profile-reinvitation";
import { user as userTable } from "@/db/schema/auth";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { findWorkspaceUserByEmail } from "@/lib/google-workspace/directory";
import { newId } from "@/lib/id";
import { events, inngest } from "@/lib/inngest";
import { can } from "@/lib/permissions/server";
import { track } from "@/lib/posthog-server";
import { createUserSchema } from "./create-user-schema";

export const createUserAction = actionClient
  .inputSchema(createUserSchema)
  .action(async ({ parsedInput, ctx }) => {
    if (!(await can("users.create"))) {
      throw new Error("You are not authorized to create users.");
    }

    const {
      firstName,
      lastName,
      personalEmail,
      companyEmail,
      batchNumber,
      department,
      status,
    } = parsedInput;

    const existingWorkspaceUser = await findWorkspaceUserByEmail(companyEmail);

    if (existingWorkspaceUser) {
      throw new Error(
        `${companyEmail} already exists in Google Workspace. Import that Workspace user instead.`,
      );
    }

    const { subjectId, existingDbUser } = await db.transaction(async (tx) => {
      const addresses = [companyEmail, personalEmail].map((email) =>
        email.trim().toLowerCase(),
      );
      await lockInvitationAddresses(tx, addresses);
      if (await findReservedAddress(tx, addresses))
        throw new Error("An address is reserved for a profile reinvitation.");
      const [existingDbUser] = await tx
        .select({
          id: userTable.id,
          status: userTable.status,
          email: userTable.email,
          personalEmail: userTable.personalEmail,
          firstName: userTable.firstName,
          lastName: userTable.lastName,
          legalMembershipState: userTable.legalMembershipState,
        })
        .from(userTable)
        .where(sql`lower(${userTable.email}) = ${companyEmail.toLowerCase()}`)
        .limit(1);

      if (existingDbUser && existingDbUser.email !== companyEmail)
        throw new Error("A Cockpit profile already uses this START address.");
      if (
        (existingDbUser?.status === "alumni" ||
          existingDbUser?.status === "cancelled") &&
        (existingDbUser.status !== status ||
          existingDbUser.legalMembershipState === "former_member" ||
          existingDbUser.personalEmail !== personalEmail ||
          existingDbUser.firstName !== firstName ||
          existingDbUser.lastName !== lastName)
      )
        throw new Error("Reinvite this person from their existing profile.");

      const provisionalSubjectId = existingDbUser?.id ?? newId("user");

      const [upsertedUser] = await tx
        .insert(userTable)
        .values({
          id: provisionalSubjectId,
          email: companyEmail,
          firstName,
          lastName,
          personalEmail,
          name: `${firstName} ${lastName}`,
          ...(batchNumber != null ? { batchNumber } : {}),
          department: department ?? null,
          status: status ?? "onboarding",
        })
        .onConflictDoUpdate({
          target: userTable.email,
          set: {
            firstName,
            lastName,
            personalEmail,
            ...(batchNumber != null ? { batchNumber } : {}),
            department: department ?? null,
            status: status ?? "onboarding",
          },
        })
        .returning({ id: userTable.id });

      return { subjectId: upsertedUser.id, existingDbUser };
    });

    await inngest.send({
      name: events.userCreated.name,
      data: { ...parsedInput, userId: subjectId },
    });

    await writeAuditLog({
      category: "user",
      eventType: existingDbUser ? "user.updated" : "user.created",
      actor: { id: ctx.user.id, name: ctx.user.name },
      metadata: {
        firstName,
        lastName,
        companyEmail,
        department: department ?? null,
      },
      description: companyEmail,
    });

    after(() =>
      track({
        distinctId: subjectId,
        event: existingDbUser ? "admin_user_updated" : "admin_user_created",
        properties: {
          actor_id: ctx.user.id,
          company_email: companyEmail,
          status: status ?? "onboarding",
          department: department ?? null,
          batch_number: batchNumber ?? null,
        },
      }),
    );
  });

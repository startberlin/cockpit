"use server";

import { after } from "next/server";
import db from "@/db";
import {
  findReservedAddress,
  findWorkspaceReviewAtAddress,
  lockInvitationAddresses,
} from "@/db/profile-contact";
import { user as userTable } from "@/db/schema/auth";
import { legalMembership } from "@/db/schema/legal-membership";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { sendEmail } from "@/lib/email";
import {
  fetchWorkspaceUsersPage,
  getWorkspaceUser,
} from "@/lib/google-workspace/directory";
import { googleIdentityMatches } from "@/lib/google-workspace/identity";
import { newId } from "@/lib/id";
import { events, inngest } from "@/lib/inngest";
import { can } from "@/lib/permissions/server";
import { buildSubjectMetadata, track } from "@/lib/posthog-server";
import { buildImportedUserNotificationEmail } from "./import-google-user-email";
import {
  fetchWorkspaceUsersPageSchema,
  importGoogleWorkspaceUserSchema,
  normalizeImportedDepartment,
} from "./import-google-user-schema";

export const fetchWorkspaceUsersPageAction = actionClient
  .inputSchema(fetchWorkspaceUsersPageSchema)
  .action(async ({ parsedInput }) => {
    if (!(await can("users.import"))) {
      throw new Error("You are not authorized to import Workspace users.");
    }

    const page = await fetchWorkspaceUsersPage({
      pageToken: parsedInput.pageToken,
      query: parsedInput.query,
    });

    const localUsers = await db.query.user.findMany({
      where: (users, { inArray }) =>
        inArray(
          users.email,
          page.users.map((u) => u.primaryEmail),
        ),
      columns: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
      },
    });

    return {
      users: page.users.map((workspaceUser) => {
        const linkedUser = localUsers.find(
          (u) => u.email === workspaceUser.primaryEmail,
        );
        return {
          ...workspaceUser,
          linkedUser: linkedUser
            ? {
                id: linkedUser.id,
                name: `${linkedUser.firstName} ${linkedUser.lastName}`,
                email: linkedUser.email,
              }
            : null,
        };
      }),
      nextPageToken: page.nextPageToken,
    };
  });

export const importGoogleWorkspaceUserAction = actionClient
  .inputSchema(importGoogleWorkspaceUserSchema)
  .action(async ({ parsedInput, ctx }) => {
    if (!(await can("users.import"))) {
      throw new Error("You are not authorized to import Workspace users.");
    }

    const workspaceUser = await getWorkspaceUser(
      parsedInput.googleWorkspaceUserId,
    );

    if (!workspaceUser) {
      throw new Error("The selected Google Workspace user no longer exists.");
    }

    if (
      await findWorkspaceReviewAtAddress(db, [
        workspaceUser.primaryEmail.toLowerCase(),
      ])
    )
      throw new Error("This Workspace address is held for offboarding review.");
    if (workspaceUser.suspended) {
      throw new Error("Suspended Google Workspace users cannot be imported.");
    }

    const existingUser = await db.query.user.findFirst({
      where: (users, { eq }) => eq(users.email, workspaceUser.primaryEmail),
      columns: { id: true },
    });

    if (existingUser) {
      if (
        !(await googleIdentityMatches(
          existingUser.id,
          workspaceUser.id,
          workspaceUser.primaryEmail,
        ))
      )
        throw new Error(
          "This Workspace account belongs to a different identity.",
        );
      if (
        await db.query.profileReinvitation.findFirst({
          columns: { id: true },
          where: (i, { eq }) => eq(i.userId, existingUser.id),
        })
      ) {
        throw new Error(
          "This profile is being reinvited through its invitation.",
        );
      }
      // Idempotent recovery: user already imported (e.g. previous inngest.send
      // failed after the transaction committed). Resend events and return success.
      await inngest.send({
        name: events.cockpitUserUpdated.name,
        data: { id: existingUser.id },
      });
      await inngest.send({
        name: events.userSystemGroupsSync.name,
        data: {
          userId: existingUser.id,
          before: { status: null, department: null, batchNumber: null },
          after: {
            status: parsedInput.status,
            department: normalizeImportedDepartment(
              parsedInput.status,
              parsedInput.department,
            ),
            batchNumber: parsedInput.batchNumber ?? null,
          },
        },
      });
      const existingLm = await db.query.legalMembership.findFirst({
        where: (lm, { and, eq, inArray }) =>
          and(
            eq(lm.userId, existingUser.id),
            inArray(lm.status, ["membership_reconfirmation_pending"]),
          ),
        columns: { id: true },
      });

      if (existingLm) {
        await inngest.send({
          name: events.reconfirmationPending.name,
          data: {
            userId: existingUser.id,
            legalMembershipId: existingLm.id,
          },
        });
      } else {
        // No pending legal membership → reconfirmation workflow won't fire, so
        // send the "Cockpit access is ready" email directly. When a pending LM
        // exists, the workflow's first run delivers this same email for
        // not-yet-onboarded users; already-onboarded users instead receive
        // "Complete your START Berlin membership application".
        try {
          await sendEmail(
            buildImportedUserNotificationEmail({
              email: workspaceUser.primaryEmail,
              firstName: parsedInput.firstName,
              status: parsedInput.status,
            }),
          );
        } catch (emailError) {
          const message =
            emailError instanceof Error
              ? emailError.message
              : String(emailError);
          console.error(
            `Failed to send import notification email (userId=${existingUser.id}): ${message}`,
          );
        }
      }

      await writeAuditLog({
        category: "user",
        eventType: "user.imported",
        actor: { id: ctx.user.id, name: ctx.user.name },
        subject: {
          id: existingUser.id,
          name: `${parsedInput.firstName} ${parsedInput.lastName}`.trim(),
        },
        metadata: {
          email: workspaceUser.primaryEmail,
          status: parsedInput.status,
        },
        description: `${parsedInput.status} · ${workspaceUser.primaryEmail}`,
      });

      after(async () => {
        const importedUserRecord = await db.query.user.findFirst({
          where: (users, { eq: eqFn }) => eqFn(users.id, existingUser.id),
          columns: {
            id: true,
            status: true,
            department: true,
            batchNumber: true,
            legalMembershipState: true,
            memberSinceDate: true,
          },
        });
        if (importedUserRecord) {
          track({
            distinctId: existingUser.id,
            event: "admin_user_imported",
            properties: {
              actor_id: ctx.user.id,
              ...buildSubjectMetadata(importedUserRecord),
            },
          });
        }
      });

      return { id: existingUser.id };
    }

    // Convert the optional last-payment date string to a Date for DB storage.
    const isMemberStatus =
      parsedInput.status === "member" ||
      parsedInput.status === "supporting_alumni";

    const importedPaidThroughAt =
      isMemberStatus && parsedInput.paidThroughDate
        ? new Date(`${parsedInput.paidThroughDate}T23:59:59.999Z`)
        : null;

    // When no batch is selected, use the Google account creation date as the
    // member-since date so imported long-time members aren't shown as joining today.
    const memberSinceDate =
      parsedInput.batchNumber == null && workspaceUser.creationTime
        ? workspaceUser.creationTime.slice(0, 10)
        : null;

    const createdUser = await db.transaction(async (tx) => {
      const addresses = [workspaceUser.primaryEmail.toLowerCase()];
      await lockInvitationAddresses(tx, addresses);
      if (await findReservedAddress(tx, addresses))
        throw new Error("This address is reserved for a profile reinvitation.");
      const [createdUser] = await tx
        .insert(userTable)
        .values({
          id: newId("user"),
          name: `${parsedInput.firstName} ${parsedInput.lastName}`,
          email: workspaceUser.primaryEmail,
          googleWorkspaceSubject: workspaceUser.id,
          firstName: parsedInput.firstName,
          lastName: parsedInput.lastName,
          personalEmail: "",
          ...(parsedInput.batchNumber != null
            ? { batchNumber: parsedInput.batchNumber }
            : {}),
          department: normalizeImportedDepartment(
            parsedInput.status,
            parsedInput.department,
          ),
          status: parsedInput.status,
          emailVerified: true,
          legalMembershipState: "not_member",
          ...(memberSinceDate ? { memberSinceDate } : {}),
        })
        .returning({ id: userTable.id });

      let createdLegalMembershipId: string | null = null;

      if (isMemberStatus) {
        // Existing members always need to reconfirm their membership docs on
        // first login. The reconfirmation workflow activates the tenure and
        // creates the first proposed payment row (anchored to importedPaidThroughAt
        // if present, otherwise today).
        const [createdLm] = await tx
          .insert(legalMembership)
          .values({
            id: newId("legalMembership"),
            userId: createdUser.id,
            status: "membership_reconfirmation_pending",
            importedPaidThroughAt,
          })
          .returning({ id: legalMembership.id });

        createdLegalMembershipId = createdLm.id;
      }
      // alumni/onboarding: no legal admission or payment rows

      return { id: createdUser.id, createdLegalMembershipId };
    });

    await inngest.send({
      name: events.cockpitUserUpdated.name,
      data: { id: createdUser.id },
    });

    await inngest.send({
      name: events.userSystemGroupsSync.name,
      data: {
        userId: createdUser.id,
        before: { status: null, department: null, batchNumber: null },
        after: {
          status: parsedInput.status,
          department: normalizeImportedDepartment(
            parsedInput.status,
            parsedInput.department,
          ),
          batchNumber: parsedInput.batchNumber ?? null,
        },
      },
    });

    if (createdUser.createdLegalMembershipId) {
      // Kicks the reconfirmation reminder workflow. Its first run sends the
      // "Your START Cockpit access is ready" email when the user has not yet
      // onboarded, so we skip the direct send below to avoid duplicates.
      await inngest.send({
        name: events.reconfirmationPending.name,
        data: {
          userId: createdUser.id,
          legalMembershipId: createdUser.createdLegalMembershipId,
        },
      });
    } else {
      // No legal membership → reconfirmation workflow won't fire, so send the
      // "Cockpit access is ready" email directly. Non-fatal: notification email
      // failure must not block import success.
      try {
        await sendEmail(
          buildImportedUserNotificationEmail({
            email: workspaceUser.primaryEmail,
            firstName: parsedInput.firstName,
            status: parsedInput.status,
          }),
        );
      } catch (emailError) {
        const message =
          emailError instanceof Error ? emailError.message : String(emailError);
        console.error(
          `Failed to send import notification email (userId=${createdUser.id}): ${message}`,
        );
      }
    }

    await writeAuditLog({
      category: "user",
      eventType: "user.imported",
      actor: { id: ctx.user.id, name: ctx.user.name },
      subject: {
        id: createdUser.id,
        name: `${parsedInput.firstName} ${parsedInput.lastName}`.trim(),
      },
      metadata: {
        email: workspaceUser.primaryEmail,
        status: parsedInput.status,
      },
    });

    after(async () => {
      const importedUserRecord = await db.query.user.findFirst({
        where: (users, { eq: eqFn }) => eqFn(users.id, createdUser.id),
        columns: {
          id: true,
          status: true,
          department: true,
          batchNumber: true,
          legalMembershipState: true,
          memberSinceDate: true,
        },
      });
      if (importedUserRecord) {
        track({
          distinctId: createdUser.id,
          event: "admin_user_imported",
          properties: {
            actor_id: ctx.user.id,
            ...buildSubjectMetadata(importedUserRecord),
          },
        });
      }
    });

    return { id: createdUser.id };
  });

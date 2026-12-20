"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import db from "@/db";
import { updateProfileContact } from "@/db/profile-contact";
import { PersonalEmailChangedEmail } from "@/emails/admin/personal-email-changed";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { sendEmail } from "@/lib/email";
import { can } from "@/lib/permissions/server";
import { buildSubjectMetadata, track } from "@/lib/posthog-server";

const schema = z.object({
  userId: z.string().min(1),
  personalEmail: z.string().email(),
});

export const changePersonalEmailAction = actionClient
  .inputSchema(schema)
  .action(async ({ parsedInput, ctx }) => {
    if (
      !(await can("user.personal_email.change", { id: parsedInput.userId }))
    ) {
      throw new Error("Not authorized");
    }

    const existingUser = await db.transaction(async (tx) => {
      const previous = await updateProfileContact(
        parsedInput.userId,
        { personalEmail: parsedInput.personalEmail },
        tx,
      );
      if (previous.personalEmail === parsedInput.personalEmail) return previous;
      await writeAuditLog(
        {
          category: "user",
          eventType: "user.personal_email_changed",
          actor: { id: ctx.user.id, name: ctx.user.name },
          subject: {
            id: previous.id,
            name: `${previous.firstName} ${previous.lastName}`.trim(),
          },
          metadata: {
            oldEmail: previous.personalEmail,
            newEmail: parsedInput.personalEmail,
          },
          description: previous.email ?? "",
        },
        tx,
      );
      return previous;
    });
    if (parsedInput.personalEmail === existingUser.personalEmail) {
      return { validationError: "New email is the same as the current email." };
    }

    if (existingUser.personalEmail) {
      const oldRecipients = [
        existingUser.personalEmail,
        existingUser.email,
      ].filter(Boolean) as string[];
      await sendEmail({
        from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
        to: oldRecipients,
        userId: existingUser.id,
        subject: "Your personal email address has been changed",
        react: PersonalEmailChangedEmail({
          firstName: existingUser.firstName,
          newEmail: parsedInput.personalEmail,
          isSecurityNotice: true,
        }),
        emailType: "personal-email-changed",
      });
    }

    const newRecipients = [
      parsedInput.personalEmail,
      existingUser.email,
    ].filter(Boolean) as string[];
    await sendEmail({
      from: "START Berlin <no-reply@notification.cockpit.start-berlin.com>",
      to: newRecipients,
      userId: existingUser.id,
      subject: "Your personal email address has been updated",
      react: PersonalEmailChangedEmail({
        firstName: existingUser.firstName,
        newEmail: parsedInput.personalEmail,
        isSecurityNotice: false,
      }),
      emailType: "personal-email-changed",
    });

    revalidatePath(`/admin/people/${parsedInput.userId}`);

    after(() =>
      track({
        distinctId: existingUser.id,
        event: "admin_user_personal_email_changed",
        properties: {
          actor_id: ctx.user.id,
          ...buildSubjectMetadata(existingUser),
        },
      }),
    );
  });

"use server";

import { generateId } from "@better-auth/core/utils/id";
import { and, eq, gt, isNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { z } from "zod";
import db from "@/db";
import { session, user } from "@/db/schema";
import { getCurrentSession } from "@/db/user";
import { actionClient } from "@/lib/action-client";
import { writeAuditLog } from "@/lib/audit-log";
import { auth } from "@/lib/auth";
import {
  IMPERSONATION_DURATION_MS,
  IMPERSONATION_TOKEN_PREFIX,
  impersonationCookies,
} from "@/lib/auth-impersonation";
import { can } from "@/lib/permissions/server";
import { SYSTEM_USER_EMAIL } from "@/lib/user-status";

export const impersonateAction = actionClient
  .inputSchema(z.object({ userId: z.string().min(1) }))
  .action(async ({ parsedInput: { userId }, ctx }) => {
    const current = await getCurrentSession();
    if (
      !current ||
      current.user.id !== ctx.user.id ||
      current.session.impersonatedBy ||
      userId === ctx.user.id ||
      !(await can("users.impersonate"))
    ) {
      throw new Error("You are not authorized to impersonate this user.");
    }

    const jar = impersonationCookies(await auth.$context, await cookies());
    const temporary = await db.transaction(async (tx) => {
      const [original] = await tx
        .select({ expiresAt: session.expiresAt })
        .from(session)
        .where(
          and(
            eq(session.id, current.session.id),
            eq(session.userId, ctx.user.id),
            isNull(session.impersonatedBy),
            gt(session.expiresAt, new Date()),
          ),
        )
        .for("share");
      if (!original) throw new Error("No active admin session.");

      const target = await tx.query.user.findFirst({
        where: eq(user.id, userId),
        columns: { id: true, name: true, email: true },
      });
      if (!target || target.email === SYSTEM_USER_EMAIL) {
        throw new Error("Member not found.");
      }

      const now = new Date();
      const temporary = {
        id: generateId(),
        token: IMPERSONATION_TOKEN_PREFIX + generateId(32),
        userId: target.id,
        impersonatedBy: ctx.user.id,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(
          Math.min(
            original.expiresAt.getTime(),
            now.getTime() + IMPERSONATION_DURATION_MS,
          ),
        ),
      };
      // Drizzle's query error includes the token in the parameters.
      await tx
        .insert(session)
        .values(temporary)
        .catch(() => {
          throw new Error("Could not create the temporary session.");
        });
      await writeAuditLog(
        {
          category: "user",
          eventType: "user.impersonated",
          actor: ctx.user,
          subject: target,
        },
        tx,
      );
      return temporary;
    });

    await jar.start(current.session.id, temporary);
    return { started: true };
  });

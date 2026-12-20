"use server";

import { and, eq, gt, isNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { createSafeActionClient } from "next-safe-action";
import db from "@/db";
import { readUserAuthority } from "@/db/authority";
import { session, user } from "@/db/schema";
import { getCurrentSession } from "@/db/user";
import { writeAuditLog } from "@/lib/audit-log";
import { auth } from "@/lib/auth";
import { impersonationCookies } from "@/lib/auth-impersonation";
import { evaluateAuth } from "@/lib/permissions";

// Stopping must also work for members without admin access or completed onboarding.
export const stopImpersonatingAction = createSafeActionClient().action(
  async () => {
    const current = await getCurrentSession();
    const adminId = current?.session.impersonatedBy;
    if (!current || !adminId) throw new Error("Not impersonating.");

    const jar = impersonationCookies(await auth.$context, await cookies());
    const originalId = await jar.originalId(current.session.id);

    const original = await db.transaction(async (tx) => {
      const [ended] = await tx
        .delete(session)
        .where(
          and(
            eq(session.id, current.session.id),
            eq(session.userId, current.user.id),
            eq(session.impersonatedBy, adminId),
          ),
        )
        .returning({ id: session.id });
      if (!ended) throw new Error("Impersonation already ended.");

      const admin = await tx.query.user.findFirst({
        where: eq(user.id, adminId),
        columns: { id: true, name: true },
      });
      await writeAuditLog(
        {
          category: "user",
          eventType: "user.impersonation_stopped",
          actor: admin ?? "system",
          subject: current.user,
        },
        tx,
      );

      // Always end the impersonation, even if returning requires a fresh login.
      if (!originalId || !admin) return null;
      const authority = await readUserAuthority(adminId, tx);
      if (!authority || !evaluateAuth(authority, "users.impersonate"))
        return null;

      const [saved] = await tx
        .select({ token: session.token, expiresAt: session.expiresAt })
        .from(session)
        .where(
          and(
            eq(session.id, originalId),
            eq(session.userId, adminId),
            isNull(session.impersonatedBy),
            gt(session.expiresAt, new Date()),
          ),
        )
        .for("share");
      return saved ?? null;
    });

    await jar.stop(original);
    return { restored: !!original };
  },
);

import { getCurrentSession } from "@/db/user";
import { ImpersonationClient } from "./impersonation-client";

export async function ImpersonationBanner() {
  const current = await getCurrentSession();
  if (!current) return null;

  return (
    <ImpersonationClient
      member={
        current.session.impersonatedBy
          ? {
              name: current.user.name,
              email: current.user.email,
            }
          : null
      }
    />
  );
}

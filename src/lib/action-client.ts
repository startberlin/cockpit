import "server-only";

import { redirect } from "next/navigation";
import { createSafeActionClient } from "next-safe-action";
import { getCurrentUser } from "@/db/user";
import { InvitationContactError } from "@/lib/invitation-contact-error";

export const actionClient = createSafeActionClient({
  handleServerError: (error) => {
    if (error instanceof InvitationContactError) return error.message;
    console.error(error);
    return "Something went wrong. Please try again. If this keeps happening, email operations@start-berlin.com.";
  },
}).use(async ({ next }) => {
  const user = await getCurrentUser();

  if (!user) {
    redirect("/");
  }

  return next({
    ctx: {
      user,
    },
  });
});

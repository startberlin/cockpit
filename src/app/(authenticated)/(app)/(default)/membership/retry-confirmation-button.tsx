"use client";

import { useRouter } from "next/navigation";
import { useAction } from "next-safe-action/hooks";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { submitApplicationAction } from "./application/[step]/submit-application-action";

export function RetryConfirmationButton({
  legalMembershipId,
}: {
  legalMembershipId: string;
}) {
  const router = useRouter();
  const { execute, isPending } = useAction(submitApplicationAction, {
    onSuccess: () => {
      toast.success("Your confirmation was received.");
      router.refresh();
    },
    onError: ({ error }) =>
      toast.error(
        error.validationErrors?.legalMembershipId?._errors?.[0] ??
          error.serverError ??
          "Unable to retry your confirmation.",
      ),
  });
  return (
    <Button
      className="mt-4 w-fit"
      size="sm"
      type="button"
      disabled={isPending}
      onClick={() => execute({ legalMembershipId })}
    >
      {isPending ? "Sending confirmation" : "Retry confirmation"}
    </Button>
  );
}

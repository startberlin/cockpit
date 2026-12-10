"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useHookFormAction } from "@next-safe-action/adapter-react-hook-form/hooks";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { reinviteProfileSchema } from "@/lib/profile-reinvitation";
import { reinviteProfileAction } from "./reinvite-action";

export interface ReinvitationDetails {
  userId: string;
  name: string;
  departureId: string | null;
  personalEmail: string;
  companyEmail: string;
  pending: boolean;
  blocked: string | null;
}

export function ReinviteDialog({
  details,
  close,
}: {
  details: ReinvitationDetails;
  close: () => void;
}) {
  const router = useRouter();
  const [problem, setProblem] = useState<string | null>(null);
  const { form, handleSubmitWithAction, action } = useHookFormAction(
    reinviteProfileAction,
    zodResolver(reinviteProfileSchema),
    {
      formProps: {
        mode: "onChange",
        defaultValues: {
          userId: details.userId,
          departureId: details.departureId,
          personalEmail: details.personalEmail,
          companyEmail: details.companyEmail,
          confirmed: false,
        },
      },
      actionProps: {
        onSuccess: ({ data }) => {
          if (data?.error) {
            setProblem(data.error);
            return;
          }
          toast.success("Invitation queued.");
          close();
          router.refresh();
        },
        onError: ({ error }) =>
          setProblem(
            error.serverError ??
              "The invitation could not be queued. Reopen this profile to retry.",
          ),
      },
    },
  );
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Reinvite {details.name}</DialogTitle>
        <DialogDescription>
          This restores Cockpit access as Supporting Alumni and keeps the
          original batch and membership history. Previous roles and payment
          details are cleared. The board decides on admission separately, and
          the member sets up a new mandate after admission.
        </DialogDescription>
      </DialogHeader>
      {details.blocked ? (
        <p role="status">{details.blocked}</p>
      ) : (
        <form className="space-y-4" onSubmit={handleSubmitWithAction}>
          <div className="space-y-2">
            <Label htmlFor="reinvite-personal">Confirmed private email</Label>
            <Input
              id="reinvite-personal"
              type="email"
              readOnly={details.pending}
              {...form.register("personalEmail")}
            />
            {form.formState.errors.personalEmail && (
              <p role="alert">{form.formState.errors.personalEmail.message}</p>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="reinvite-company">START email</Label>
            <Input
              id="reinvite-company"
              type="email"
              readOnly={details.pending}
              {...form.register("companyEmail")}
            />
            {form.formState.errors.companyEmail && (
              <p role="alert">{form.formState.errors.companyEmail.message}</p>
            )}
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              {...form.register("confirmed")}
            />
            I have verified this person's identity and private address. Send
            their sign-in details to that address.
          </label>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!form.formState.isValid || action.isPending}
            >
              {details.pending ? "Resume invitation" : "Send invitation"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </DialogContent>
  );
}

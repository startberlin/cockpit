"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useHookFormAction } from "@next-safe-action/adapter-react-hook-form/hooks";
import { Info, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAction } from "next-safe-action/hooks";
import { useState } from "react";
import { Controller } from "react-hook-form";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { reinviteProfileSchema } from "@/lib/profile-reinvitation";
import {
  recheckWorkspaceReviewAction,
  reinviteProfileAction,
} from "./reinvite-action";

export interface ReinvitationDetails {
  userId: string;
  name: string;
  departureId: string | null;
  workspaceReviewId: string | null;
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
  const recheck = useAction(recheckWorkspaceReviewAction, {
    onSuccess: ({ data }) => {
      if (data?.error) {
        setProblem(data.error);
        return;
      }
      toast.success("Workspace review resolved.");
      close();
      router.refresh();
    },
    onError: ({ error }) =>
      setProblem(
        error.serverError ??
          "Google Directory could not confirm the account. The review remains open.",
      ),
  });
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
        <DialogTitle>
          {details.workspaceReviewId
            ? `Review Workspace offboarding for ${details.name}`
            : `Reinvite ${details.name}`}
        </DialogTitle>
        <DialogDescription>
          {details.workspaceReviewId ? (
            "Membership offboarding is complete. Check Directory after reconciling the original START address and any linked Google accounts."
          ) : (
            <>
              This restores Cockpit access as Supporting Alumni and keeps the
              original batch and membership history. Previous roles and mandate
              details are cleared. The board decides on admission separately,
              and the member sets up a new mandate after admission.
            </>
          )}
        </DialogDescription>
      </DialogHeader>
      {details.blocked ? (
        <>
          <Alert role="status">
            <Info />
            <AlertDescription>{details.blocked}</AlertDescription>
          </Alert>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}
          {details.workspaceReviewId && (
            <DialogFooter>
              <Button
                type="button"
                disabled={recheck.isPending}
                onClick={() => {
                  if (details.workspaceReviewId)
                    recheck.execute({
                      userId: details.userId,
                      requestId: details.workspaceReviewId,
                    });
                }}
              >
                Check Workspace again
              </Button>
            </DialogFooter>
          )}
        </>
      ) : (
        <form className="space-y-6" onSubmit={handleSubmitWithAction}>
          <FieldGroup>
            <Field data-invalid={!!form.formState.errors.personalEmail}>
              <FieldLabel htmlFor="reinvite-personal">
                Confirmed private email
              </FieldLabel>
              <Input
                id="reinvite-personal"
                type="email"
                autoComplete="off"
                readOnly={details.pending}
                disabled={action.isPending}
                aria-invalid={!!form.formState.errors.personalEmail}
                {...form.register("personalEmail")}
              />
              <FieldError errors={[form.formState.errors.personalEmail]} />
            </Field>
            <Field data-invalid={!!form.formState.errors.companyEmail}>
              <FieldLabel htmlFor="reinvite-company">START email</FieldLabel>
              <Input
                id="reinvite-company"
                type="email"
                autoComplete="off"
                readOnly={details.pending}
                disabled={action.isPending}
                aria-invalid={!!form.formState.errors.companyEmail}
                {...form.register("companyEmail")}
              />
              <FieldError errors={[form.formState.errors.companyEmail]} />
            </Field>
            <Controller
              control={form.control}
              name="confirmed"
              render={({ field, fieldState }) => (
                <Field
                  orientation="horizontal"
                  data-invalid={fieldState.invalid}
                >
                  <Checkbox
                    id="reinvite-confirm"
                    ref={field.ref}
                    name={field.name}
                    checked={field.value}
                    onBlur={field.onBlur}
                    disabled={action.isPending}
                    onCheckedChange={(checked) =>
                      field.onChange(checked === true)
                    }
                  />
                  <FieldLabel htmlFor="reinvite-confirm">
                    I have verified this person's identity and private address.
                    Send their sign-in details to that address.
                  </FieldLabel>
                </Field>
              )}
            />
          </FieldGroup>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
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

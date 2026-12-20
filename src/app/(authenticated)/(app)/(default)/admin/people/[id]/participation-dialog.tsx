"use client";

import { useAction } from "next-safe-action/hooks";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ParticipationControls } from "@/db/participation";
import { changeParticipationAction } from "./participation-action";

export function ParticipationDialog({
  member,
  open,
  onOpenChange,
  onSaved,
}: {
  member: ParticipationControls;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const { execute, isPending } = useAction(changeParticipationAction, {
    onSuccess: ({ data }) => {
      onOpenChange(false);
      if (data.outcome === "conflict") {
        toast.error(
          "The member's status changed. Check the profile and try again.",
        );
        return;
      }

      const message = data.paused
        ? "Participation paused"
        : "Participation resumed";
      if (!data.notificationQueued)
        toast.warning(message, {
          description:
            "Google group sync and notifications could not be queued. Check the groups before sending email.",
        });
      else if (data.groupSyncPending)
        toast.warning(message, {
          description:
            "Google group removal is still pending. Check the groups before sending email.",
        });
      else toast.success(message);
      onSaved?.();
    },
    onError: ({ error }) => {
      toast.error(error.serverError ?? "Could not update participation.");
    },
  });

  const actionLabel = member.pausedAt
    ? "Resume participation"
    : "Pause participation";
  const recipients = [
    member.notifyMember ? "the member" : null,
    member.departmentLeadCount > 0
      ? `${member.departmentLeadCount} department ${member.departmentLeadCount === 1 ? "lead" : "leads"}`
      : null,
  ].filter(Boolean);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !isPending && onOpenChange(next)}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {actionLabel} for {member.memberName}?
          </DialogTitle>
          <DialogDescription>
            {member.pausedAt
              ? "Cockpit emails will resume. Google Groups will reflect the member's current roles and group assignments."
              : "Cockpit will stop emailing this member, including payment reminders, and remove them from the Google Groups it manages. Membership dues continue. They can still sign in to Cockpit and use their START account."}
          </DialogDescription>
        </DialogHeader>
        {recipients.length > 0 && (
          <p className="text-sm">
            Cockpit will email {recipients.join(" and ")}.
          </p>
        )}
        {member.hasPendingTransition && (
          <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            A membership transition is in progress and will continue.
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={isPending}
            onClick={() =>
              execute({
                userId: member.userId,
                expectedPausedAt: member.pausedAt,
              })
            }
          >
            {isPending ? "Saving" : actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

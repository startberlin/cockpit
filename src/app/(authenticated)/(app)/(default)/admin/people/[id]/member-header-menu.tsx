"use client";

import { MailPlus, MoreHorizontal, UserCog } from "lucide-react";
import { useAction } from "next-safe-action/hooks";
import { useState } from "react";
import { toast } from "sonner";
import { switchCockpitSession } from "@/components/impersonation-client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { impersonateAction } from "./impersonate-action";
import { type ReinvitationDetails, ReinviteDialog } from "./reinvite-dialog";

interface MemberHeaderMenuProps {
  userId: string;
  memberName: string;
  userEmail: string | null;
  canImpersonate: boolean;
  reinvitation: ReinvitationDetails | null;
}

export function MemberHeaderMenu({
  userId,
  memberName,
  userEmail,
  canImpersonate,
  reinvitation,
}: MemberHeaderMenuProps) {
  const [reinviteOpen, setReinviteOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);

  const { executeAsync, isPending } = useAction(impersonateAction, {
    onError: ({ error }) => {
      toast.error(error.serverError ?? "Failed to impersonate");
    },
  });

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="h-8 w-8 p-0">
            <span className="sr-only">Profile actions</span>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {reinvitation && (
            <DropdownMenuItem onSelect={() => setReinviteOpen(true)}>
              <MailPlus />
              {reinvitation.workspaceReviewId
                ? "Review Workspace offboarding"
                : reinvitation.pending
                  ? "View invitation"
                  : "Reinvite as Supporting Alumni"}
            </DropdownMenuItem>
          )}
          {canImpersonate && (
            <DropdownMenuItem onSelect={() => setDialogOpen(true)}>
              <UserCog className="mr-2 h-4 w-4" />
              Impersonate
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {reinvitation && (
        <Dialog open={reinviteOpen} onOpenChange={setReinviteOpen}>
          {reinviteOpen && (
            <ReinviteDialog
              details={reinvitation}
              close={() => setReinviteOpen(false)}
            />
          )}
        </Dialog>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={isPending ? undefined : setDialogOpen}
      >
        <DialogContent showCloseButton={!isPending}>
          <DialogHeader>
            <DialogTitle className="pr-6 wrap-anywhere">
              Impersonate {memberName}?
            </DialogTitle>
            <DialogDescription>
              {userEmail && (
                <span className="mb-3 block wrap-anywhere">{userEmail}</span>
              )}
              All Cockpit tabs will switch to this account for up to one hour.
              Changes affect the member. Use the banner to switch back.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isPending}
              onClick={() => setDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={isPending}
              onClick={async () => {
                const result = await executeAsync({ userId });
                if (result.data?.started) switchCockpitSession("/membership");
              }}
            >
              {isPending ? "Switching" : "Impersonate"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

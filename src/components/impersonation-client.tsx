"use client";

import { ShieldAlert } from "lucide-react";
import { useAction } from "next-safe-action/hooks";
import { useEffect } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { stopImpersonatingAction } from "./stop-impersonating-action";

const sessionChange = "cockpit:impersonation-changed";

export function switchCockpitSession(
  destination: "/auth" | "/membership" | "/admin/people",
) {
  // Notify other tabs without sharing any identity or session data.
  try {
    localStorage.setItem(sessionChange, String(Date.now()));
  } catch {
    // Storage may be disabled. Always discard this tab's in-memory caches.
  }
  window.location.replace(destination);
}

export function ImpersonationClient({
  member,
}: {
  member: { name: string; email: string | null } | null;
}) {
  useEffect(() => {
    const onChange = (event: StorageEvent) => {
      if (event.key === sessionChange) window.location.reload();
    };
    window.addEventListener("storage", onChange);
    return () => window.removeEventListener("storage", onChange);
  }, []);

  const { executeAsync, isPending } = useAction(stopImpersonatingAction, {
    onError: () =>
      toast.error("Could not stop impersonation. Please try again."),
  });

  if (!member) return null;

  return (
    <div className="sticky top-0 z-50 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-100 px-4 py-2 text-sm text-amber-950">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
        <p className="min-w-0 leading-snug">
          <span className="block text-xs sm:inline sm:text-sm">
            Impersonating{" "}
          </span>
          <strong className="wrap-anywhere">{member.name}</strong>
          {member.email && (
            <span className="ml-2 hidden text-amber-800 lg:inline">
              {member.email}
            </span>
          )}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="border-amber-700/40 bg-amber-50 text-amber-950 hover:bg-white hover:text-amber-950"
        disabled={isPending}
        onClick={async () => {
          const result = await executeAsync();
          if (result.data) {
            switchCockpitSession(
              result.data.restored ? "/admin/people" : "/auth",
            );
          }
        }}
      >
        {isPending ? "Stopping" : "Stop impersonation"}
      </Button>
    </div>
  );
}

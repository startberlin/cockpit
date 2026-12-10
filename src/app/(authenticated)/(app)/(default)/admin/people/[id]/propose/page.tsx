import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { BreadcrumbCrumb } from "@/components/breadcrumb-bridge";
import { Button } from "@/components/ui/button";
import { getLiveLegalMembership } from "@/db/membership";
import { getUserDetails } from "@/db/people";
import { getMembershipProposalBlockReason } from "@/lib/membership-proposal";
import { createMetadata } from "@/lib/metadata";
import { can } from "@/lib/permissions/server";
import { ProposeMembershipForm } from "./propose-form";

export const metadata = createMetadata({
  title: "Propose for membership",
  description: "Propose a member for legal membership.",
});

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function ProposeMembershipPage({ params }: PageProps) {
  const { id } = await params;
  const user = await getUserDetails(id);

  if (!user) {
    redirect(`/admin/people`);
  }

  const canPropose = await can("user.membership.propose", {
    department: user.department,
  });

  if (!canPropose) {
    redirect(`/admin/people/${id}`);
  }

  const membership = await getLiveLegalMembership(id);

  if (getMembershipProposalBlockReason(user, membership)) {
    redirect(`/admin/people/${id}`);
  }

  return (
    <div className="w-full max-w-2xl space-y-6">
      <BreadcrumbCrumb
        crumbs={[
          { label: "Admin", href: "/admin/people" },
          { label: "People", href: "/admin/people" },
          {
            label: `${user.firstName} ${user.lastName}`,
            href: `/admin/people/${id}`,
          },
          { label: "Propose for membership" },
        ]}
      />

      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href={`/admin/people/${id}`}>
          <ArrowLeft />
          Back to profile
        </Link>
      </Button>

      <div>
        <h1 className="text-xl font-semibold">
          Propose {user.firstName} {user.lastName} for membership
        </h1>
        <p className="text-muted-foreground text-sm mt-1">
          Start the board admission workflow for this member.
        </p>
      </div>

      <div className="rounded-lg border p-4 space-y-3 text-sm">
        <p className="font-medium">What proposing for membership means</p>
        <ul className="space-y-2 text-muted-foreground list-disc list-inside">
          <li>
            A board resolution will be created asking the president, vice
            president, and head of finance to vote on this person&apos;s
            admission.
          </li>
          <li>
            After two board members vote in favour, {user.firstName} will
            receive a link to complete any missing profile details and submit
            their own membership application in Cockpit.
          </li>
          {user.status === "supporting_alumni" && (
            <li>
              {user.firstName} will keep their Supporting Alumni status after
              admission.
            </li>
          )}
        </ul>
      </div>

      <ProposeMembershipForm userId={id} backHref={`/admin/people/${id}`} />
    </div>
  );
}

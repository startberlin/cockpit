import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getMembershipProposalBlockReason } from "./membership-proposal";
import { SYSTEM_USER_EMAIL } from "./user-status";

const person = {
  status: "supporting_alumni",
  legalMembershipState: "not_member",
  email: "candidate@example.invalid",
} as const;

describe("membership proposal eligibility", () => {
  it("allows a first proposal when there is no existing tenure", () => {
    assert.equal(getMembershipProposalBlockReason(person, null), null);
  });

  it("accepts active nonmembers, including a former member with restored access", () => {
    for (const status of [
      "onboarding",
      "member",
      "supporting_alumni",
    ] as const) {
      for (const legalMembershipState of [
        "not_member",
        "former_member",
      ] as const) {
        assert.equal(
          getMembershipProposalBlockReason(
            { ...person, status, legalMembershipState },
            null,
          ),
          null,
        );
      }
    }
  });

  it("blocks active legal members even without a live tenure row", () => {
    assert.match(
      getMembershipProposalBlockReason(
        { ...person, legalMembershipState: "active_member" },
        null,
      ) ?? "",
      /active legal membership/,
    );
  });

  it("requires restored access for departed people, even if an old address is present", () => {
    for (const status of ["cancelled", "alumni"] as const) {
      for (const legalMembershipState of [
        "not_member",
        "former_member",
      ] as const) {
        assert.ok(
          getMembershipProposalBlockReason(
            { ...person, status, legalMembershipState },
            null,
          ),
        );
      }
    }
    for (const email of [null, " ", SYSTEM_USER_EMAIL]) {
      assert.ok(getMembershipProposalBlockReason({ ...person, email }, null));
    }
  });

  it("allows retrying an admission whose workflow has not started", () => {
    assert.equal(
      getMembershipProposalBlockReason(person, {
        status: "admission_pending",
        inngestRunId: null,
      }),
      null,
    );
  });

  it("blocks an admission whose workflow has already started", () => {
    assert.match(
      getMembershipProposalBlockReason(person, {
        status: "admission_pending",
        inngestRunId: "run_123",
      }) ?? "",
      /board admission vote is already in progress/,
    );
  });

  it("explains the applicant's next step after board approval", () => {
    for (const inngestRunId of [null, "run_123"]) {
      assert.match(
        getMembershipProposalBlockReason(person, {
          status: "application_pending",
          inngestRunId,
        }) ?? "",
        /submit their membership application in My membership/,
      );
    }
  });

  it("blocks all other live tenures, including those without a workflow ID", () => {
    for (const status of [
      "membership_reconfirmation_pending",
      "processing",
      "active",
    ] as const) {
      for (const inngestRunId of [null, "run_123"]) {
        assert.ok(
          getMembershipProposalBlockReason(person, { status, inngestRunId }),
        );
      }
    }
  });

  it("allows a new proposal after cancellation or manual follow-up", () => {
    for (const status of ["cancelled", "manual_followup"] as const) {
      assert.equal(
        getMembershipProposalBlockReason(person, {
          status,
          inngestRunId: "run_123",
        }),
        null,
      );
    }
  });
});

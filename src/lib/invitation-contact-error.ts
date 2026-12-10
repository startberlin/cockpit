export class InvitationContactError extends Error {
  constructor() {
    super(
      "A welcome invitation is using this address. Finish the invitation before changing its recipient.",
    );
  }
}

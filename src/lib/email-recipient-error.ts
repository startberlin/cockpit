/** The recipient lookup failed before a request could reach the mail provider. */
export class EmailRecipientLookupError extends Error {
  constructor(cause: unknown) {
    super("Could not check the email recipient's participation status.", {
      cause,
    });
    this.name = "EmailRecipientLookupError";
  }
}

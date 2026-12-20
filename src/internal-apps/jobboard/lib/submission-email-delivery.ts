import { SESv2ServiceException } from "@aws-sdk/client-sesv2";
import { EmailRecipientLookupError } from "@/lib/email-recipient-error";
import type {
  createJobboardEmailQueue,
  JobboardEmailClaim,
} from "../db/email-queue";

type Queue = Pick<
  ReturnType<typeof createJobboardEmailQueue>,
  "claimNext" | "finish" | "retry"
>;
type Send = (
  claim: JobboardEmailClaim,
) => Promise<"accepted" | "disabled" | "skipped">;
const SUBMISSION_EMAIL_RETRY_SECONDS = 60;

function providerFailure(error: unknown) {
  if (error instanceof EmailRecipientLookupError) return "lookupFailed";
  const status =
    error instanceof SESv2ServiceException
      ? error.$metadata.httpStatusCode
      : undefined;
  if (status === 429) return "throttled";
  if (status && status >= 400 && status < 500 && status !== 408)
    return "rejected";
  return "uncertain";
}

/** The claim is durable before SES is called. Never retry a timeout or an ambiguous acknowledgement. */
export async function drainSubmissionEmailQueue(queue: Queue, send: Send) {
  const totals = {
    accepted: 0,
    disabled: 0,
    rejected: 0,
    skipped: 0,
    uncertain: 0,
    throttled: 0,
    lookupFailed: 0,
    exhausted: 0,
    stale: 0,
  };
  const deadline = Date.now() + 45_000;
  for (
    let processed = 0;
    processed < 30 && Date.now() < deadline;
    processed++
  ) {
    const claim = await queue.claimNext();
    if (!claim) break;
    if (typeof claim === "string") {
      // The database already persisted a terminal outcome (for example, an
      // expired sending claim). There is no new provider request to make.
      totals[claim]++;
      continue;
    }
    let outcome: Awaited<ReturnType<Send>> | ReturnType<typeof providerFailure>;
    try {
      outcome = await send(claim);
    } catch (error) {
      outcome = providerFailure(error);
    }
    if (outcome === "throttled" || outcome === "lookupFailed") {
      const state = await queue.retry(claim, SUBMISSION_EMAIL_RETRY_SECONDS);
      totals[state === "pending" ? outcome : state]++;
      break;
    }
    const recorded = await queue.finish(claim, outcome);
    totals[recorded ? outcome : "stale"]++;
  }
  return totals;
}

export async function nextSubmissionEmailWakeAt(
  queue: Pick<ReturnType<typeof createJobboardEmailQueue>, "nextActionAt">,
  totals: Awaited<ReturnType<typeof drainSubmissionEmailQueue>>,
  now = Date.now(),
) {
  const dueAt = await queue.nextActionAt();
  if (dueAt === null) return null;
  let earliest = Math.max(dueAt, now);
  if (totals.throttled || totals.lookupFailed || totals.exhausted) {
    earliest = Math.max(earliest, now + SUBMISSION_EMAIL_RETRY_SECONDS * 1000);
  } else if (
    dueAt <= now &&
    Object.values(totals).every((count) => count === 0)
  ) {
    // SKIP LOCKED can leave an overdue row after an empty batch. Use shared
    // retry slots so competing wake-ups do not start parallel chains of retries.
    const overdue = now - dueAt;
    let interval = 60_000;
    if (overdue >= 15 * 60_000) interval = 15 * 60_000;
    else if (overdue >= 5 * 60_000) interval = 5 * 60_000;
    earliest = (Math.floor(now / interval) + 1) * interval;
    // Include rows that became due after the delivery step finished.
    const unlocked = await queue.nextActionAt("unlocked");
    if (unlocked !== null)
      earliest = Math.min(earliest, Math.max(now, unlocked));
  }
  // Use one event ID per future second. A full batch can still continue promptly.
  return (Math.floor(earliest / 1000) + 1) * 1000;
}

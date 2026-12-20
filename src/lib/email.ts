import "server-only";

import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { after } from "next/server";
import nodemailer from "nodemailer";
import type { ReactElement } from "react";
import { render } from "react-email";
import db from "@/db";
import { env } from "@/env";
import { writeAuditLog } from "@/lib/audit-log";
import { EmailRecipientLookupError } from "@/lib/email-recipient-error";
import { isParticipationPaused } from "@/lib/user-status";

const sesConfig = {
  region: env.AWS_REGION,
  credentials: {
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  },
};
const ses = new SESv2Client(sesConfig);
const singleAttemptSes = new SESv2Client({ ...sesConfig, maxAttempts: 1 });

// Nodemailer stream transport: used only to build the raw MIME message.
// No actual sending happens through nodemailer.
const mimeBuilder = nodemailer.createTransport({ streamTransport: true });

type Attachment = {
  filename: string;
  content: Buffer;
  contentType: string;
};

type SendEmailOptions = {
  from: string;
  to: string | string[];
  subject: string;
  react: ReactElement;
  attachments?: Attachment[];
  /**
   * ID of the intended recipient, including when contacting a former address.
   * Checked for a participation pause and forwarded to SES as a message tag
   * so engagement events (open / click) can be attributed to a known user.
   */
  userId?: string;
  /**
   * Optional category for segmenting engagement events in PostHog
   * (e.g. "welcome", "invoice", "reminder").
   */
  emailType?: string;
};

// SES message tag values must match [A-Za-z0-9_-]{1,256}. Sanitise to avoid
// InvalidParameterValue from SendEmail when callers pass arbitrary ids.
const TAG_VALUE_PATTERN = /[^A-Za-z0-9_-]/g;
function sanitizeTagValue(value: string): string {
  return value.replace(TAG_VALUE_PATTERN, "_").slice(0, 256);
}

// Matches the convention used elsewhere in the codebase (see system-groups.ts):
// production  → "production"
// preview     → "staging"
// anything else / unset → "development"
// Used to tag every outbound email so SNS can filter out engagement events
// from non-production environments at the topic level.
function getEnvironmentTag(): string {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv === "production") return "production";
  if (vercelEnv === "preview") return "staging";
  return "development";
}

function buildEmailTags(opts: {
  userId?: string;
  emailType?: string;
}): { Name: string; Value: string }[] {
  const tags: { Name: string; Value: string }[] = [
    { Name: "environment", Value: getEnvironmentTag() },
  ];
  if (opts.userId)
    tags.push({ Name: "userId", Value: sanitizeTagValue(opts.userId) });
  if (opts.emailType)
    tags.push({ Name: "emailType", Value: sanitizeTagValue(opts.emailType) });
  return tags;
}

function addressKey(address: string) {
  return address.trim().toLowerCase();
}

async function resolveRecipients(recipients: string[], userId?: string) {
  const requested = new Set(recipients.map(addressKey));
  const lowered = [...requested];
  const users = await db.query.user.findMany({
    where: (u, { or, eq, inArray, sql }) =>
      or(
        userId ? eq(u.id, userId) : undefined,
        inArray(sql<string>`lower(trim(${u.email}))`, lowered),
        inArray(sql<string>`lower(trim(${u.personalEmail}))`, lowered),
        inArray(sql<string>`lower(trim(${u.eventInviteEmail}))`, lowered),
      ),
    columns: {
      id: true,
      name: true,
      status: true,
      participationPausedAt: true,
      email: true,
      personalEmail: true,
      eventInviteEmail: true,
    },
  });

  // Fixed priority so collisions resolve deterministically: a recipient that
  // is one user's primary email always wins over the same string appearing in
  // another user's personalEmail or eventInviteEmail. Lower number = higher
  // priority.
  const PRIMARY = 0;
  const PERSONAL = 1;
  const INVITE = 2;
  const entries = new Map<
    string,
    { id: string; name: string; priority: number; paused: boolean }
  >();
  let intendedUserPaused = false;
  for (const u of users) {
    const paused = isParticipationPaused(u.status, u.participationPausedAt);
    if (paused && u.id === userId) intendedUserPaused = true;
    const fields = [
      [u.email, PRIMARY],
      [u.personalEmail, PERSONAL],
      [u.eventInviteEmail, INVITE],
    ] as const;
    for (const [addr, priority] of fields) {
      if (!addr) continue;
      const key = addressKey(addr);
      if (!requested.has(key)) continue;
      const existing = entries.get(key);
      if (
        !existing ||
        priority < existing.priority ||
        (priority === existing.priority && paused)
      ) {
        entries.set(key, { id: u.id, name: u.name, priority, paused });
      }
    }
  }

  const byEmail = new Map<string, { id: string; name: string }>();
  for (const [key, { id, name }] of entries) {
    byEmail.set(key, { id, name });
  }
  const allowed = intendedUserPaused
    ? []
    : recipients.filter((address) => !entries.get(addressKey(address))?.paused);
  return { byEmail, allowed };
}

export async function resolveUserIdsByEmail(recipients: string[]) {
  return (await resolveRecipients(recipients)).byEmail;
}

/** Existing callers expect no return value on a normal delivery. */
export async function sendEmail(options: SendEmailOptions) {
  if ((await deliverEmail(options, false)) === "skipped")
    return "paused" as const;
}

/** For outboxes that record an ambiguous provider response and control retries themselves. */
export function sendEmailOnce(options: SendEmailOptions) {
  return deliverEmail(options, true);
}

async function deliverEmail(
  options: SendEmailOptions,
  singleAttempt: boolean,
): Promise<"accepted" | "disabled" | "skipped"> {
  const requested = Array.isArray(options.to) ? options.to : [options.to];

  if (env.DISABLE_EMAIL) {
    console.warn(
      `[email disabled] would have sent "${options.subject}" from ${options.from} to ${requested.join(", ")}`,
    );
    return "disabled";
  }

  const [html, text] = await Promise.all([
    render(options.react),
    render(options.react, { plainText: true }),
  ]);

  // Read after rendering, even on replayed jobs and explicit user IDs. A failed
  // lookup must stop delivery before either SES transport receives an address.
  const { allowed: recipients, byEmail: subjectByRecipient } =
    await resolveRecipients(requested, options.userId).catch((cause) => {
      throw new EmailRecipientLookupError(cause);
    });
  if (recipients.length === 0) return "skipped";

  const logEmail = () => {
    after(async () => {
      try {
        await Promise.all(
          recipients.map((recipient) =>
            writeAuditLog({
              category: "email",
              eventType: "email.sent",
              subject: subjectByRecipient.get(addressKey(recipient)) ?? null,
              metadata: { to: recipient, subject: options.subject },
              description: options.subject,
            }),
          ),
        );
      } catch (err) {
        console.error("[email] audit log write failed", err);
      }
    });
  };

  // Auto-resolve userId from recipient when the caller didn't pass one, so
  // engagement events (SES Open / Click → PostHog) attribute to the real user
  // instead of a separate person keyed by the email address. Only meaningful
  // for single-recipient messages — SES tags are per-message, not per-recipient.
  const resolvedUserId =
    options.userId ??
    (recipients.length === 1
      ? subjectByRecipient.get(addressKey(recipients[0]))?.id
      : undefined);

  // The Configuration Set is attached as the default on the verified sending
  // identity (see SES console / put-email-identity-configuration-set-attributes),
  // so we only need to pass per-message EmailTags here.
  const EmailTags = buildEmailTags({
    userId: resolvedUserId,
    emailType: options.emailType,
  });

  let command: SendEmailCommand;
  if (options.attachments && options.attachments.length > 0) {
    const info = await mimeBuilder.sendMail({
      from: options.from,
      to: recipients,
      subject: options.subject,
      html,
      text,
      attachments: options.attachments.map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType,
      })),
    });

    const chunks: Buffer[] = [];
    for await (const chunk of info.message) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawEmail = Buffer.concat(chunks);

    command = new SendEmailCommand({
      Content: { Raw: { Data: rawEmail } },
      EmailTags,
    });
  } else {
    command = new SendEmailCommand({
      FromEmailAddress: options.from,
      Destination: { ToAddresses: recipients },
      Content: {
        Simple: {
          Subject: { Data: options.subject, Charset: "UTF-8" },
          Body: {
            Html: { Data: html, Charset: "UTF-8" },
            Text: { Data: text, Charset: "UTF-8" },
          },
        },
      },
      EmailTags,
    });
  }
  const response = singleAttempt
    ? await singleAttemptSes.send(command, {
        abortSignal: AbortSignal.timeout(15_000),
      })
    : await ses.send(command);
  if (singleAttempt && !response.MessageId)
    throw new Error("SES acknowledgement is missing a message ID.");
  // Failure to schedule a secondary audit write must not turn an SES acceptance
  // into an apparent send failure (and hence a repeat send).
  try {
    logEmail();
  } catch {
    console.error("[email] Could not schedule the audit log.");
  }
  return "accepted";
}

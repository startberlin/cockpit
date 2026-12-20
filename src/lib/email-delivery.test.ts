import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { it } from "node:test";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { createElement } from "react";
import { EmailRecipientLookupError } from "./email-recipient-error";

it("uses the selected SES delivery policy", async (t) => {
  const env = {
    AWS_REGION: "eu-central-1",
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    DISABLE_EMAIL: false,
  };
  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const originalLoad = modules._load;
  const member = {
    id: "paused",
    name: "Paused Member",
    status: "member",
    participationPausedAt: new Date() as Date | null,
    email: "member@example.invalid",
    personalEmail: "private@example.invalid",
    eventInviteEmail: "event@example.invalid",
  };
  let lookupFails = false;
  const logged: string[] = [];
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "@/env": { env },
    "@/db": {
      query: {
        user: {
          findMany: async () => {
            if (lookupFails) throw new Error("Status unavailable");
            return [member];
          },
        },
      },
    },
    "@/lib/audit-log": {
      writeAuditLog: ({ metadata }: { metadata: { to: string } }) =>
        logged.push(metadata.to),
    },
    "next/server": { after: (fn: () => Promise<void>) => fn() },
  };
  const blockNetwork = () => assert.fail("Unexpected network request");
  t.mock.method(globalThis, "fetch", blockNetwork);
  t.mock.method(Socket.prototype, "connect", blockNetwork);
  const stub = t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, isMain: boolean) => {
      if (
        parent.filename.endsWith("/lib/email.ts") &&
        Object.hasOwn(stubs, request)
      ) {
        return stubs[request];
      }
      return originalLoad.call(modules, request, parent, isMain);
    },
  );
  const api = load("./email.ts") as typeof import("./email");
  stub.mock.restore();

  const email = {
    from: "sender@example.invalid",
    to: "recipient@example.invalid",
    subject: "Transport test",
    react: createElement("p", null, "Test message"),
    userId: "test-recipient",
  };
  const attempts: number[] = [];
  const commands: SendEmailCommand[] = [];
  const send = t.mock.method(
    SESv2Client.prototype,
    "send",
    async function (this: SESv2Client, command: SendEmailCommand) {
      assert.ok(command instanceof SendEmailCommand);
      commands.push(command);
      attempts.push(await this.config.maxAttempts());
      return { MessageId: "test-message-id" };
    },
  );

  await t.test(
    "acknowledged single-attempt delivery and legacy return value",
    async () => {
      assert.equal(await api.sendEmailOnce(email), "accepted");
      assert.deepEqual(attempts, [1]);
      assert.equal(await api.sendEmail(email), undefined);
      assert.equal(send.mock.callCount(), 2);
      assert.deepEqual(
        commands.map((c) => c.input.Destination?.ToAddresses),
        [[email.to], [email.to]],
      );
    },
  );

  await t.test(
    "suppresses paused addresses and stale jobs for a known user",
    async () => {
      send.mock.resetCalls();
      logged.length = 0;
      for (const to of [
        member.email.toUpperCase(),
        member.personalEmail,
        member.eventInviteEmail,
      ]) {
        assert.equal(
          await api.sendEmail({ ...email, to, userId: undefined }),
          "paused",
        );
      }
      assert.equal(
        await api.sendEmailOnce({ ...email, userId: member.id }),
        "skipped",
      );
      assert.equal(send.mock.callCount(), 0);
      assert.deepEqual(logged, []);
    },
  );

  await t.test(
    "only eligible recipients reach SES and the audit log, even with attachments",
    async () => {
      const mixed = {
        ...email,
        userId: undefined,
        to: [member.email, email.to, member.personalEmail],
      };
      await api.sendEmail(mixed);
      assert.deepEqual(commands.at(-1)?.input.Destination?.ToAddresses, [
        email.to,
      ]);
      await api.sendEmailOnce({
        ...mixed,
        attachments: [
          {
            filename: "example.txt",
            content: Buffer.from("example"),
            contentType: "text/plain",
          },
        ],
      });
      const raw = Buffer.from(
        commands.at(-1)?.input.Content?.Raw?.Data ?? [],
      ).toString();
      assert.match(raw, /To: recipient@example.invalid/);
      assert.doesNotMatch(raw, /member@|private@/);
      assert.deepEqual(logged, [email.to, email.to]);
    },
  );

  await t.test(
    "fails closed if status cannot be checked and resumes without a cache",
    async () => {
      send.mock.resetCalls();
      lookupFails = true;
      await assert.rejects(api.sendEmail(email), EmailRecipientLookupError);
      await assert.rejects(api.sendEmailOnce(email), EmailRecipientLookupError);
      assert.equal(send.mock.callCount(), 0);
      lookupFails = false;
      member.participationPausedAt = null;
      assert.equal(
        await api.sendEmailOnce({
          ...email,
          userId: member.id,
          to: member.personalEmail,
        }),
        "accepted",
      );
      assert.equal(send.mock.callCount(), 1);
    },
  );

  await t.test("disabled delivery never calls SES", async () => {
    env.DISABLE_EMAIL = true;
    send.mock.resetCalls();
    assert.equal(await api.sendEmailOnce(email), "disabled");
    assert.equal(await api.sendEmail(email), undefined);
    assert.equal(send.mock.callCount(), 0);
  });
});

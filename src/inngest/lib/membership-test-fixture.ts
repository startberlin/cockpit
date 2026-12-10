import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import type { TestContext } from "node:test";
import type { ReactElement } from "react";
import { render } from "react-email";
import type { User } from "@/db/schema/auth";

export const connectionString =
  process.env.MEMBERSHIP_PROPOSAL_TEST_DATABASE_URL;

export function setupMembershipTest(t: TestContext) {
  assert.ok(connectionString);
  const url = new URL(connectionString);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.match(url.pathname, /^\/start_cockpit_proposals_qa_\d+$/);
  for (const [key, value] of url.searchParams) {
    assert.ok(
      key === "host" && isAbsolute(value) && !value.includes(","),
      "expected a local PostgreSQL socket",
    );
  }
  Object.assign(process.env, {
    DATABASE_URL: connectionString,
    ENABLE_DEV_LOGIN: "true",
    DISABLE_EMAIL: "true",
    DISABLE_GOOGLE_WORKSPACE: "true",
    DISABLE_SLACK: "true",
    BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
    AWS_REGION: "eu-central-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    AWS_SES_SNS_TOPIC_ARN: "test",
    NEXT_PUBLIC_COCKPIT_URL: "https://cockpit.example.invalid",
  });

  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const originalLoad = modules._load;
  const messages: { to: string; subject: string; html: string }[] = [];
  const session: { user?: User; impersonatedBy: string | null } = {
    impersonatedBy: null,
  };
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "next/server": { after: () => {} },
    "@/db/user": {
      getCurrentUser: () => session.user,
      getCurrentSession: () =>
        session.user
          ? {
              user: session.user,
              session: { impersonatedBy: session.impersonatedBy },
            }
          : null,
    },
    "@/lib/email": {
      sendEmail: async (mail: {
        to: string;
        subject: string;
        react: ReactElement;
      }) => {
        messages.push({
          to: mail.to,
          subject: mail.subject,
          html: await render(mail.react),
        });
      },
    },
    "@/lib/legal-documents/drive-archive": {},
  };
  t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, isMain: boolean) =>
      Object.hasOwn(stubs, request)
        ? stubs[request]
        : originalLoad.call(modules, request, parent, isMain),
  );
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected external request");
  });

  const db = (load("@/db") as typeof import("@/db")).default;
  return { load, db, session, messages, stubs };
}

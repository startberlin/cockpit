import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

test("registers the submission email worker and continues only outstanding work", async (t) => {
  const load = createRequire(import.meta.url);
  const modules = load("node:module") as {
    _load(request: string, parent: NodeModule, isMain: boolean): unknown;
  };
  const originalLoad = modules._load;
  // Inspect the SDK registration without initializing the database or SES.
  const nextActionAt = t.mock.fn(
    async (_scope?: "all" | "unlocked"): Promise<number | null> => null,
  );
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "@/db": {},
    "@/emails/jobboard/submission-received": {},
    "@/env": { env: {} },
    "@/lib/email": {},
    "../db/email-queue": { createJobboardEmailQueue: () => ({ nextActionAt }) },
  };
  t.mock.method(
    modules,
    "_load",
    (request: string, parent: NodeModule, isMain: boolean) =>
      Object.hasOwn(stubs, request)
        ? stubs[request]
        : originalLoad.call(modules, request, parent, isMain),
  );
  const path = load.resolve("./submission-emails.ts");
  const { inngest } = load("@/lib/inngest") as typeof import("@/lib/inngest");
  const register = t.mock.method(inngest, "createFunction");
  const originalEnv = process.env.VERCEL_ENV;
  t.after(() => {
    delete load.cache[path];
    if (originalEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalEnv;
  });
  const events = [
    { event: "jobboard/submission.received" },
    { event: "jobboard/submission-emails.due" },
  ];
  for (const env of ["preview", "development", "production"]) {
    process.env.VERCEL_ENV = env;
    delete load.cache[path];
    const { jobboardSubmissionEmails } = load(
      path,
    ) as typeof import("./submission-emails");
    const expected =
      env === "production"
        ? [...events, { cron: "TZ=Europe/Berlin 15 6 * * *" }]
        : events;
    assert.deepEqual(jobboardSubmissionEmails.opts.triggers, expected, env);
  }

  // Replay the completed delivery step, as Inngest does when resuming a run.
  const now = Date.UTC(2026, 11, 10, 12, 30);
  t.mock.method(Date, "now", () => now);
  for (const { due, accepted, throttled, exhausted, wakeAt } of [
    { due: null, accepted: 0, throttled: 0, exhausted: 0, wakeAt: null },
    { due: now, accepted: 1, throttled: 0, exhausted: 0, wakeAt: now + 1000 },
    { due: now, accepted: 0, throttled: 1, exhausted: 0, wakeAt: now + 61_000 },
    { due: now, accepted: 0, throttled: 0, exhausted: 1, wakeAt: now + 61_000 },
    {
      due: now + 5000,
      accepted: 0,
      throttled: 0,
      exhausted: 0,
      wakeAt: now + 6000,
    },
    {
      due: now - 60 * 60_000,
      accepted: 0,
      throttled: 0,
      exhausted: 0,
      wakeAt: now + 901_000,
    },
  ]) {
    const totals = { accepted, throttled, exhausted };
    const sendEvent = t.mock.fn(async (_id: string, _event: unknown) => ({
      ids: [],
    }));
    const step = {
      run: (id: string, execute: () => Promise<unknown>) =>
        id === "deliver-committed-submissions"
          ? Promise.resolve(totals)
          : execute(),
      sendEvent,
    };
    nextActionAt.mock.mockImplementation(async (scope) =>
      scope === "unlocked" ? null : due,
    );
    const handler = register.mock.calls[0].arguments[1] as unknown as (ctx: {
      step: typeof step;
    }) => Promise<unknown>;
    assert.deepEqual(await handler({ step }), totals);
    const sent = sendEvent.mock.calls.map((call) => call.arguments[1]);
    assert.deepEqual(
      sent,
      wakeAt === null
        ? []
        : [
            {
              id: `jobboard-mail-due-${wakeAt}`,
              name: "jobboard/submission-emails.due",
              data: {},
              ts: wakeAt,
            },
          ],
    );
  }
});

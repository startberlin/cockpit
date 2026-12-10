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
  const nextWakeAt = t.mock.fn(
    async (_delay: number): Promise<number | null> => null,
  );
  const stubs: Record<string, unknown> = {
    "server-only": {},
    "@/db": {},
    "@/emails/jobboard/submission-received": {},
    "@/env": { env: {} },
    "@/lib/email": {},
    "../db/email-queue": { createJobboardEmailQueue: () => ({ nextWakeAt }) },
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
  const due = Date.UTC(2026, 11, 10, 12, 31);
  for (const { wakeAt, throttled, exhausted, delay } of [
    { wakeAt: null, throttled: 0, exhausted: 0, delay: 0 },
    { wakeAt: due, throttled: 0, exhausted: 0, delay: 0 },
    { wakeAt: due, throttled: 1, exhausted: 0, delay: 60 },
    { wakeAt: due, throttled: 0, exhausted: 1, delay: 60 },
  ]) {
    const totals = { accepted: 1, throttled, exhausted };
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
    nextWakeAt.mock.mockImplementation(async () => wakeAt);
    const handler = register.mock.calls[0].arguments[1] as unknown as (ctx: {
      step: typeof step;
    }) => Promise<unknown>;
    assert.deepEqual(await handler({ step }), totals);
    assert.deepEqual(nextWakeAt.mock.calls.at(-1)?.arguments, [delay]);
    const sent = sendEvent.mock.calls.map((call) => call.arguments[1]);
    assert.deepEqual(
      sent,
      wakeAt === null
        ? []
        : [
            {
              id: `jobboard-mail-due-${due}`,
              name: "jobboard/submission-emails.due",
              data: {},
              ts: due,
            },
          ],
    );
  }
});

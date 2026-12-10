import assert from "node:assert/strict";
import { test } from "node:test";
import { eq, inArray, or } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "@/db/schema/auth";
import {
  connectionString,
  setupMembershipTest,
} from "./lib/membership-test-fixture";

type TestEvent = { id?: string; name: string; data: Record<string, unknown> };
type Wait = (name: string) => Promise<{ data: Record<string, unknown> } | null>;
type Step = {
  run: (name: string, work: () => Promise<unknown>) => Promise<unknown>;
  waitForEvent: Wait;
  sendEvent: (id: string, event: TestEvent) => Promise<void>;
  sleep: () => Promise<void>;
};
type Handler = (ctx: {
  event: TestEvent;
  runId: string;
  step: Step;
}) => Promise<unknown>;

test("admission and effective departure share the current tenure", {
  skip: !connectionString,
  timeout: 30000,
}, async (t) => {
  const { db, session, load, messages, stubs } = setupMembershipTest(t);
  const {
    user,
    userAccessGrant,
    legalMembership,
    auditLog,
    membershipApplication,
    membershipTransitionRequest,
  } = load("@/db/schema") as typeof import("@/db/schema");
  const { newId } = load("@/lib/id") as typeof import("@/lib/id");
  const { events, inngest } = load(
    "@/lib/inngest",
  ) as typeof import("@/lib/inngest");
  const actions = "@/app/(authenticated)/(app)/(default)";
  const { submitApplicationAction: submit } = load(
    `${actions}/membership/application/[step]/submit-application-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/application/[step]/submit-application-action");
  const { boardKickAction: remove } = load(
    `${actions}/admin/people/[id]/board-kick-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/admin/people/[id]/board-kick-action");
  const { requestTransitionAction: requestTransition } = load(
    `${actions}/membership/request-transition-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/request-transition-action");
  const { retractTransitionAction: withdraw } = load(
    `${actions}/membership/retract-transition-action`,
  ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/retract-transition-action");

  const ids: string[] = [];
  t.after(async () => {
    try {
      await db
        .delete(auditLog)
        .where(
          or(inArray(auditLog.actorId, ids), inArray(auditLog.subjectId, ids)),
        );
      await db
        .delete(membershipApplication)
        .where(inArray(membershipApplication.subjectUserId, ids));
      await db
        .delete(legalMembership)
        .where(inArray(legalMembership.userId, ids));
      await db
        .delete(membershipTransitionRequest)
        .where(inArray(membershipTransitionRequest.userId, ids));
      await db.delete(user).where(inArray(user.id, ids));
    } finally {
      await db.$client.end();
    }
  });

  async function person(status: User["status"]) {
    const id = newId("user");
    ids.push(id);
    const [row] = await db
      .insert(user)
      .values({
        id,
        firstName: "Membership",
        lastName: "Fixture",
        name: "Membership Fixture",
        status,
        email: `${id}@example.invalid`,
        personalEmail: "fixture@example.invalid",
        phone: "+12025550123",
        birthDate: "2000-01-15",
        eventEmailPreference: "start_email",
      })
      .returning();
    return row;
  }
  async function approvedAdmission(subject: User) {
    const id = newId("legalMembership");
    await db.insert(legalMembership).values({
      id,
      userId: subject.id,
      status: "admission_pending",
      boardResolutionHash: "fixture-resolution",
      boardVotes: ["fixture-one", "fixture-two"].map((voterUserId) => ({
        voterUserId,
        value: "yes" as const,
        castAt: new Date().toISOString(),
        displayedResolutionHash: "fixture-resolution",
      })),
    });
    await db.insert(membershipApplication).values({
      id: newId("membershipApplication"),
      legalMembershipId: id,
      subjectUserId: subject.id,
      street: "1 Example Street",
      city: "Berlin",
      zip: "10115",
      country: "DE",
      birthDate: "2000-01-15",
      declarations: {
        naturalPerson: true,
        legalCapacity: true,
        supportsPurpose: true,
        acceptsBylaws: true,
        acceptsFinancialRegulations: true,
        acknowledgesFee: true,
      },
    });
    return id;
  }
  type ArchiveApplication =
    typeof import("./lib/archive-application-pdf").archiveMembershipApplicationPdf;
  let archiveApplication: ArchiveApplication = async () => {
    throw new Error("Unexpected test archive");
  };
  stubs["./lib/archive-application-pdf"] = {
    archiveMembershipApplicationPdf: (
      input: Parameters<ArchiveApplication>[0],
    ) => archiveApplication(input),
  };
  const downloadedFiles: string[] = [];
  stubs["@/lib/legal-documents/drive-archive"] = {
    downloadArchivedDocument: async (id: string) => {
      downloadedFiles.push(id);
      return Buffer.from("synthetic archived document");
    },
  };
  const register = t.mock.method(inngest, "createFunction");
  function handler(moduleName: string): Handler {
    load(`@/inngest/${moduleName}`);
    const args = register.mock.calls.at(-1)?.arguments;
    assert.ok(args);
    return args[1] as unknown as Handler;
  }
  const admission = handler("membership-admission-workflow");
  const cancellation = handler("membership-cancellation-workflow");
  const transition = handler("membership-transition-workflow");
  const reconfirmationReminder = handler("reconfirmation-reminder-workflow");
  const reconfirm = handler("membership-reconfirmation-workflow");
  const reconfirmationOptions = register.mock.calls.at(-1)?.arguments[0];
  assert.ok(reconfirmationOptions);
  const deliveredSubmissions: string[] = [];
  let onSubmitEvent: (() => Promise<void>) | undefined;
  t.mock.method(
    inngest,
    "send",
    async (evt: Parameters<typeof inngest.send>[0]) => {
      if (
        !Array.isArray(evt) &&
        evt &&
        (evt.name === events.applicationSubmitted.name ||
          evt.name === events.reconfirmationSubmitted.name)
      ) {
        if (evt.id) deliveredSubmissions.push(evt.id);
        await onSubmitEvent?.();
      }
      return { ids: ["fixture"] };
    },
  );
  const emitted: TestEvent[] = [];
  const step: Step = {
    run: async (name, work) => {
      if (name.startsWith("archive-")) return { driveFileId: null };
      if (
        [
          "suspend-google-account",
          "hard-delete-google-account",
          "generate-and-archive-pdf",
        ].includes(name)
      )
        return;
      return work();
    },
    waitForEvent: async (name) => {
      throw new Error(`Unexpected wait ${name}`);
    },
    sendEvent: async (_id, event) => {
      emitted.push(event);
    },
    sleep: async () => {},
  };
  const tenure = (id: string) =>
    db.query.legalMembership.findFirst({ where: eq(legalMembership.id, id) });
  const profile = (id: string) =>
    db.query.user.findFirst({ where: eq(user.id, id) });
  const hasEnded = (id: string) =>
    emitted.some(
      (e) =>
        e.name === events.membershipTenureEnded.name &&
        e.data.legalMembershipId === id,
    );
  const officer = await person("member");
  await db
    .insert(userAccessGrant)
    .values({ userId: officer.id, grant: "super_admin" });

  await t.test(
    "board removal during processing survives a late activation and ambiguous submission delivery",
    async () => {
      const subject = await person("supporting_alumni");
      const id = await approvedAdmission(subject);
      const received = Promise.withResolvers<void>();
      const failAcknowledgement = Promise.withResolvers<void>();
      let pendingSubmit: ReturnType<typeof submit> | undefined;
      onSubmitEvent = async () => {
        received.resolve();
        await failAcknowledgement.promise;
        throw new Error("Ambiguous delivery");
      };
      let removed = false;
      try {
        const result = await admission({
          event: {
            name: events.admissionWorkflowStarted.name,
            data: { subjectUserId: subject.id, legalMembershipId: id },
          },
          runId: "board-removal-fixture",
          step: {
            ...step,
            waitForEvent: async () => {
              session.user = subject;
              pendingSubmit = submit({ legalMembershipId: id });
              await Promise.race([
                received.promise,
                pendingSubmit.then(() => {
                  throw new Error("Submission did not dispatch");
                }),
              ]);
              return { data: { legalMembershipId: id } };
            },
            run: async (name, work) => {
              if (name === "archive-board-resolution") {
                assert.equal((await tenure(id))?.status, "processing");
                assert.equal(
                  (await profile(subject.id))?.legalMembershipState,
                  "active_member",
                );
                session.user = officer;
                const requestId = (await remove({ targetUserId: subject.id }))
                  .data?.requestId;
                assert.ok(requestId);
                await cancellation({
                  event: {
                    name: events.cancellationRequested.name,
                    data: {
                      userId: subject.id,
                      transitionRequestId: requestId,
                      requiresAcknowledgement: false,
                      reason: "removed_by_board",
                    },
                  },
                  runId: "effective-board-removal",
                  step: {
                    ...step,
                    run: async (name, work) => {
                      const result = await step.run(name, work);
                      if (name === "execute-cancellation-transaction") {
                        assert.deepEqual(await work(), result);
                      }
                      return result;
                    },
                  },
                });
                assert.ok(hasEnded(id));
                failAcknowledgement.resolve();
                assert.ok((await pendingSubmit)?.data?.success);
                removed = true;
              }
              return step.run(name, work);
            },
          },
        });
        assert.deepEqual(result, { outcome: "closed", legalMembershipId: id });
        assert.ok(removed);
        const ended = await tenure(id);
        assert.equal(ended?.status, "cancelled");
        assert.ok(ended.endedAt);
        assert.equal(
          (await profile(subject.id))?.legalMembershipState,
          "former_member",
        );
        const signed = await db.query.membershipApplication.findFirst({
          where: eq(membershipApplication.legalMembershipId, id),
        });
        assert.equal(signed?.status, "submitted");
        assert.ok(
          signed.submittedAt &&
            signed.feeTextVersion &&
            signed.applicationVersion,
        );
      } finally {
        failAcknowledgement.resolve();
        onSubmitEvent = undefined;
      }
    },
  );

  await t.test(
    "a withdrawn alumni departure leaves the running admission able to finish",
    async () => {
      const subject = await person("supporting_alumni");
      const id = await approvedAdmission(subject);
      const result = await admission({
        event: {
          name: events.admissionWorkflowStarted.name,
          data: { subjectUserId: subject.id, legalMembershipId: id },
        },
        runId: "withdrawn-exit-admission",
        step: {
          ...step,
          waitForEvent: async () => {
            session.user = subject;
            const requestId = (
              await requestTransition({
                type: "alumni_request",
                keepPersonalEmail: false,
              })
            ).data?.requestId;
            assert.ok(requestId);
            await transition({
              event: {
                name: events.transitionRequested.name,
                data: {
                  userId: subject.id,
                  transitionRequestId: requestId,
                  type: "alumni_request",
                  keepPersonalEmail: false,
                },
              },
              runId: "withdrawn-alumni-exit",
              step: {
                ...step,
                waitForEvent: async () => {
                  const withdrawn = await withdraw({ requestId });
                  assert.equal(withdrawn.serverError, undefined);
                  const request =
                    await db.query.membershipTransitionRequest.findFirst({
                      where: eq(membershipTransitionRequest.id, requestId),
                    });
                  assert.equal(request?.status, "retracted");
                  return { data: { acknowledgedByUserId: officer.id } }; // A late wake after withdrawal.
                },
              },
            });
            assert.ok(!hasEnded(id));
            assert.equal((await tenure(id))?.status, "application_pending");
            assert.ok((await submit({ legalMembershipId: id })).data?.success);
            return { data: { legalMembershipId: id } };
          },
        },
      });
      assert.deepEqual(result, { outcome: "activated", legalMembershipId: id });
      assert.equal((await profile(subject.id))?.status, "supporting_alumni");
    },
  );

  for (const phase of ["admission_pending", "processing"] as const) {
    await t.test(
      `an effective alumni exit closes a ${phase} tenure opened after its initial snapshot`,
      async () => {
        const subject = await person("supporting_alumni");
        session.user = subject;
        const requestId = (
          await requestTransition({
            type: "alumni_request",
            keepPersonalEmail: false,
          })
        ).data?.requestId;
        assert.ok(requestId);
        const id = newId("legalMembership");
        await transition({
          event: {
            name: events.transitionRequested.name,
            data: {
              userId: subject.id,
              transitionRequestId: requestId,
              type: "alumni_request",
              keepPersonalEmail: false,
            },
          },
          runId: "effective-alumni-exit",
          step: {
            ...step,
            waitForEvent: async () => {
              await db.insert(legalMembership).values({
                id,
                userId: subject.id,
                status: phase,
              });
              if (phase === "processing")
                await db.insert(membershipApplication).values({
                  id: newId("membershipApplication"),
                  legalMembershipId: id,
                  subjectUserId: subject.id,
                  status: "submitted",
                  submittedAt: new Date(),
                });
              return { data: { acknowledgedByUserId: officer.id } };
            },
          },
        });
        assert.ok(hasEnded(id));
        assert.equal((await tenure(id))?.status, "cancelled");
        const departed = await profile(subject.id);
        assert.equal(departed?.status, "alumni");
        assert.equal(
          departed.legalMembershipState,
          phase === "processing" ? "former_member" : "not_member",
        );
        const notice = messages.findLast(
          (mail) => mail.to === subject.personalEmail,
        );
        assert.equal(
          notice?.subject,
          phase === "processing"
            ? "Your START Berlin membership has ended"
            : "Your START Berlin account has been closed",
        );
      },
    );
  }
  await t.test(
    "a resigned member can withdraw before the cancellation transaction wins",
    async () => {
      const subject = await person("member");
      const id = newId("legalMembership");
      await db
        .insert(legalMembership)
        .values({ id, userId: subject.id, status: "active" });
      await db
        .update(user)
        .set({ legalMembershipState: "active_member" })
        .where(eq(user.id, subject.id));
      session.user = subject;
      const { cancelMembershipAction } = load(
        `${actions}/membership/cancel/cancel-action`,
      ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/cancel/cancel-action");
      const { retractCancellationAction } = load(
        `${actions}/membership/retract-cancellation-action`,
      ) as typeof import("@/app/(authenticated)/(app)/(default)/membership/retract-cancellation-action");
      const requestId = (await cancelMembershipAction({})).data?.requestId;
      assert.ok(requestId);
      await cancellation({
        event: {
          name: events.cancellationRequested.name,
          data: {
            userId: subject.id,
            transitionRequestId: requestId,
            requiresAcknowledgement: true,
            reason: "resigned",
          },
        },
        runId: "withdrawn-resignation",
        step: {
          ...step,
          waitForEvent: async () => {
            assert.equal(
              (await retractCancellationAction({ requestId })).serverError,
              undefined,
            );
            return { data: { acknowledgedByUserId: officer.id } };
          },
        },
      });
      assert.ok(!hasEnded(id));
      assert.equal((await tenure(id))?.status, "active");
      assert.equal(
        (await profile(subject.id))?.legalMembershipState,
        "active_member",
      );
    },
  );
  await t.test(
    "the reconfirmation reminder redelivers the saved signature under the same event ID",
    async () => {
      const subject = await person("supporting_alumni");
      const id = await approvedAdmission(subject);
      await db
        .update(legalMembership)
        .set({
          status: "membership_reconfirmation_pending",
          boardResolutionHash: null,
          boardVotes: null,
        })
        .where(eq(legalMembership.id, id));
      session.user = subject;
      const pendingConfirmation = {
        event: {
          name: events.reconfirmationPending.name,
          data: { legalMembershipId: id, userId: subject.id },
        },
        runId: "recover-reconfirmation",
        step: {
          ...step,
          waitForEvent: async () => ({ data: { legalMembershipId: id } }),
        },
      };
      await reconfirmationReminder(pendingConfirmation);
      const notice = messages.at(-1);
      assert.match(
        notice?.html ?? "",
        /membership details are due for confirmation in START Cockpit/,
      );
      assert.doesNotMatch(notice?.html ?? "", /the board invited you to apply/);
      onSubmitEvent = async () => {
        throw new Error("Uncertain reconfirmation dispatch");
      };
      try {
        assert.match(
          (await submit({ legalMembershipId: id })).validationErrors
            ?.legalMembershipId?._errors?.[0] ?? "",
          /signed application is saved/,
        );
      } finally {
        onSubmitEvent = undefined;
      }
      const before = messages.length;
      await reconfirmationReminder(pendingConfirmation);
      assert.equal(messages.length, before);
      assert.deepEqual(
        deliveredSubmissions.slice(-2),
        Array(2).fill(`membership-submission-${id}`),
      );
      assert.equal((await tenure(id))?.status, "processing");
    },
  );
  await t.test(
    "after the 90-day reminders expire a signed confirmation can be retried from a fresh My membership page",
    async () => {
      const subject = await person("supporting_alumni");
      const id = await approvedAdmission(subject);
      const started = new Date(Date.now() - 100 * 86400000);
      await db
        .update(legalMembership)
        .set({
          startedAt: started,
          status: "membership_reconfirmation_pending",
          boardResolutionHash: null,
          boardVotes: null,
        })
        .where(eq(legalMembership.id, id));
      // A newer historical record must not hide this older live tenure on reload.
      await db.insert(legalMembership).values({
        id: newId("legalMembership"),
        userId: subject.id,
        status: "manual_followup",
      });
      session.user = subject;
      const waits: string[] = [];
      assert.equal(
        await reconfirmationReminder({
          event: {
            name: events.reconfirmationPending.name,
            data: { userId: subject.id, legalMembershipId: id },
          },
          runId: "expired-reconfirmation-reminders",
          step: {
            ...step,
            waitForEvent: async (name) => {
              waits.push(name);
              return null;
            },
          },
        }),
        null,
      );
      assert.equal(waits.at(-1), "wait-reconfirmation-84d");
      assert.equal(waits.length, 13);
      const sendsBefore = deliveredSubmissions.length;
      onSubmitEvent = async () => {
        throw new Error("Uncertain late submission");
      };
      try {
        assert.match(
          (await submit({ legalMembershipId: id })).validationErrors
            ?.legalMembershipId?._errors?.[0] ?? "",
          /signed application is saved/,
        );
      } finally {
        onSubmitEvent = undefined;
      }
      const signed = () =>
        db.query.membershipApplication.findFirst({
          where: eq(membershipApplication.legalMembershipId, id),
        });
      const signature = await signed();
      assert.equal(signature?.status, "submitted");

      const nav = load("next/navigation");
      stubs["next/navigation"] = {
        ...nav,
        useRouter: () => ({ refresh() {} }),
      };
      // Run the real action passed to the button without mounting a browser router.
      stubs["next-safe-action/hooks"] = {
        useAction: (action: typeof submit) => ({
          isPending: false,
          execute: action,
        }),
      };
      const membership = `${actions}/membership`;
      const reviewPage = load(`${membership}/application/[step]/page`).default;
      await assert.rejects(
        reviewPage({ params: Promise.resolve({ step: "review" }) }),
        /NEXT_REDIRECT/,
      );
      const home = load(`${membership}/page`).default;
      const { QueryClient, QueryClientProvider } = load(
        "@tanstack/react-query",
      ) as typeof import("@tanstack/react-query");
      async function reloadHero() {
        const page = await home();
        const content = await page.type(page.props);
        const hero = content.props.children[0].props.children[0];
        assert.equal(hero.props.legalMembershipStatus, "processing");
        return hero as ReactElement<{
          confirmationRetry?: ReactElement<{ legalMembershipId: string }>;
        }>;
      }

      session.impersonatedBy = officer.id;
      assert.ok(!(await reloadHero()).props.confirmationRetry);
      session.impersonatedBy = null;
      const hero = await reloadHero();
      const html = renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, hero),
      );
      assert.match(html, /Your membership confirmation is saved/);
      assert.match(html, />Retry confirmation</);
      const button = hero.props.confirmationRetry;
      assert.ok(button && typeof button.type === "function");
      const component = button.type as (props: {
        legalMembershipId: string;
      }) => ReactElement<{ onClick: () => ReturnType<typeof submit> }>;
      assert.ok((await component(button.props).props.onClick()).data?.success);
      assert.deepEqual(
        deliveredSubmissions.slice(sendsBefore),
        Array(2).fill(`membership-submission-${id}`),
      );
      assert.deepEqual(await signed(), signature);
      const event = {
        name: events.reconfirmationSubmitted.name,
        data: { userId: subject.id, legalMembershipId: id },
      };
      await reconfirm({
        event,
        runId: "late-worker",
        step: {
          ...step,
          run: async (name, work) => {
            if (name === "archive-membership-application") {
              assert.equal((await tenure(id))?.inngestRunId, "late-worker");
              assert.ok(!(await reloadHero()).props.confirmationRetry);
              assert.deepEqual(
                await reconfirm({ event, runId: "duplicate-worker", step }),
                { outcome: "closed", legalMembershipId: id },
              );
            }
            return step.run(name, work);
          },
        },
      });
      assert.equal((await tenure(id))?.status, "active");
    },
  );
  await t.test(
    "terminal archive failure releases only its own run so the same signed confirmation can finish",
    async () => {
      const subject = await person("supporting_alumni");
      const id = await approvedAdmission(subject);
      await db
        .update(legalMembership)
        .set({
          status: "membership_reconfirmation_pending",
          boardResolutionHash: null,
          boardVotes: null,
        })
        .where(eq(legalMembership.id, id));
      session.user = subject;
      const sendsBefore = deliveredSubmissions.length;
      assert.ok((await submit({ legalMembershipId: id })).data?.success);
      const signed = () =>
        db.query.membershipApplication.findFirst({
          where: eq(membershipApplication.legalMembershipId, id),
        });
      const signature = await signed();
      assert.equal(signature?.status, "submitted");
      const event: TestEvent = {
        id: deliveredSubmissions.at(-1),
        name: events.reconfirmationSubmitted.name,
        data: { userId: subject.id, legalMembershipId: id },
      };
      const firstRun = "failed-archive-run";
      const nextRun = "replayed-archive-run";
      const archiveError = new Error("Synthetic archive unavailable");
      const failureHandler = reconfirmationOptions.onFailure;
      assert.ok(failureHandler);
      assert.equal(reconfirmationOptions.idempotency, "event.id");
      async function terminalFailure(failedRunId: string) {
        const terminal = failureHandler as unknown as (ctx: {
          event: TestEvent;
          runId: string;
          step: Step;
          error: Error;
        }) => Promise<unknown>;
        await terminal({
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "start-cockpit-membership-reconfirmation-workflow",
              run_id: failedRunId,
              event,
              error: { name: archiveError.name, message: archiveError.message },
            },
          },
          runId: "separate-failure-handler-run",
          step,
          error: archiveError,
        });
      }
      const { getReconfirmationDeliveryState } = load(
        "@/db/membership",
      ) as typeof import("@/db/membership");
      const delivery = () => getReconfirmationDeliveryState(subject.id, id);
      let attempts = 0;
      let archiveHealthy = false;
      const fileId = "fixture-archived-confirmation";
      archiveApplication = async (input) => {
        attempts++;
        assert.equal(input.applicationId, signature.id);
        assert.equal(
          input.submittedAt.toISOString(),
          signature.submittedAt?.toISOString(),
        );
        assert.equal(input.applicationVersion, signature.applicationVersion);
        assert.equal(input.feeTextVersion, signature.feeTextVersion);
        if (!archiveHealthy) throw archiveError;
        return { driveFileId: fileId };
      };
      const completed = new Map<string, unknown>();
      const failingSteps: Step = {
        ...step,
        run: async (name, work) => {
          if (name === "archive-membership-application") return work();
          if (completed.has(name)) return completed.get(name);
          const result = await step.run(name, work);
          completed.set(name, result);
          return result;
        },
      };
      const maxAttempts = 1 + (reconfirmationOptions.retries ?? 4);
      for (let i = 0; i < maxAttempts; i++) {
        await assert.rejects(
          reconfirm({ event, runId: firstRun, step: failingSteps }),
          archiveError,
        );
        assert.equal((await tenure(id))?.inngestRunId, firstRun);
        assert.equal(await delivery(), null);
      }
      assert.equal(attempts, maxAttempts);
      assert.deepEqual(
        await reconfirm({ event, runId: "concurrent-before-failure", step }),
        { outcome: "closed", legalMembershipId: id },
      );

      await terminalFailure(firstRun);
      await terminalFailure(firstRun);
      assert.equal((await tenure(id))?.status, "processing");
      assert.equal((await tenure(id))?.inngestRunId, null);
      assert.equal(await delivery(), "awaiting_dispatch");
      assert.deepEqual(await reconfirm({ event, runId: firstRun, step }), {
        outcome: "closed",
        legalMembershipId: id,
      });
      assert.ok((await submit({ legalMembershipId: id })).data?.success);
      assert.ok((await submit({ legalMembershipId: id })).data?.success);
      const dispatchId = `membership-submission-${id}`;
      assert.deepEqual(deliveredSubmissions.slice(sendsBefore), [
        dispatchId,
        `${dispatchId}-retry-1`,
        `${dispatchId}-retry-1`,
      ]);

      archiveHealthy = true;
      const replay = { ...event, id: deliveredSubmissions.at(-1) };
      const result = await reconfirm({
        event: replay,
        runId: nextRun,
        step: {
          ...step,
          run: async (name, work) => {
            if (name === "archive-membership-application") {
              await terminalFailure(firstRun); // Late delivery must respect the new owner.
              assert.equal((await tenure(id))?.inngestRunId, nextRun);
              assert.equal(await delivery(), null);
              assert.deepEqual(
                await reconfirm({
                  event: replay,
                  runId: "concurrent-replay",
                  step,
                }),
                { outcome: "closed", legalMembershipId: id },
              );
              // A stale runner with a cached first step still cannot activate over the current owner.
              const stale = await reconfirm({
                event,
                runId: firstRun,
                step: {
                  ...step,
                  run: (stepName, runStep) =>
                    stepName === "load-subject-data"
                      ? Promise.resolve(completed.get(stepName))
                      : step.run(stepName, runStep),
                },
              });
              assert.deepEqual(stale, {
                outcome: "closed",
                legalMembershipId: id,
              });
              assert.equal((await tenure(id))?.status, "processing");
              return work();
            }
            return step.run(name, work);
          },
        },
      });
      assert.deepEqual(result, {
        outcome: "reconfirmed",
        legalMembershipId: id,
      });
      assert.deepEqual(await signed(), signature);
      assert.equal(attempts, maxAttempts + 1);
      assert.deepEqual(downloadedFiles, [fileId]);
      const payments = (load("@/db/schema") as typeof import("@/db/schema"))
        .membershipPayments;
      assert.equal(
        (
          await db
            .select({ id: payments.id })
            .from(payments)
            .where(eq(payments.userId, subject.id))
        ).length,
        1,
      );
      await terminalFailure(nextRun);
      assert.equal((await tenure(id))?.status, "active");
      assert.equal((await tenure(id))?.inngestRunId, nextRun);

      session.user = officer;
      const requestId = (await remove({ targetUserId: subject.id })).data
        ?.requestId;
      assert.ok(requestId);
      await cancellation({
        event: {
          name: events.cancellationRequested.name,
          data: {
            userId: subject.id,
            transitionRequestId: requestId,
            requiresAcknowledgement: false,
            reason: "removed_by_board",
          },
        },
        runId: "exit-after-replay",
        step,
      });
      await terminalFailure(nextRun);
      assert.equal((await tenure(id))?.status, "cancelled");
      assert.equal((await tenure(id))?.inngestRunId, nextRun);
      assert.equal(await delivery(), null);
      assert.deepEqual(
        await reconfirm({ event: replay, runId: "replay-after-exit", step }),
        { outcome: "closed", legalMembershipId: id },
      );
    },
  );
});

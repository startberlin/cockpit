import "server-only";

import { inngest } from "@/lib/inngest";
import { isResendConfigured } from "../lib/resend";
import { syncAudience } from "../lib/sync-audience";
import { audienceSyncCron, isAudienceSyncWeek } from "./audience-sync-schedule";

export const syncNewsletterAudienceCron = inngest.createFunction(
  {
    id: "newsletter-sync-audience-cron",
    name: "Sync newsletter audience from Resend",
    triggers: [{ cron: audienceSyncCron }],
    concurrency: { limit: 1 },
  },
  async ({ event, step }) => {
    // Ignore any already scheduled invocation from non-production.
    if (process.env.VERCEL_ENV !== "production") {
      return { skipped: "Audience sync is manual outside production" };
    }
    if (!isAudienceSyncWeek(event.ts)) return { skipped: "Off week" };
    if (!isResendConfigured()) return { skipped: "Resend is not configured" };
    return step.run("sync-audience", syncAudience);
  },
);

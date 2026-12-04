const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FIRST_SYNC_MONDAY = Date.UTC(2026, 11, 7);

export const audienceSyncCron = "TZ=Europe/Berlin 0 5 * * 1";

export function isAudienceSyncWeek(scheduledAt: number): boolean {
  // At 05:00 Berlin time, the scheduled UTC date is Monday in winter and summer.
  // Count from a fixed Monday so the cadence survives ISO week 53 and retries.
  const week = Math.floor((scheduledAt - FIRST_SYNC_MONDAY) / WEEK_MS);
  return week >= 0 && week % 2 === 0;
}

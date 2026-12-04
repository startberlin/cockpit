import assert from "node:assert/strict";
import { test } from "node:test";
import { isAudienceSyncWeek } from "./audience-sync-schedule";

test("runs on alternate Mondays across the year boundary", () => {
  for (const [date, expected] of [
    ["2026-11-30T04:00:00Z", false],
    ["2026-12-07T04:00:00Z", true],
    ["2026-12-14T04:00:00Z", false],
    ["2026-12-21T04:00:00Z", true],
    ["2026-12-28T04:00:00Z", false],
    ["2027-01-04T04:00:00Z", true],
  ] as const) {
    assert.equal(isAudienceSyncWeek(Date.parse(date)), expected, date);
  }
});

test("keeps the cadence across the Berlin daylight-saving transition", () => {
  assert.equal(isAudienceSyncWeek(Date.parse("2027-03-15T04:00:00Z")), true);
  assert.equal(isAudienceSyncWeek(Date.parse("2027-03-22T04:00:00Z")), false);
  assert.equal(isAudienceSyncWeek(Date.parse("2027-03-29T03:00:00Z")), true);
});

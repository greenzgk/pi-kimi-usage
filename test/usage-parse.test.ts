/**
 * Unit tests for the wire-format reader behind the public entry. The extension
 * behavior stays asserted through the fake-pi seam (footer-bar.test.ts); these
 * pin the full parse contract ({ summary, windows[], boosterCents? }) that the
 * footer only partially exercises and that the ticket 6-7 panel will consume.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUsagePayload, type UsageWindow } from "../src/kimi-usage.ts";

const fixtureNormal = JSON.parse(
  readFileSync(new URL("./fixtures/usages-normal.json", import.meta.url), "utf8"),
) as unknown;

describe("parseUsagePayload (spec reader contract)", () => {
  it("parses the normal payload fully", () => {
    const read = parseUsagePayload(fixtureNormal);
    expect(read).not.toBeNull();
    const usage = read!;

    // summary: flat {used,limit,resetTime}, no window -> default 1-week
    expect(usage.summary).toEqual<Partial<UsageWindow>>({
      name: "usage",
      duration: 1,
      unit: "week",
      used: 123456,
      limit: 1000000,
      remainingPercent: ((1000000 - 123456) / 1000000) * 100,
      resetAt: "2026-12-20T00:00:00Z",
    });

    // windows: both limit rows normalized
    expect(usage.windows.map((w) => [w.name, w.duration, w.unit])).toEqual([
      ["5h", 5, "hour"],
      ["week", 1, "week"],
    ]);
    expect(usage.windows[0]?.remainingPercent).toBe(85);
    expect(usage.windows[0]?.resetAt).toBe("2026-12-13T10:00:00Z");
    expect(usage.windows[1]?.remainingPercent).toBe(60);

    // booster: fixed-point /1e6 -> cents
    expect(usage.boosterCents).toBe(3);
  });

  it("returns null for payloads that are not objects", () => {
    expect(parseUsagePayload(null)).toBeNull();
    expect(parseUsagePayload([])).toBeNull();
    expect(parseUsagePayload("usage")).toBeNull();
    expect(parseUsagePayload(undefined)).toBeNull();
  });

  it("tolerates an empty object payload", () => {
    expect(parseUsagePayload({})).toEqual({ summary: null, windows: [] });
  });

  it("treats a summary row without a usable window as 1 week", () => {
    const read = parseUsagePayload({
      usage: { used: 1, limit: 2 },
    });
    expect(read?.summary).toMatchObject({ duration: 1, unit: "week", used: 1, limit: 2 });

    // a garbage window on the summary also falls back
    const fallback = parseUsagePayload({
      usage: { used: 1, limit: 2, window: { duration: 0, timeUnit: "TIME_UNIT_HOUR" } },
    });
    expect(fallback?.summary).toMatchObject({ duration: 1, unit: "week" });
  });

  it("folds whole-hour minute windows to hours and keeps odd ones", () => {
    const read = parseUsagePayload({
      limits: [
        {
          name: "5h",
          window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { used: 1, limit: 2 },
        },
        {
          name: "90m",
          window: { duration: 90, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { used: 1, limit: 2 },
        },
      ],
    });
    expect(read?.windows.map((w) => [w.name, w.duration, w.unit])).toEqual([
      ["5h", 5, "hour"],
      ["90m", 90, "minute"],
    ]);
  });

  it("coerces numeric strings and clamps negatives; limit<=0 reads as 0%", () => {
    const read = parseUsagePayload({
      limits: [
        {
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: "15", limit: "100" },
        },
        { window: { duration: 1, timeUnit: "TIME_UNIT_DAY" }, detail: { used: -5, limit: 10 } },
        { window: { duration: 2, timeUnit: "TIME_UNIT_DAY" }, detail: { used: 30, limit: 10 } },
        { window: { duration: 3, timeUnit: "TIME_UNIT_DAY" }, detail: { used: 5, limit: 0 } },
      ],
    });
    expect(read?.windows.map((w) => [w.used, w.limit, w.remainingPercent])).toEqual([
      [15, 100, 85],
      [0, 10, 100],
      [30, 10, 0],
      [5, 0, 0],
    ]);
  });

  it("drops rows missing both used and limit, and rows without a usable window", () => {
    const read = parseUsagePayload({
      limits: [
        {
          name: "ok",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 1, limit: 2 },
        },
        { name: "nodata", window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: {} },
        { name: "nowindow", detail: { used: 1, limit: 2 } },
        {
          name: "badunit",
          window: { duration: 5, timeUnit: "DECADE" },
          detail: { used: 1, limit: 2 },
        },
      ],
    });
    expect(read?.windows.map((w) => w.name)).toEqual(["ok"]);
  });

  it("keeps resetAt only when it is a string", () => {
    const read = parseUsagePayload({
      usage: { used: 1, limit: 2, resetTime: 12345 },
    });
    expect(read?.summary?.resetAt).toBeUndefined();
  });

  it("parses the booster wallet balance with reference quirks", () => {
    const wallet = (balance: Record<string, unknown>) =>
      parseUsagePayload({ boosterWallet: { balance } })?.boosterCents;

    expect(wallet({ type: "BOOSTER", amount: 10_000_000, amountLeft: 3_000_000 })).toBe(3);
    // sub-cent positive balances round up to 1 cent
    expect(wallet({ type: "BOOSTER", amount: 5_000_000, amountLeft: 500_000 })).toBe(1);
    // amountLeft missing -> 0
    expect(wallet({ type: "BOOSTER", amount: 5_000_000 })).toBe(0);
    // wrong type, missing/zero amount, or no wallet -> omitted
    expect(wallet({ type: "OTHER", amount: 5_000_000, amountLeft: 1_000_000 })).toBeUndefined();
    expect(wallet({ type: "BOOSTER", amount: 0, amountLeft: 1_000_000 })).toBeUndefined();
    expect(parseUsagePayload({ boosterWallet: {} })?.boosterCents).toBeUndefined();
    expect(parseUsagePayload({})?.boosterCents).toBeUndefined();
  });
});

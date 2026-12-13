/**
 * Ticket #7 at the public entry seam: panel details. Reset column (clock/date
 * forms and the 24h boundary), booster wallet line, mapped failure causes, and
 * the forced refresh behind /kimi-usage.
 *
 * Timezone (documented decision): the extension renders reset times with LOCAL
 * Date methods on the epoch instant - the user wall clock wins over whatever
 * zone the API stamps - so helpers.ts pins process.env.TZ to "UTC" and every
 * expected string here is host-independent. All timing flows through the
 * FakeClock epoch (CLOCK_START = 2026-12-13T00:00:00Z), never wall time.
 */
import { describe, expect, it } from "vitest";
import { CLOCK_START, makeFakePi } from "./fake-pi.ts";
import { activate, jsonResponse } from "./helpers.ts";

const TITLE = "Kimi usage";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An ISO stamp `offset` ms after the FakeClock epoch. */
function at(offset: number): string {
  return new Date(CLOCK_START + offset).toISOString();
}

/**
 * One panel row exactly as rendered: name padStart(width) -> " -> " -> 20-cell
 * bar -> " -> " -> percent padStart(4) -> optional " -> resets ..." column.
 */
function row(label: string, width: number, role: string, fill: number, pct: string, reset?: string): string {
  return (
    `${label.padStart(width)} → ` +
    `<<${role}:${"▰".repeat(fill)}>><<dim:${"▱".repeat(20 - fill)}>> → ${`${pct}%`.padStart(4)}` +
    (reset === undefined ? "" : ` → ${reset}`)
  );
}

describe("panel reset column (public entry seam)", () => {
  it("renders HH:MM under 24h away, Mon D from 24h on, and no column when resetTime is absent", async () => {
    const body = JSON.stringify({
      limits: [
        {
          name: "near",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 15, limit: 100, resetTime: at(2 * HOUR + 5 * MINUTE) },
        },
        {
          name: "far",
          window: { duration: 30, timeUnit: "TIME_UNIT_DAY" },
          detail: { used: 40, limit: 100, resetTime: at(7 * DAY) },
        },
        {
          name: "none",
          window: { duration: 1, timeUnit: "TIME_UNIT_DAY" },
          detail: { used: 0, limit: 100 },
        },
      ],
    });
    const fake = makeFakePi({ responses: [jsonResponse(body)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("near", 4, "accent", 17, "85", "resets 02:05"),
      row("far", 4, "accent", 12, "60", "resets Dec 20"),
      row("none", 4, "accent", 20, "100"),
    ]);
  });

  it("pins the 24h boundary: exactly 24h renders the date form", async () => {
    const fake = makeFakePi({
      responses: [
        jsonResponse(JSON.stringify({
          limits: [
            {
              name: "edge",
              window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
              detail: { used: 0, limit: 100, resetTime: at(DAY) },
            },
          ],
        })),
      ],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    // CLOCK_START is 00:00 UTC, so +24h lands on Dec 14 local.
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("edge", 4, "accent", 20, "100", "resets Dec 14"),
    ]);
  });

  it("pins the 24h boundary from below: 24h minus 1ms renders HH:MM (23:59)", async () => {
    const fake = makeFakePi({
      responses: [
        jsonResponse(JSON.stringify({
          limits: [
            {
              name: "edge",
              window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
              detail: { used: 0, limit: 100, resetTime: at(DAY - 1) },
            },
          ],
        })),
      ],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("edge", 4, "accent", 20, "100", "resets 23:59"),
    ]);
  });

  it("omits an unparsable resetTime and renders a past one as-is (documented: trust the API)", async () => {
    const body = JSON.stringify({
      limits: [
        {
          name: "junk",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 0, limit: 100, resetTime: "definitely not a date" },
        },
        {
          name: "past",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 0, limit: 100, resetTime: at(-HOUR) },
        },
      ],
    });
    const fake = makeFakePi({ responses: [jsonResponse(body)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("junk", 4, "accent", 20, "100"),
      // A negative delta counts as "under 24h away" - the clock form of the
      // stamped instant, shown unchanged.
      row("past", 4, "accent", 20, "100", "resets 23:00"),
    ]);
  });
});

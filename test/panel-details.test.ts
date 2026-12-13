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
import { activate, BAR_ERROR, httpError, jsonResponse } from "./helpers.ts";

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
/** Fixed-point booster amount for `cents` (1e6 fixed-point units per cent). */
function fixed(cents: number): number {
  return cents * 1_000_000;
}

/** One-window payload with an optional boosterWallet block. */
function payloadWithBooster(booster: unknown): string {
  return JSON.stringify({
    limits: [
      {
        name: "w",
        window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
        detail: { used: 0, limit: 100 },
      },
    ],
    ...(booster === undefined ? {} : { boosterWallet: booster }),
  });
}

describe("panel booster line (public entry seam)", () => {
  it("shows the booster line only for a positive balance, printed at exact cent scale", async () => {
    const cases: [unknown, string | undefined][] = [
      [{ balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(1234) } }, "booster 12.34 USD"],
      [{ balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(5) } }, "booster 0.05 USD"],
      [{ balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(100000) } }, "booster 1000.00 USD"],
      [{ balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: 500_000 } }, "booster 0.01 USD"],
      [{ balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: 0 } }, undefined],
      [undefined, undefined],
    ];
    for (const [booster, line] of cases) {
      const fake = makeFakePi({ responses: [jsonResponse(payloadWithBooster(booster))] });
      activate(fake);
      await fake.invokeCommand("kimi-usage");
      const lines = fake.latestWidget()?.lines ?? [];
      expect(lines[1]).toBe(row("w", 1, "accent", 20, "100"));
      expect(lines.length).toBe(line === undefined ? 2 : 3);
      if (line !== undefined) expect(lines[2]).toBe(line);
    }
  });

  it("appends the booster line after the window rows of a multi-row panel", async () => {
    const body = JSON.stringify({
      usage: { name: "usage", used: 123_456, limit: 1_000_000 },
      limits: [
        { name: "5h", window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { used: 15, limit: 100 } },
      ],
      boosterWallet: { balance: { type: "BOOSTER", amount: fixed(10), amountLeft: fixed(7) } },
    });
    const fake = makeFakePi({ responses: [jsonResponse(body)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("usage", 5, "accent", 18, "88"),
      row("5h", 5, "accent", 17, "85"),
      "booster 0.07 USD",
    ]);
  });
});

describe("panel failure causes (public entry seam)", () => {
  /** Invoke /kimi-usage on a fresh instance and return the panel rows. */
  async function panelAfterFailure(
    options: Parameters<typeof makeFakePi>[0],
  ): Promise<{ lines: string[]; fake: ReturnType<typeof makeFakePi> }> {
    const fake = makeFakePi(options);
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    return { lines: fake.latestWidget()?.lines ?? [], fake };
  }

  it("maps 401 on both hosts to 'login required' and keeps the footer broken bar", async () => {
    const { lines, fake } = await panelAfterFailure({
      responses: [httpError(401), httpError(401)],
    });
    expect(lines).toEqual([TITLE, "login required"]);
    expect(fake.fetchCalls).toHaveLength(2); // full fallback exchange, final cause wins
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("maps 402 and 403 to 'quota unavailable'", async () => {
    for (const status of [402, 403]) {
      const { lines } = await panelAfterFailure({
        responses: [httpError(status), httpError(status)],
      });
      expect(lines).toEqual([TITLE, "quota unavailable"]);
    }
  });

  it("maps a transport throw to 'network unreachable' (single fetch, no transport fallback)", async () => {
    const { lines, fake } = await panelAfterFailure({
      responses: [new Error("connect ECONNREFUSED")],
    });
    expect(lines).toEqual([TITLE, "network unreachable"]);
    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("maps unresolved provider auth and a bearer-less auth to 'login required'", async () => {
    const unresolved = await panelAfterFailure({ auth: undefined });
    expect(unresolved.lines).toEqual([TITLE, "login required"]);
    expect(unresolved.fake.fetchCalls).toHaveLength(0);
    const noBearer = await panelAfterFailure({ auth: {} });
    expect(noBearer.lines).toEqual([TITLE, "login required"]);
    expect(noBearer.fake.fetchCalls).toHaveLength(0);
  });

  it("keeps unmapped causes generic: other non-2xx, unreadable body, non-usage body, past-deadline", async () => {
    const generics: Parameters<typeof makeFakePi>[0][] = [
      { responses: [httpError(500), httpError(500)] }, // other non-2xx after fallback
      { responses: [new Response("<html>boom</html>", { status: 200 })] }, // body is not JSON
      { responses: [jsonResponse("null")] }, // parses, but is not a usage object
    ];
    for (const options of generics) {
      const { lines } = await panelAfterFailure(options);
      expect(lines).toEqual([TITLE, "usage unavailable"]);
    }
    // past-deadline: the answer lands after the 15s exchange budget is spent
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const showing = fake.invokeCommand("kimi-usage");
    await fake.settle();
    fake.clock.advance(15_001);
    fake.fetchDeferreds[0]?.resolve(
      jsonResponse(
        JSON.stringify({
          limits: [
            {
              name: "w",
              window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
              detail: { used: 10, limit: 100 },
            },
          ],
        }),
      ),
    );
    await showing;
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "usage unavailable"]);
  });

  it("uses the FINAL outcome of the fallback exchange: later status or success wins", async () => {
    // primary 401, fallback 402: the exchange ended on quota, not login
    const mixed = await panelAfterFailure({ responses: [httpError(401), httpError(402)] });
    expect(mixed.lines).toEqual([TITLE, "quota unavailable"]);
    // primary 401, fallback transport throw: the last hop was unreachable
    const lastThrow = await panelAfterFailure({
      responses: [httpError(401), new Error("socket hang up")],
    });
    expect(lastThrow.lines).toEqual([TITLE, "network unreachable"]);
    // primary 500, fallback 200: success - the panel renders data, no cause row
    const body = JSON.stringify({
      limits: [
        {
          name: "w",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 50, limit: 100 },
        },
      ],
    });
    const recovered = await panelAfterFailure({ responses: [httpError(500), jsonResponse(body)] });
    expect(recovered.lines).toEqual([TITLE, row("w", 1, "warning", 10, "50")]);
    expect(recovered.fake.fetchCalls).toHaveLength(2);
    // primary 401, fallback 200: re-login story resolves via the other host
    const viaFallback = await panelAfterFailure({ responses: [httpError(401), jsonResponse(body)] });
    expect(viaFallback.lines).toEqual([TITLE, row("w", 1, "warning", 10, "50")]);
  });
});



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
import {
  activate,
  BAR_85,
  BAR_ERROR,
  fixtureNormal,
  httpError,
  jsonResponse,
  row,
  TITLE,
} from "./helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An ISO stamp `offset` ms after the FakeClock epoch. */
function at(offset: number): string {
  return new Date(CLOCK_START + offset).toISOString();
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
        jsonResponse(
          JSON.stringify({
            limits: [
              {
                name: "edge",
                window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
                detail: { used: 0, limit: 100, resetTime: at(DAY) },
              },
            ],
          }),
        ),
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
        jsonResponse(
          JSON.stringify({
            limits: [
              {
                name: "edge",
                window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
                detail: { used: 0, limit: 100, resetTime: at(DAY - 1) },
              },
            ],
          }),
        ),
      ],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("edge", 4, "accent", 20, "100", "resets 23:59"),
    ]);
  });

  it("renders a +02:00-stamped resetTime at its UTC clock time (documented: local methods on the parsed instant)", async () => {
    // What "local" means here is the documented decision: resetLabel formats the
    // PARSED epoch instant with LOCAL Date methods, and helpers.ts pins the suite
    // to TZ=UTC - so the row shows UTC wall time, and the offset in the stamp is
    // just how the instant was written. 12:00+02:00 IS 10:00Z: "resets 10:00".
    const body = JSON.stringify({
      limits: [
        {
          name: "tz",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 0, limit: 100, resetTime: "2026-12-13T12:00:00+02:00" },
        },
      ],
    });
    const fake = makeFakePi({ responses: [jsonResponse(body)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("tz", 2, "accent", 20, "100", "resets 10:00"),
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
      [
        { balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(1234) } },
        "booster 12.34 USD",
      ],
      [
        { balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(5) } },
        "booster 0.05 USD",
      ],
      [
        { balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: fixed(100000) } },
        "booster 1000.00 USD",
      ],
      [
        { balance: { type: "BOOSTER", amount: fixed(5000), amountLeft: 500_000 } },
        "booster 0.01 USD",
      ],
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
        {
          name: "5h",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used: 15, limit: 100 },
        },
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

  it("prefers mapped causes: final answer wins, else the first mapped cause (#8-C)", async () => {
    // primary 401, fallback 402: the exchange ended on quota, not login
    const mixed = await panelAfterFailure({ responses: [httpError(401), httpError(402)] });
    expect(mixed.lines).toEqual([TITLE, "quota unavailable"]);
    // primary 401, fallback transport throw: the final answer is UNMAPPED, so
    // the exchange's first mapped cause wins - the story the user can act on
    // is the 401, not the second host's silence (#8-C inverted #7's literal
    // 'last hop' reading for exactly this case).
    const lastThrow = await panelAfterFailure({
      responses: [httpError(401), new Error("socket hang up")],
    });
    expect(lastThrow.lines).toEqual([TITLE, "login required"]);
    // primary 500 (unmapped), fallback 403: the final answer names quota - it wins
    const firstUnmapped = await panelAfterFailure({
      responses: [httpError(500), httpError(403)],
    });
    expect(firstUnmapped.lines).toEqual([TITLE, "quota unavailable"]);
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
    const viaFallback = await panelAfterFailure({
      responses: [httpError(401), jsonResponse(body)],
    });
    expect(viaFallback.lines).toEqual([TITLE, row("w", 1, "warning", 10, "50")]);
    // primary 401, fallback 200-but-junk: the final answer is UNMAPPED like a
    // transport throw, so the first mapped cause still names the story (#8-C
    // - pre-fix this rendered the generic row).
    const junk = new Response("not json at all", { status: 200 });
    const junkFinal = await panelAfterFailure({ responses: [httpError(401), junk] });
    expect(junkFinal.lines).toEqual([TITLE, "login required"]);
  });
});

describe("forced refresh behind the panel command (public entry seam)", () => {
  /** Single-window usage body; the panel shows the REMAINING percent. */
  function bodyUsed(used: number): string {
    return JSON.stringify({
      limits: [
        {
          name: "w",
          window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" },
          detail: { used, limit: 100 },
        },
      ],
    });
  }

  it("forces a fresh exchange inside the attempt window and shows the freshest data", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(bodyUsed(85)), jsonResponse(bodyUsed(15))],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage"); // read #1, shows 15% remaining
    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.latestWidget()?.lines).toEqual([TITLE, row("w", 1, "error", 3, "15")]);
    await fake.invokeCommand("kimi-usage"); // hide
    fake.clock.advance(30_000); // deep inside the 60s attempt window
    await fake.invokeCommand("kimi-usage"); // reopen: #7 forces read #2 anyway
    expect(fake.fetchCalls).toHaveLength(2); // bypassed lastAttemptAt AND the result TTL
    expect(fake.latestWidget()?.lines).toEqual([TITLE, row("w", 1, "accent", 17, "85")]);
  });

  it("a forced read stamps the attempt window, so auto triggers stay bounded", async () => {
    const fake = makeFakePi(); // default endless 200 '{}' queue - counting fetches only
    activate(fake);
    await fake.invokeCommand("kimi-usage"); // forced read #1 @ t0
    await fake.invokeCommand("kimi-usage"); // hide
    fake.clock.advance(10_000);
    await fake.invokeCommand("kimi-usage"); // forced read #2 @ t10 (inside window)
    expect(fake.fetchCalls).toHaveLength(2);
    fake.clock.advance(55_000); // t65: only 55s since the FORCED attempt
    await fake.emit("agent_settled");
    expect(fake.fetchCalls).toHaveLength(2); // suppressed: forced read stamped the gate
    fake.clock.advance(10_000); // t75: 65s since t10 - window open again
    await fake.emit("agent_settled");
    expect(fake.fetchCalls).toHaveLength(3); // auto refresh bound resumes normally
  });

  it("invoking while a read is in flight JOINS that read: no second request, renders its outcome", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read #1 in flight, nothing cached
    const showing = fake.invokeCommand("kimi-usage");
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1); // joined the existing read - no second request
    expect(fake.widgets).toHaveLength(0); // blocked on the read: nothing rendered yet
    fake.fetchDeferreds[0]?.resolve(httpError(401));
    await fake.settle(); // the joined read continues its own fallback exchange
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(httpError(401));
    await showing;
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "login required"]); // cause from the joined read
    expect(fake.latestStatus()).toBe(BAR_ERROR); // footer unchanged on failure
  });

  it("forced re-read of a failing read updates the cause row and keeps the broken bar", async () => {
    const fake = makeFakePi({
      responses: [httpError(401), httpError(401), httpError(402), httpError(402)],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "login required"]);
    fake.clock.advance(30_000);
    await fake.invokeCommand("kimi-usage"); // hide
    await fake.invokeCommand("kimi-usage"); // reopen inside the window: forced re-read
    expect(fake.fetchCalls).toHaveLength(4); // exchange ran again despite the window
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "quota unavailable"]);
    expect(fake.latestStatus()).toBe(BAR_ERROR); // footer behavior on forced failure unchanged (#4)
  });

  it("renders the generic cause row when a joined read is abandoned and replaced while waiting (#8-A)", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read #1 in flight, nothing cached
    const showing = fake.invokeCommand("kimi-usage"); // joins read #1
    await fake.settle();
    expect(fake.widgets).toHaveLength(0); // blocked on the read
    fake.clock.advance(60_001); // past read #1's deadline AND the attempt window
    await fake.emit("agent_settled"); // abandons #1; the open gate starts read #2
    expect(fake.fetchCalls).toHaveLength(2); // read #2 owns the slot, still pending
    await showing; // #1's abort woke the joiner - it must render an honest row,
    // not vanish: the read it joined failed (abandoned) and a newer one is
    // running. The abandonment records no cause (unmapped), so the joined
    // read honestly renders the generic row - and crucially renders at all.
    // exactly one render: the abandoned join itself stays silent
    expect(fake.widgets).toHaveLength(1);
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "usage unavailable"]);
  });

  it("a turn that starts while a forced read is pending takes over the panel open (#8-B)", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const showing = fake.invokeCommand("kimi-usage"); // forced read pending
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1);
    await fake.emit("agent_start", {}); // the user starts a turn while the panel waits
    expect(fake.widgets).toHaveLength(0);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await showing;
    // The read landed AFTER the turn began: showing it now would paint the
    // panel mid-turn - exactly what agent_start hides. The footer takes it.
    expect(fake.widgets).toHaveLength(0);
    expect(fake.latestStatus()).toBe(BAR_85);
    // the skip must not wedge the command: next time it works normally
    const reShown = fake.invokeCommand("kimi-usage");
    await fake.settle();
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await reShown;
    expect(fake.widgets).toHaveLength(1);
    expect(fake.latestWidget()?.lines?.[0]).toBe(TITLE);
  });
});

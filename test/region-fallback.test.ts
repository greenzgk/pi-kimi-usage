/**
 * Ticket #5 at the public entry seam: region fallback with a sticky host. An
 * attempt goes to the preferred host first (primary until a host has proven
 * itself); when that host answers non-2xx, the SAME request is issued exactly
 * once against the other host with the same Bearer. The host a read actually
 * succeeded on is sticky for the process lifetime. Behavior asserted at the
 * seam only: fetch urls, order, counts (at FakeClock times) and footer output.
 */
import { describe, expect, it } from "vitest";
import { makeFakePi } from "./fake-pi.ts";
import {
  BAR_85,
  BAR_ERROR,
  activate,
  expireTtl,
  fixtureNormal,
  httpError,
  jsonResponse,
  selectModel,
} from "./helpers.ts";

/** The two hosts of the contract, spelled out per the spec: primary .com, fallback .ai. */
const PRIMARY_URL = "https://api.kimi.com/coding/v1/usages";
const FALLBACK_URL = "https://api.kimi.ai/coding/v1/usages";

describe("region fallback: non-2xx on the preferred host triggers one try on the other (public entry seam)", () => {
  it("tries api.kimi.ai once with the same request when the primary host answers non-2xx", async () => {
    for (const status of [401, 403, 500]) {
      const fake = makeFakePi({
        responses: [httpError(status), jsonResponse(fixtureNormal)],
      });
      activate(fake);
      await fake.emit("session_start", { reason: "startup" });
      expect(
        fake.fetchCalls.map((c) => c.url),
        String(status),
      ).toEqual([PRIMARY_URL, FALLBACK_URL]);
      // The retry is THE SAME request: GET with the identical Bearer.
      expect(fake.fetchCalls[0]?.headers["authorization"], String(status)).toBe(
        "Bearer fake-token-1",
      );
      expect(fake.fetchCalls[1]?.method, String(status)).toBe("GET");
      expect(fake.fetchCalls[1]?.headers["authorization"], String(status)).toBe(
        "Bearer fake-token-1",
      );
      // The fallback answer is an ordinary success: the bar renders from it.
      expect(fake.latestStatus(), String(status)).toBe(BAR_85);
    }
  });

  it("never contacts the fallback host when the primary host answers 2xx", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL]);
    expect(fake.latestStatus()).toBe(BAR_85);
  });
});
describe("region fallback: sticky host (public entry seam)", () => {
  it("later attempts go straight to the host that answered once, without touching the other", async () => {
    const fake = makeFakePi({
      responses: [httpError(403), jsonResponse(fixtureNormal), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL]);

    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    // The new attempt starts AT the proven host: no new .com request at all.
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL, FALLBACK_URL]);
    expect(fake.latestStatus()).toBe(BAR_85);
  });

  it("stickiness follows the last host that succeeded: a later primary success moves it back", async () => {
    const fake = makeFakePi({
      responses: [
        httpError(403), // window 1: primary refuses, fallback answers -> sticky .ai
        jsonResponse(fixtureNormal),
        httpError(500), // window 2: sticky .ai refuses, primary answers -> sticky .com again
        jsonResponse(fixtureNormal),
        jsonResponse(fixtureNormal), // window 3: straight to primary
      ],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([
      PRIMARY_URL,
      FALLBACK_URL,
      FALLBACK_URL,
      PRIMARY_URL,
    ]);
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([
      PRIMARY_URL,
      FALLBACK_URL,
      FALLBACK_URL,
      PRIMARY_URL,
      PRIMARY_URL,
    ]);
    expect(fake.latestStatus()).toBe(BAR_85);
  });
});
describe("region fallback: failed exchanges (public entry seam)", () => {
  it("both hosts fail: exactly two requests for the window, broken bar, next window starts at primary", async () => {
    const fake = makeFakePi({
      responses: [httpError(500), httpError(503), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    // One exchange = one attempt: exactly one request per host, then the error bar.
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL]);
    expect(fake.latestStatus()).toBe(BAR_ERROR);

    // In-window triggers add nothing (the #3 attempt gate bounds the exchange).
    for (let i = 0; i < 5; i++) await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2); // no retry storm: five triggers, zero requests

    // A both-fail exchange leaves stickiness unchanged (decision: stickiness
    // only follows SUCCESS), so the next window starts at the PRIMARY host.
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL, PRIMARY_URL]);
    expect(fake.latestStatus()).toBe(BAR_85);
  });

  it("a transport throw on the primary host is NOT retried on the fallback (decision)", async () => {
    // Decision (#5): the fallback answers REGION REFUSAL (non-2xx per the
    // ticket), not an unreachable host - a connect failure means no network,
    // where a second host buys nothing and doubles the outage traffic.
    const fake = makeFakePi({
      responses: [new Error("connect ECONNREFUSED"), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL]); // #2 never sent
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });
});

describe("region fallback: one 15s budget for the whole exchange (public entry seam)", () => {
  it("primary answering non-2xx past the deadline spends no second request", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.clock.advance(15_001); // the exchange budget is already spent
    fake.fetchDeferreds[0]?.resolve(httpError(503));
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1); // deadline hit: the exchange ends here
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("a fallback answer that lands past the deadline fails the read and does not stick", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.clock.advance(10_000);
    fake.fetchDeferreds[0]?.resolve(httpError(403)); // primary refuses inside budget
    await fake.settle();
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL]);
    fake.clock.advance(6_000); // total 16s: past the shared 15s exchange budget
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_ERROR); // slow answer: failed read (#4 rule)

    // The slow fallback success is not a success: no stickiness switch.
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls[2]?.url).toBe(PRIMARY_URL);
  });

  it("abandoning at the deadline aborts the FALLBACK fetch too (one controller)", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.fetchDeferreds[0]?.resolve(httpError(503)); // primary refuses at t=0
    await fake.settle(); // the fallback fetch (#2) is in flight
    expect(fake.fetchCalls).toHaveLength(2);

    fake.clock.advance(15_001); // exchange now past its deadline
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls[1]?.signal?.aborted).toBe(true); // same signal wired to #2
    expect(fake.fetchCalls).toHaveLength(2); // abandoned attempt still owns the TTL
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });
});

describe("region fallback: what stickiness is NOT (public entry seam)", () => {
  it("sticky host survives model switches: it is process-lifetime state", async () => {
    const fake = makeFakePi({
      responses: [
        httpError(403),
        jsonResponse(fixtureNormal), // window 1 succeeds via .ai -> sticky
        jsonResponse(fixtureNormal), // window 3 must start straight at .ai
      ],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL]);

    await selectModel(fake, "anthropic");
    expect(fake.latestStatus()).toBeUndefined(); // bar cleared on a foreign provider
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(2); // in-TTL switch back: no request

    expireTtl(fake);
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls.map((c) => c.url).slice(2)).toEqual([FALLBACK_URL]);
  });

  it("the attempt gate suppresses the whole exchange: a suppressed trigger starts NO fetch", async () => {
    const fake = makeFakePi({
      responses: [httpError(500), httpError(500), httpError(500), httpError(500)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls).toHaveLength(2); // one failed exchange
    await fake.emit("agent_settled", { aborted: false });
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(2); // neither host re-tried inside the window
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(4); // only the NEXT window exchanges again
  });
});

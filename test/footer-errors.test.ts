/**
 * Ticket #4 at the public entry seam: a failed usage read renders the broken
 * bar 5h [??????] instead of staying silent (story 16); nothing is displayed
 * while a session's first read is still pending (story 18); model-switch
 * gating keeps the bar off non-kimi providers (stories 3/4). Error fixtures:
 * 401/402/403 responses, transport throw, unreadable and unusable bodies,
 * auth resolution failures, and a hung read reaped by the 15s deadline
 * (controlled fetch + fake-clock advance).
 */
import { describe, expect, it } from "vitest";
import { makeFakePi } from "./fake-pi.ts";
import {
  BAR_USED_15,
  BAR_ERROR,
  activate,
  expireTtl,
  fixtureNormal,
  httpError,
  jsonResponse,
  selectModel,
} from "./helpers.ts";

describe("footer error state: failed reads render the broken bar (public entry seam)", () => {
  it("renders the broken bar when both region hosts answer 401, 402 or 403", async () => {
    for (const status of [401, 402, 403]) {
      // #5: the exchange tries both region hosts; the read only fails once the
      // fallback refuses too - the bar itself stays #4 behavior.
      const fake = makeFakePi({ responses: [httpError(status), httpError(status)] });
      activate(fake);
      await fake.emit("session_start", { reason: "startup" });
      expect(fake.fetchCalls, String(status)).toHaveLength(2);
      expect(fake.statuses, String(status)).toHaveLength(1);
      expect(fake.latestStatus(), String(status)).toBe(BAR_ERROR);
    }
  });

  it("renders the broken bar when the request itself fails (transport)", async () => {
    const fake = makeFakePi({ responses: [new Error("network unreachable")] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("renders the broken bar when the response body cannot be read", async () => {
    const fake = makeFakePi({ responses: [new Response("{ not json", { status: 200 })] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("renders the broken bar when the body parses but is not a usage payload", async () => {
    const fake = makeFakePi({ responses: [new Response("null", { status: 200 })] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("renders the broken bar when provider auth cannot be resolved (signed out)", async () => {
    const fake = makeFakePi({ auth: undefined });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("renders the broken bar when the resolved auth carries no bearer", async () => {
    const fake = makeFakePi({ auth: { apiKey: "", headers: {} } });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("shows nothing while the first read of a session is still in flight", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.statuses).toHaveLength(0); // neither an empty bar nor a premature error bar

    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_15);
  });
});

describe("footer error state: persistence, throttle and model switching (public entry seam)", () => {
  it("renders the broken bar when a trigger abandons a hung read at the deadline", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.statuses).toHaveLength(0); // in flight: still silent

    fake.clock.advance(15_001); // read is past its 15s deadline
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls[0]?.signal?.aborted).toBe(true);
    expect(fake.fetchCalls).toHaveLength(1); // the abandoned attempt still owns the attempt TTL
    expect(fake.latestStatus()).toBe(BAR_ERROR); // abandonment IS a failed read (#4)

    // The abandoned read lands late with good data: superseded, it renders
    // nothing (token guard) and must not revive a success over the error state.
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_ERROR);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.latestStatus()).toBe(BAR_ERROR); // and nothing was cached from it
  });

  it("renders the broken bar when a read completes past the deadline", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.clock.advance(15_001);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_ERROR); // slow completion = failed read (#4)

    // Not cached: in-TTL triggers keep showing the broken bar, no request.
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("keeps the broken bar until a successful read replaces it (decision: last outcome wins)", async () => {
    const fake = makeFakePi({
      responses: [
        jsonResponse(fixtureNormal),
        new Error("network down"),
        jsonResponse(fixtureNormal),
      ],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.latestStatus()).toBe(BAR_USED_15);

    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.latestStatus()).toBe(BAR_ERROR);

    // THE decision: suppressed in-TTL triggers re-render the BROKEN bar,
    // not the stale 85% success from before the failure - and they still
    // start no request (the error state cannot bypass the attempt gate).
    fake.clock.advance(10_000);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.latestStatus()).toBe(BAR_ERROR);
    await selectModel(fake, "kimi-coding");
    expect(fake.latestStatus()).toBe(BAR_ERROR);
    expect(fake.fetchCalls).toHaveLength(2); // one failed attempt, no retries

    expireTtl(fake); // next trigger starts a fresh attempt: it succeeds
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(3);
    expect(fake.latestStatus()).toBe(BAR_USED_15); // success replaces the failure
  });

  it("model round trip after a failure: switch away clears, switch back re-shows the broken bar", async () => {
    // #5: both hosts refuse before the attempt fails - the fresh success after
    // the TTL is a single request again (a both-fail exchange left stickiness).
    const fake = makeFakePi({
      responses: [httpError(401), httpError(401), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.latestStatus()).toBe(BAR_ERROR);

    await selectModel(fake, "anthropic");
    expect(fake.latestStatus()).toBeUndefined(); // cleared, not a broken bar under another provider
    expect(fake.fetchCalls).toHaveLength(2); // #5: primary + fallback both refused

    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(2); // in-TTL switch back: no request
    expect(fake.latestStatus()).toBe(BAR_ERROR); // re-rendered from the error state, not silence

    expireTtl(fake);
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    // Outside the TTL the switch back reads fresh, straight to the primary host.
    expect(fake.fetchCalls).toHaveLength(3);
    expect(fake.latestStatus()).toBe(BAR_USED_15); // and the success replaces the failure
  });

  it("a successful read without a 5h window clears a stale broken bar (#8)", async () => {
    // Success normally replaces the broken bar with data; when the payload has
    // no 5h window there is nothing to draw - but leaving the OLD broken bar up
    // claims a failure the latest read disproves. Success clears it instead.
    const payload = JSON.parse(fixtureNormal) as { limits: unknown[] };
    payload.limits = payload.limits.filter((row) => (row as { name: string }).name !== "5h");
    const fake = makeFakePi({
      responses: [new Error("network down"), jsonResponse(JSON.stringify(payload))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // failed read: broken bar
    expect(fake.latestStatus()).toBe(BAR_ERROR);
    expireTtl(fake);
    await fake.emit("agent_settled"); // success with no renderable window
    expect(fake.statuses.map((s) => s.text)).toEqual([BAR_ERROR, undefined]); // cleared, not left up
  });
});

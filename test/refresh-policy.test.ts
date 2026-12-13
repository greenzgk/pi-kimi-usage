/**
 * Refresh-policy behavior through the public entry seam (ticket #3): the three
 * triggers (session_start, model_select, agent_settled) are gated by a 60s TTL
 * counted from the last read ATTEMPT (success or failure - story 7: at most one
 * request per 60s no matter what); concurrent triggers never stack requests; a
 * read over 15s is abandoned as a failed read; the module schedules no timers.
 */
import { describe, expect, it, vi } from "vitest";
import { CLOCK_START, makeFakePi } from "./fake-pi.ts";
import {
  BAR_USED_70,
  BAR_USED_15,
  BAR_ERROR,
  activate,
  expireTtl,
  fixtureNormal,
  jsonResponse,
  payloadWithFiveHour,
  selectModel,
} from "./helpers.ts";

describe("refresh policy: 60s attempt TTL (public entry seam)", () => {
  it("costs exactly one request per trigger burst inside the TTL window", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(payloadWithFiveHour(70, 100))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls).toHaveLength(1);

    // Burst of every trigger kind while the last attempt is < 60s old.
    for (const offset of [1_000, 5_000, 30_000, 59_999]) {
      fake.clock.set(CLOCK_START + offset);
      await fake.emit("agent_settled", { aborted: false });
      await selectModel(fake, "kimi-coding");
    }
    expect(fake.fetchCalls).toHaveLength(1);

    // At exactly 60s the attempt window closes: the next trigger re-reads.
    fake.clock.set(CLOCK_START + 60_000);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.fetchCalls[1]?.at).toBe(CLOCK_START + 60_000);
    expect(fake.latestStatus()).toBe(BAR_USED_70);
  });

  it("serves each trigger kind from the TTL cache once the cache is fresh", async () => {
    // One fresh instance per trigger kind: first trigger reads, immediate repeat does not.
    for (const trigger of [
      { type: "session_start", extra: { reason: "startup" } },
      { type: "model_select", extra: { source: "fake" } },
      { type: "agent_settled", extra: { aborted: false } },
    ]) {
      const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
      activate(fake);
      await fake.emit(trigger.type, trigger.extra);
      expect(fake.fetchCalls, trigger.type).toHaveLength(1);
      fake.clock.advance(59_999);
      await fake.emit(trigger.type, trigger.extra);
      expect(fake.fetchCalls, trigger.type).toHaveLength(1);
      // The repeat still re-rendered the cached bar (switch shows it instantly).
      expect(fake.statuses.at(-1)?.text, trigger.type).toBe(BAR_USED_15);
    }
  });
});

describe("refresh policy: single-flight (public entry seam)", () => {
  it("starts no second request while a read is in flight", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    // emit drains microtasks, so the fire-and-forget read has reached fetch.
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls).toHaveLength(1);

    // Concurrent triggers of every kind during the in-flight read start nothing.
    await fake.emit("agent_settled", { aborted: false });
    await fake.emit("agent_settled", { aborted: false });
    fake.clock.advance(10_000); // still inside the 15s timeout (#3)
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(1);

    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_15);

    // After the read the attempt TTL answers triggers without requests.
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(1);
  });

  it("single-flights the provider-auth step too", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    // Fired in the same synchronous turn: read #1 is still in its provider-auth
    // await (no fetch recorded yet). The single-flight marker is set BEFORE that
    // await, so this trigger starts no read of its own.
    const concurrent = fake.emit("agent_settled", { aborted: false });
    await concurrent;
    await first;
    expect(fake.fetchCalls).toHaveLength(1); // only the first read ever fetches
    fake.fetchDeferreds[0]?.reject(new Error("leave it failed"));
    await fake.settle();
    // #4: the failed read renders the broken bar - single-flight dropped the
    // concurrent trigger's request, not the attempt's outcome.
    expect(fake.statuses).toHaveLength(1);
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("a failed read counts against the attempt TTL: no retry storm, one retry after 60s", async () => {
    // Story 7 with a failing API: triggers inside the window must NOT re-request
    // (a 401/DNS storm), even though there is no cached read to serve.
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.fetchDeferreds[0]?.reject(new Error("network down"));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_ERROR); // #4: the failed read renders the broken bar

    fake.clock.advance(59_999);
    await fake.emit("agent_settled", { aborted: false });
    await fake.emit("model_select", { source: "fake" });
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(1); // all inside the window: no new request
    expect(fake.latestStatus()).toBe(BAR_ERROR); // suppressed triggers keep showing it (#4)

    // Once the attempt window closes the next trigger retries and renders.
    fake.clock.advance(1);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_15);
  });
});

describe("refresh policy: 15s request deadline (public entry seam)", () => {
  it("a read that completes after 15s counts as failed: broken bar, not cached", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.clock.advance(15_001);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.statuses).toHaveLength(1); // abandoned at completion: failed read (#4)
    expect(fake.latestStatus()).toBe(BAR_ERROR);

    // The attempt TTL still applies to a completion-time failure: no re-read
    // until the window from the attempt start closes.
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(1);
    fake.clock.advance(44_999); // now exactly 60s from the attempt start
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_15); // the healthy re-read renders
  });

  it("a read finishing at exactly 15s is abandoned (inclusive deadline)", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.clock.advance(15_000);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.statuses).toHaveLength(1); // inclusive deadline: failed read (#4)
    expect(fake.latestStatus()).toBe(BAR_ERROR);
  });

  it("a trigger at the deadline abandons a hung read; the broken bar replaces the last good bar", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_15);

    expireTtl(fake); // attempt window closed, so settling reads again
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2); // read #2 in flight, will hang

    fake.clock.advance(15_001); // read #2 is past its deadline
    await fake.emit("agent_settled", { aborted: false });
    // #2 is abandoned: its abort signal reached fetch, the slot is free, and it
    // counts as failed. No THIRD request yet: read #2's attempt owns the TTL.
    expect(fake.fetchCalls[1]?.signal?.aborted).toBe(true);
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.latestStatus()).toBe(BAR_ERROR); // #4: abandoning failed the read - broken bar, not a stale success

    // The abandoned read lands late with DIFFERENT data: it must render nothing
    // and cache nothing - the token guard drops it, so the error bar stands.
    fake.fetchDeferreds[1]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_ERROR);

    // Once #2's attempt window closes, a healthy read replaces it.
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(3);
    fake.fetchDeferreds[2]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_USED_70); // the read that replaced #2 renders
  });
});

describe("refresh policy: zero timers (public entry seam)", () => {
  it("schedules nothing while idle or mid-read; advancing the clock causes no work", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakePi({ controlled: true });
      activate(fake);
      await fake.emit("session_start", { reason: "startup" });
      expect(vi.getTimerCount()).toBe(0); // none even mid-flight
      fake.clock.advance(3_600_000); // one hour of fake idle time
      await fake.settle();
      expect(fake.fetchCalls).toHaveLength(1); // idle clock: no polling work
      expect(fake.statuses).toHaveLength(0); // ...and no delayed render
      fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
      await fake.settle();
      expect(vi.getTimerCount()).toBe(0); // none scheduled when idle either
    } finally {
      vi.useRealTimers();
    }
  });
});

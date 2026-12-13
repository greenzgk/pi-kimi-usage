/**
 * Refresh-policy behavior through the public entry seam (ticket #3): the three
 * triggers (session_start, model_select, agent_settled) are gated by a 60s TTL
 * cache; concurrent triggers never stack requests; a read over 15s is abandoned
 * as a failed read; the module schedules no timers.
 */
import { describe, expect, it, vi } from "vitest";
import { CLOCK_START, makeFakePi } from "./fake-pi.ts";
import {
  activate,
  fixtureNormal,
  jsonResponse,
  payloadWithFiveHour,
  selectModel,
} from "./helpers.ts";

const BAR_85 = "<<dim:[>><<accent:#####>><<dim:-]•5h>>";
const BAR_30 = "<<dim:[>><<warning:##>><<dim:----]•5h>>";

describe("refresh policy: 60s TTL cache (public entry seam)", () => {
  it("costs exactly one request per trigger burst inside the TTL window", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(payloadWithFiveHour(70, 100))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls).toHaveLength(1);

    // Burst of every trigger kind while the cached read is < 60s old.
    for (const offset of [1_000, 5_000, 30_000, 59_999]) {
      fake.clock.set(CLOCK_START + offset);
      await fake.emit("agent_settled", { aborted: false });
      await selectModel(fake, "kimi-coding");
    }
    expect(fake.fetchCalls).toHaveLength(1);

    // At exactly 60s the cache is expired: the next trigger re-reads.
    fake.clock.set(CLOCK_START + 60_000);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.fetchCalls[1]?.at).toBe(CLOCK_START + 60_000);
    expect(fake.latestStatus()).toBe("<<dim:[>><<warning:##>><<dim:----]•5h>>");
  });

  it("redraws the cached bar on switch-back inside the TTL without a request", async () => {
    // Second response exists only so a policy regression (refetch on switch-back)
    // is visible as a status change instead of an empty-queue surprise.
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(payloadWithFiveHour(70, 100))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    const bar = fake.latestStatus();
    expect(bar).toBe(BAR_85);

    await selectModel(fake, "anthropic");
    expect(fake.latestStatus()).toBeUndefined();
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.latestStatus()).toBe(bar); // served from the fresh cache

    // Rapid switch loops must never stack requests either.
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(1);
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
    }
  });
});

describe("refresh policy: single-flight (public entry seam)", () => {
  it("starts no second request while a read is in flight", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);

    // Fire and hold read #1: its emit stays pending until the deferred resolves.
    const first = fake.emit("session_start", { reason: "startup" });
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1);

    // Concurrent triggers of every kind during the in-flight read start nothing.
    await fake.emit("agent_settled", { aborted: false });
    await fake.emit("agent_settled", { aborted: false });
    fake.clock.advance(10_000); // still inside the 15s timeout (#3)
    await selectModel(fake, "anthropic");
    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(1);

    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await first;
    expect(fake.latestStatus()).toBe(BAR_85);

    // After the read the fresh cache answers triggers without requests.
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls).toHaveLength(1);
  });

  it("single-flights the provider-auth step too", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    // A concurrent trigger fired immediately lands while read #1 is still in its
    // provider-auth await (before any fetch is recorded). The single-flight
    // marker is set BEFORE that await, so this trigger starts no read of its own.
    const concurrent = fake.emit("agent_settled", { aborted: false });
    await concurrent;
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1); // only the first read ever fetches
    fake.fetchDeferreds[0]?.reject(new Error("leave it failed"));
    await first;
  });

  it("a failed in-flight read frees the slot and is not cached", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    await fake.settle();
    fake.fetchDeferreds[0]?.reject(new Error("network down"));
    await first;
    expect(fake.statuses).toHaveLength(0); // failed read stays silent (#4 renders it)
    // No cached read exists, so the next trigger re-reads right away.
    const second = fake.emit("agent_settled", { aborted: false });
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await second;
    expect(fake.latestStatus()).toBe(BAR_85);
  });
});

describe("refresh policy: 15s request deadline (public entry seam)", () => {
  it("a read that completes after 15s counts as failed: no bar, not cached", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    await fake.settle();
    fake.clock.advance(15_001);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await first;
    expect(fake.statuses).toHaveLength(0); // abandoned at completion: stays silent (#4)
    // A failed read is not cached, so the next trigger re-reads right away.
    const second = fake.emit("agent_settled", { aborted: false });
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await second;
    expect(fake.latestStatus()).toBe(BAR_85); // the healthy re-read renders
  });

  it("a read finishing at exactly 15s is abandoned (inclusive deadline)", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    await fake.settle();
    fake.clock.advance(15_000);
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await first;
    expect(fake.statuses).toHaveLength(0);
  });

  it("a trigger at the deadline abandons a hung read, re-reads, and keeps the last good bar", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    const first = fake.emit("session_start", { reason: "startup" });
    await fake.settle();
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await first;
    expect(fake.latestStatus()).toBe(BAR_85);

    fake.clock.advance(60_001); // TTL expired, so settling reads again
    const second = fake.emit("agent_settled", { aborted: false });
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(2);

    fake.clock.advance(15_001); // read #2 is past its deadline
    const third = fake.emit("agent_settled", { aborted: false });
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(3); // #2 abandoned (failed), #3 started

    // The abandoned read lands late with DIFFERENT data: it must render nothing
    // and cache nothing - the footer keeps its last good bar.
    fake.fetchDeferreds[1]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await second;
    expect(fake.latestStatus()).toBe(BAR_85);

    fake.fetchDeferreds[2]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await third;
    expect(fake.latestStatus()).toBe(BAR_30); // the read that replaced #2 renders
  });
});

describe("refresh policy: zero timers (public entry seam)", () => {
  it("schedules nothing while idle or mid-read; advancing the clock causes no work", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakePi({ controlled: true });
      activate(fake);
      const first = fake.emit("session_start", { reason: "startup" });
      await fake.settle();
      expect(vi.getTimerCount()).toBe(0); // none even mid-flight
      fake.clock.advance(3_600_000); // one hour of fake idle time
      await fake.settle();
      expect(fake.fetchCalls).toHaveLength(1); // idle clock: no polling work
      fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
      await first;
      expect(vi.getTimerCount()).toBe(0); // none scheduled when idle either
    } finally {
      vi.useRealTimers();
    }
  });
});

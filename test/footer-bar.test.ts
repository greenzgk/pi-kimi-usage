import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKimiUsageExtension } from "../src/kimi-usage.ts";
import { CLOCK_START, makeFakePi, type FakePi } from "./fake-pi.ts";

const fixtureNormal = readFileSync(
  new URL("./fixtures/usages-normal.json", import.meta.url),
  "utf8",
);

/** Activate the extension on the fake pi, wired to its fake fetch and fake clock. */
function activate(fake: FakePi): void {
  createKimiUsageExtension({ fetch: fake.fetch, now: fake.clock.now })(fake.api);
}

/** Set the active model and fire model_select (the event pi emits on model changes). */
async function selectModel(fake: FakePi, provider: string, id = "model"): Promise<void> {
  fake.setModel(provider, id);
  await fake.emit("model_select", { model: fake.ctx.model, source: "fake" });
}

function jsonResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

/** Payload with the 5h row rewritten; remaining = limit - used. */
function payloadWithFiveHour(
  used: number,
  limit: number,
  timeUnit = "TIME_UNIT_HOUR",
  duration = 5,
): string {
  const payload = JSON.parse(fixtureNormal) as {
    limits: {
      name: string;
      window: { duration: number; timeUnit: string };
      detail: { used: number; limit: number };
    }[];
  };
  const five = payload.limits.find((row) => row.name === "5h");
  if (!five) throw new Error("fixture lost its 5h row");
  five.window = { duration, timeUnit };
  five.detail = { used, limit };
  return JSON.stringify(payload);
}

describe("kimi-usage footer bar (public entry seam)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("fetches the usage endpoint with the bearer token on session start", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.fetchCalls[0]?.url).toBe("https://api.kimi.com/coding/v1/usages");
    expect(fake.fetchCalls[0]?.method).toBe("GET");
    expect(fake.fetchCalls[0]?.headers["authorization"]).toBe("Bearer fake-token-1");
    // Dedicated status key for every setStatus call.
    expect(fake.statuses.every((s) => s.key === "kimi-usage")).toBe(true);
  });

  it("renders the 5h bar after the first successful read", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);

    // Nothing before the first successful read.
    expect(fake.statuses).toHaveLength(0);

    await fake.emit("session_start", { reason: "startup" });

    // Fixture: 5h window used 15/100 -> 85% remaining -> round(5.1) = 5 cells,
    // >50% so accent fill, dim separators.
    expect(fake.statuses).toHaveLength(1);
    expect(fake.latestStatus()).toBe("<<dim:[>><<accent:#####>><<dim:-]•5h>>");
  });

  it("reads the bearer from an authorization header when apiKey is absent", async () => {
    const fake = makeFakePi({
      auth: { headers: { authorization: "Bearer hdr-token-2" } },
      responses: [jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.fetchCalls[0]?.headers["authorization"]).toBe("Bearer hdr-token-2");
  });

  it("does nothing while the active model is not kimi-coding", async () => {
    const fake = makeFakePi({ provider: "anthropic" });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.statuses).toHaveLength(0);
  });

  it("does nothing when provider auth cannot be resolved", async () => {
    const fake = makeFakePi({ auth: undefined });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.statuses).toHaveLength(0);
  });

  it("colors the bar by remaining percent: accent >50, warning 20-50, error <20", async () => {
    // Fill cells = round(remainingPercent/100*6), recomputed for each case.
    const cases: [used: number, expected: string][] = [
      [10, "<<dim:[>><<accent:#####>><<dim:-]•5h>>"], // 90% -> 5 cells
      [49, "<<dim:[>><<accent:###>><<dim:---]•5h>>"], // 51% -> 3 cells
      [50, "<<dim:[>><<warning:###>><<dim:---]•5h>>"], // 50% -> 3 cells
      [60, "<<dim:[>><<warning:##>><<dim:----]•5h>>"], // 40% -> 2 cells
      [80, "<<dim:[>><<warning:#>><<dim:-----]•5h>>"], // 20% -> 1 cell
      [81, "<<dim:[>><<error:#>><<dim:-----]•5h>>"], // 19% -> 1 cell
      [90, "<<dim:[>><<error:#>><<dim:-----]•5h>>"], // 10% -> 1 cell
      [100, "<<dim:[>><<error:>><<dim:------]•5h>>"], // 0% -> 0 cells
    ];
    for (const [used, expected] of cases) {
      const fake = makeFakePi({ responses: [jsonResponse(payloadWithFiveHour(used, 100))] });
      activate(fake);
      await fake.emit("session_start", { reason: "startup" });
      expect(fake.latestStatus(), `used=${String(used)}`).toBe(expected);
    }
  });

  it("finds the 5h window when it is spelled in minutes", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(payloadWithFiveHour(30, 100, "TIME_UNIT_MINUTE", 300))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    // 70% remaining -> 4 cells, accent.
    expect(fake.latestStatus()).toBe("<<dim:[>><<accent:####>><<dim:--]•5h>>");
  });

  it("shows no bar when the payload has no 5h window", async () => {
    const payload = JSON.parse(fixtureNormal) as { limits: unknown[] };
    payload.limits = payload.limits.filter((row) => (row as { name: string }).name !== "5h");
    const fake = makeFakePi({ responses: [jsonResponse(JSON.stringify(payload))] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.statuses).toHaveLength(0);
  });

  it("clears the bar when switching away from kimi and restores it on return", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.latestStatus()).toContain("5h");

    await selectModel(fake, "anthropic");
    expect(fake.latestStatus()).toBeUndefined();
    expect(fake.fetchCalls).toHaveLength(1);

    await selectModel(fake, "kimi-coding");
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.latestStatus()).toContain("5h");
  });

  it("does nothing without a UI (no fetch, no status)", async () => {
    const fake = makeFakePi({ hasUI: false });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.emit("agent_settled", { aborted: false });

    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.statuses).toHaveLength(0);
  });

  it("refreshes the bar when the agent settles", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(payloadWithFiveHour(70, 100))],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.emit("agent_settled", { aborted: false });

    // Second read: 30% remaining -> 2 cells, warning.
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.latestStatus()).toBe("<<dim:[>><<warning:##>><<dim:----]•5h>>");
  });

  it("times reads and status updates on the injected clock", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls[0]?.at).toBe(CLOCK_START);
    expect(fake.statuses[0]?.at).toBe(CLOCK_START);

    fake.clock.advance(90_000);
    await fake.emit("agent_settled", { aborted: false });
    expect(fake.fetchCalls[1]?.at).toBe(CLOCK_START + 90_000);
    expect(fake.statuses.at(-1)?.at).toBe(CLOCK_START + 90_000);

    // The fake clock is the only time source: nothing advanced on its own.
    expect(fake.clock.now()).toBe(CLOCK_START + 90_000);
  });

  it("keeps quiet when the network call fails", async () => {
    const fake = makeFakePi({ responses: [new Error("network down")] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.statuses).toHaveLength(0);
  });

  it("keeps quiet when the response is not ok", async () => {
    const fake = makeFakePi({ responses: [new Response("nope", { status: 500 })] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });

    expect(fake.statuses).toHaveLength(0);
  });

  it("uses the global fetch when no fetch is injected", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      calls.push(String(input));
      return jsonResponse(fixtureNormal);
    }) as typeof globalThis.fetch;
    const fake = makeFakePi();
    createKimiUsageExtension({ now: fake.clock.now })(fake.api);
    await fake.emit("session_start", { reason: "startup" });

    expect(calls).toEqual(["https://api.kimi.com/coding/v1/usages"]);
    expect(fake.latestStatus()).toContain("5h");
  });
});

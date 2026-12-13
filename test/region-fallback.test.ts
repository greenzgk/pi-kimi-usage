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
  activate,
  expireTtl,
  fixtureNormal,
  httpError,
  jsonResponse,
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
      expect(fake.fetchCalls.map((c) => c.url), String(status)).toEqual([
        PRIMARY_URL,
        FALLBACK_URL,
      ]);
      // The retry is THE SAME request: GET with the identical Bearer.
      expect(fake.fetchCalls[0]?.headers["authorization"], String(status)).toBe("Bearer fake-token-1");
      expect(fake.fetchCalls[1]?.method, String(status)).toBe("GET");
      expect(fake.fetchCalls[1]?.headers["authorization"], String(status)).toBe("Bearer fake-token-1");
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
      responses: [
        httpError(403),
        jsonResponse(fixtureNormal),
        jsonResponse(fixtureNormal),
      ],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([PRIMARY_URL, FALLBACK_URL]);

    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false });
    // The new attempt starts AT the proven host: no new .com request at all.
    expect(fake.fetchCalls.map((c) => c.url)).toEqual([
      PRIMARY_URL,
      FALLBACK_URL,
      FALLBACK_URL,
    ]);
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

/**
 * Shared activation + fixture helpers for the behavior tests that drive the
 * extension through its public entry seam (fake-pi). Kept out of the test
 * files so refresh-policy and footer-bar assert through identical wiring.
 */
import { readFileSync } from "node:fs";
import { createKimiUsageExtension } from "../src/kimi-usage.ts";
import type { FakePi } from "./fake-pi.ts";

/**
 * The extension renders panel reset times with LOCAL Date methods on the
 * epoch instant (#7 decision: the user wall clock wins over the API zone).
 * Pinning the suite process to UTC makes those strings deterministic on every
 * host; the extension itself stays timezone-agnostic.
 */
process.env.TZ = "UTC";

export const fixtureNormal = readFileSync(
  new URL("./fixtures/usages-normal.json", import.meta.url),
  "utf8",
);

/** Activate the extension on the fake pi, wired to its fake fetch and fake clock. */
export function activate(fake: FakePi): void {
  createKimiUsageExtension({ fetch: fake.fetch, now: fake.clock.now })(fake.api);
}

/** Set the active model and fire model_select (the event pi emits on model changes). */
export async function selectModel(fake: FakePi, provider: string, id = "model"): Promise<void> {
  fake.setModel(provider, id);
  await fake.emit("model_select", { model: fake.ctx.model, source: "fake" });
}

export function jsonResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

/**
 * Footer strings the current fixture renders: 85% remaining (accent fill) and
 * 30% remaining (warning fill), exactly as the fake theme tags them.
 */
export const BAR_85 = "<<dim:[>><<accent:#####>><<dim:-]•5h>>";
export const BAR_30 = "<<dim:[>><<warning:##>><<dim:----]•5h>>";

/**
 * The broken footer bar (#4): what replaces the bar whenever the usage read
 * failed (story 16). Exactly FOOTER_CELLS question marks, error-colored fill,
 * dim brackets and label.
 */
export const BAR_ERROR = "<<dim:[>><<error:??????>><<dim:]•5h>>";

/** HTTP error fixture (#4): a response with `status` and an inert JSON body. */
export function httpError(
  status: number,
  body = JSON.stringify({ error: { message: "fake failure" } }),
): Response {
  return new Response(body, { status });
}

/** Mirror of REFRESH_TTL_MS: advancing this far closes every prior gate window. */
export const REFRESH_TTL = 60_000;

/** Move the fake clock past the refresh TTL (attempt and result windows). */
export function expireTtl(fake: FakePi): void {
  fake.clock.advance(REFRESH_TTL);
}

/** Payload with the 5h row rewritten; remaining = limit - used. */
export function payloadWithFiveHour(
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

/** Panel title - mirrors PANEL_TITLE in src; one source for both panel test files (#8 tidy). */
export const TITLE = "Kimi usage";

/**
 * One panel row exactly as rendered: name padStart(width) -> " -> " -> 20-cell
 * bar -> " -> " -> percent padStart(4) -> optional " -> resets ..." column. The
 * fake theme tags colors (see fake-pi fg). Shared by usage-panel.test.ts and
 * panel-details.test.ts (#8 tidy: it was duplicated between them).
 */
export function row(
  label: string,
  width: number,
  role: string,
  fill: number,
  pct: string,
  reset?: string,
): string {
  return (
    `${label.padStart(width)} → ` +
    `<<${role}:${"▰".repeat(fill)}>><<dim:${"▱".repeat(20 - fill)}>> → ${`${pct}%`.padStart(4)}` +
    (reset === undefined ? "" : ` → ${reset}`)
  );
}

/** The two region hosts' full usage URLs - one source for the host pins (#8 tidy). */
export const PRIMARY_URL = "https://api.kimi.com/coding/v1/usages";
export const FALLBACK_URL = "https://api.kimi.ai/coding/v1/usages";
/** Authorization header the fake's default auth (apiKey "fake-token-1") produces. */
export const FAKE_BEARER = "Bearer fake-token-1";

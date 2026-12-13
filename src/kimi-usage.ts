/**
 * pi-kimi-usage - show the Kimi Code 5-hour usage window in the pi status bar.
 *
 * Ticket 2 scope: extension scaffold + fake-pi test harness + footer 5h bar.
 * Refresh policy / TTL / single-flight / timeout: ticket 3.
 * Error state + model-switch gating hardening: ticket 4.
 * Region fallback (api.kimi.ai sticky host): ticket 5.
 * /kimi-usage detail panel: tickets 6-7.
 *
 * Design notes:
 * - Single buildless TS module, intended to be symlinked into ~/.pi/agent/extensions/.
 * - All configuration lives in the constants block below.
 * - Full wire-format parsing (all windows, summary, boosterWallet) lands behind this
 *   same public entry seam in ticket 3; ticket 2 validates the response shape and
 *   extracts only the 5h window.
 * - pi theme tokens have no literal "yellow"/"red": the spec colors map to the
 *   "warning" and "error" theme tokens (rendered yellow/red by the default theme).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ----------------------------------------------------------------- constants ---
const PROVIDER_ID = "kimi-coding";
const PRIMARY_HOST = "https://api.kimi.com";
const USAGE_PATH = "/coding/v1/usages";
const STATUS_KEY = "kimi-usage";
const FOOTER_CELLS = 6;
/** Remaining-percent thresholds: >50 accent; 20..=50 warning (spec yellow); <20 error (spec red). */
const ACCENT_ABOVE = 50;
const ERROR_BELOW = 20;
const LABEL_5H = "5h";
/** A 5-hour window may arrive as TIME_UNIT_HOUR/5 or TIME_UNIT_MINUTE/300. */
const FIVE_HOURS_MINUTES = 300;

// -------------------------------------------------------------- wire response --
interface UsageWindowJson {
  name?: unknown;
  duration?: unknown;
  timeUnit?: unknown;
}

interface UsageDetailJson {
  used?: unknown;
  limit?: unknown;
  resetTime?: unknown;
}

interface UsageLimitJson {
  window?: UsageWindowJson;
  detail?: UsageDetailJson;
}

interface UsagePayloadJson {
  limits?: unknown;
}

/** Parsed 5h view (the full UsageWindow model, incl. resetAt, is ticket 3). */
interface FiveHourView {
  remainingPercent: number;
}

function nonnegativeInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.trunc(v);
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  return undefined;
}

/** True when this limit row is the 5-hour window (hour/5 or minute/300 spellings). */
function isFiveHourRow(w: UsageWindowJson): boolean {
  const duration = nonnegativeInt(w.duration);
  if (duration === undefined) return false;
  const unit = typeof w.timeUnit === "string" ? w.timeUnit.toLowerCase() : "";
  if (unit.includes("hour")) return duration === 5;
  if (unit.includes("minute")) return duration === FIVE_HOURS_MINUTES;
  return false;
}

/**
 * Locate the 5h window and compute remaining percent (clamped to 0..100; a
 * non-positive limit reads as 0). Returns undefined when the payload is unusable
 * or carries no 5h window.
 */
function parseFiveHour(payload: unknown): FiveHourView | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const limits = (payload as UsagePayloadJson).limits;
  if (!Array.isArray(limits)) return undefined;
  for (const row of limits as UsageLimitJson[]) {
    const w = row?.window;
    if (!w || !isFiveHourRow(w)) continue;
    const used = nonnegativeInt(row?.detail?.used);
    const limit = nonnegativeInt(row?.detail?.limit);
    if (used === undefined || limit === undefined) continue;
    const remaining = Math.max(0, limit - used);
    const pct = limit > 0 ? Math.min(100, Math.max(0, (remaining / limit) * 100)) : 0;
    return { remainingPercent: pct };
  }
  return undefined;
}

// --------------------------------------------------------------- footer render --
function fillColorRole(remainingPercent: number): "accent" | "warning" | "error" {
  if (remainingPercent > ACCENT_ABOVE) return "accent";
  if (remainingPercent >= ERROR_BELOW) return "warning";
  return "error";
}

function renderFooterBar(theme: ExtensionContext["ui"]["theme"], remainingPercent: number): string {
  const fill = Math.min(
    FOOTER_CELLS,
    Math.max(0, Math.round((remainingPercent / 100) * FOOTER_CELLS)),
  );
  const color = fillColorRole(remainingPercent);
  return (
    theme.fg("dim", "[") +
    theme.fg(color, "#".repeat(fill)) +
    theme.fg("dim", "-".repeat(FOOTER_CELLS - fill) + "]•" + LABEL_5H)
  );
}

// --------------------------------------------------------------------- header --
function headerValue(headers: unknown, wanted: string): string | undefined {
  if (headers === null || typeof headers !== "object") return undefined;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() === wanted && typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return undefined;
}

/**
 * Bearer token for the usage call. pi resolves kimi-coding auth into auth.apiKey
 * or an authorization header; an "authorization" header already carrying a scheme
 * is used verbatim.
 */
function bearerToken(apiKey: string | undefined, headers: unknown): string | undefined {
  const raw =
    apiKey !== undefined && apiKey.trim() !== ""
      ? apiKey.trim()
      : headerValue(headers, "authorization")?.trim();
  if (!raw) return undefined;
  return raw.toLowerCase().startsWith("bearer ") ? raw.slice(7).trim() : raw;
}

function normalizeHost(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ extension --
export interface KimiUsageExtensionDeps {
  /** Injectable fetch for tests; defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
}

export function createKimiUsageExtension(deps: KimiUsageExtensionDeps = {}) {
  const doFetch = deps.fetch;

  return function kimiUsageExtension(pi: ExtensionAPI): void {
    let lastKimiActive = false;

    const refresh = async (ctx: ExtensionContext): Promise<void> => {
      if (!ctx.hasUI) return;
      if (ctx.model?.provider !== PROVIDER_ID) {
        if (lastKimiActive) ctx.ui.setStatus(STATUS_KEY, undefined);
        lastKimiActive = false;
        return;
      }
      lastKimiActive = true;

      const authResult = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
      if (!authResult) return; // ticket 4: signed-out / re-auth notification
      const bearer = bearerToken(authResult.auth?.apiKey, authResult.auth?.headers);
      if (!bearer) return; // ticket 4: error state

      const host = normalizeHost(authResult.auth?.baseUrl) ?? PRIMARY_HOST;
      let response: Response;
      try {
        response = await (doFetch ?? fetch)(host + USAGE_PATH, {
          method: "GET",
          headers: { authorization: `Bearer ${bearer}` },
        });
      } catch {
        return; // ticket 4: error state
      }
      if (!response.ok) return; // ticket 4: status -> message mapping

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return;
      }
      const view = parseFiveHour(payload);
      if (!view) return;
      ctx.ui.setStatus(STATUS_KEY, renderFooterBar(ctx.ui.theme, view.remainingPercent));
    };

    pi.on("session_start", (_event, ctx) => void refresh(ctx));
    pi.on("model_select", (_event, ctx) => void refresh(ctx));
    // Ticket 3 wires this to the real refresh policy (TTL/single-flight); ticket 2
    // keeps the bar fresh once the model settles a turn.
    pi.on("agent_settled", (_event, ctx) => void refresh(ctx));
  };
}

export default createKimiUsageExtension();

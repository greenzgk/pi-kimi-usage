/**
 * pi-kimi-usage - show the Kimi Code 5-hour usage window in the pi status bar.
 *
 * Ticket 2 scope: extension scaffold + fake-pi test harness + footer 5h bar +
 * full wire-format parsing behind the public entry (cached read for the later
 * panel). Refresh policy (TTL cache, single-flight, 15s deadline): ticket 3.
 * Error state + model-switch gating hardening: ticket 4 (broken bar on any
 * failed read, last-outcome-wins persistence; see the footerError decision).
 * Region fallback (api.kimi.ai sticky host): ticket 5.
 * /kimi-usage snapshot panel: ticket 6 (panel details: ticket 7).
 *
 * Design notes:
 * - Single buildless TS module, intended to be symlinked into ~/.pi/agent/extensions/.
 * - All configuration lives in the constants block below.
 * - parseUsagePayload() normalizes the whole /coding/v1/usages payload
 *   ({ summary, windows[], boosterCents? }); the footer only renders the 5h
 *   window, while the full parsed read stays cached for the ticket 6-7 panel.
 * - pi theme tokens have no literal "yellow"/"red": the spec colors map to the
 *   "warning" and "error" theme tokens (rendered yellow/red by the default theme).
 * - Region fallback (#5): a read EXCHANGE starts at the sticky host - primary
 *   until some host has proven itself - and if that host answers non-2xx the
 *   SAME request goes ONCE to the other region host with the same Bearer, so
 *   an international membership works with zero configuration. Documented
 *   decisions: a transport throw is NOT retried on the other host (the ticket
 *   trigger is a REFUSED request; a connect failure means no network, where a
 *   second host buys nothing); the 15s deadline bounds the whole exchange, not
 *   each fetch; stickiness follows the last SUCCESSFUL read only - a both-fail,
 *   abandoned or past-deadline exchange leaves it unchanged; the sticky host is
 *   process-lifetime state (module instance), reset by nothing.
 * - Panel (#6, force/join semantics since #8): /kimi-usage renders a static
 *   snapshot widget above the editor. Documented decisions: every invocation
 *   forces a FRESH exchange (the TTL never makes the command serve from
 *   cache); if a read is already in flight the command JOINS it, and the
 *   panel renders when that read lands - including a read abandoned mid-
 *   await, which falls through to the generic cause row instead of rendering
 *   nothing (#8-A). Re-invoking hides the panel; a new agent turn starting
 *   while the command awaits cancels the pending open via the turn-epoch
 *   guard (#8-B). A late background read never updates an open panel - that
 *   is what "static snapshot" means - late arrivals move the footer only.
 *   A failed read shows "usage unavailable" or a per-cause row (#7 + #8-C).
 *   The panel resolves kimi auth directly so it works under ANY model; the
 *   footer stays kimi-only (panel reads skip the model gate; footer renders
 *   keep guarding internally).
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// ----------------------------------------------------------------- constants ---
// ONE tunables block (#8): thresholds, widths and read timing landed across
// tickets 2-7 and are grouped here on purpose. Spec decision: no user
// configuration - these constants ARE the config.
/** Remaining-percent thresholds: >50 accent; 20..=50 warning (spec yellow); <20 error (spec red). */
const ACCENT_ABOVE = 50;
const ERROR_BELOW = 20;
/** Bar widths in cells: the compact footer bar, and the panel's snapshot bars. */
const FOOTER_CELLS = 6;
const PANEL_CELLS = 20;
/** Width of the panel percent column (padStart(4) renders "  85%" style). */
const PANEL_PERCENT_WIDTH = 4;
/**
 * Refresh policy (#3): at most one read ATTEMPT per this TTL - counted from
 * the start of the last attempt, success or failure alike, so a failing API
 * cannot turn trigger storms into retry storms (user story 7). A trigger that
 * starts no request still re-renders the footer's last outcome inside this
 * TTL: the broken bar when the latest attempt failed, else the last successful
 * read while it is fresh, so the bar stays visible (#4).
 */
const REFRESH_TTL_MS = 60_000;
/**
 * Request deadline (#3): a read taking this long or longer is abandoned as a
 * failed read. Deliberately implemented WITHOUT timers: elapsed time is compared
 * against the injected clock at observation points instead of being scheduled -
 * a trigger that finds the in-flight read past deadline aborts and counts it
 * failed before deciding what to do next, and a read that completes past its
 * deadline is counted failed on completion. A hung request with no later trigger
 * is reclaimed by its own late completion; nothing is ever scheduled, so idle
 * time costs zero work (fake-clock test proves this). Since #5 the deadline
 * bounds the whole multi-host EXCHANGE (primary plus a possible fallback),
 * not one fetch: both hosts share this single budget.
 */
const REQUEST_TIMEOUT_MS = 15_000;
const PROVIDER_ID = "kimi-coding";
const PRIMARY_HOST = "https://api.kimi.com";
/** Region fallback host (#5): tried once when the sticky host answers non-2xx. */
const FALLBACK_HOST = "https://api.kimi.ai";
const USAGE_PATH = "/coding/v1/usages";
const STATUS_KEY = "kimi-usage";
const LABEL_5H = "5h";
/** Panel (#6): widget key and title. */
const PANEL_WIDGET_KEY = "kimi-usage";
const PANEL_TITLE = "Kimi usage";
/** Minimal failure row; per-cause reasons ("login required", HTTP statuses) are #7. */
const PANEL_UNAVAILABLE = "usage unavailable";
/** Row template from the spec story - "name -> bar ->  85%" with literal arrow separators. */
const PANEL_SEPARATOR = " → ";
/** Panel (#7): reset column word, and the threshold AT which the date form starts ("resets Mon D"). */
const RESET_WORD = "resets";
const RESET_DATE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
/** English month abbreviations for the date form - the UI language is English, and this keeps the label locale-independent. */
const MONTH_ABBREVIATIONS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
/** Panel (#7): booster wallet line, e.g. "booster 12.34 USD". */
const BOOSTER_WORD = "booster";
const BOOSTER_CURRENCY = "USD";
/**
 * Panel (#7): mapped failure cause rows, shown in place of the generic
 * "usage unavailable". Only the causes the API contract names get a row:
 * 401 (auth rejected), 402/403 (quota/entitlement), transport failure.
 * Everything else - other non-2xx (500 and friends), an unreadable or
 * non-usage body, a read past the deadline, an abandoned read - stays
 * GENERIC: inventing "server error"/"timeout" wording would over-claim what
 * a failed read actually distinguishes (a slow success and a slow failure
 * look identical to us), and the footer already carries every failure.
 */
const CAUSE_LOGIN = "login required";
const CAUSE_QUOTA = "quota unavailable";
const CAUSE_NETWORK = "network unreachable";
/** Derived window label when the payload has no name: duration + unit suffix (45m, 5h, 30d, 1w). */
const UNIT_SUFFIX: Record<UsageUnit, string> = { minute: "m", hour: "h", day: "d", week: "w" };
/** Booster balance is fixed-point: 1e6 units per cent. */
const FIXED_POINT_CENTS = 1_000_000;

// ------------------------------------------------------------- parsed model ---
export type UsageUnit = "minute" | "hour" | "day" | "week";

/** One normalized usage window (spec reader contract). */
export interface UsageWindow {
  name?: string;
  duration: number;
  unit: UsageUnit;
  used: number;
  limit: number;
  remainingPercent: number;
  resetAt?: string;
}

/** Full normalized read: summary window, per-limit windows, booster balance. */
export interface UsageRead {
  summary: UsageWindow | null;
  windows: UsageWindow[];
  boosterCents?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

function nameFrom(value: Record<string, unknown>): string | undefined {
  return typeof value.name === "string" && value.name !== "" ? value.name : undefined;
}

function resetAtFrom(value: Record<string, unknown>): string | undefined {
  return typeof value.resetTime === "string" && value.resetTime !== ""
    ? value.resetTime
    : undefined;
}

/** "TIME_UNIT_HOUR" -> "hour"; anything else has no unit. */
function normalizeUnit(value: unknown): UsageUnit | undefined {
  switch (value) {
    case "TIME_UNIT_MINUTE":
      return "minute";
    case "TIME_UNIT_HOUR":
      return "hour";
    case "TIME_UNIT_DAY":
      return "day";
    case "TIME_UNIT_WEEK":
      return "week";
    default:
      return undefined;
  }
}

/** Normalize {duration,timeUnit}; whole-hour minute spellings fold to hours. */
function windowFrom(value: unknown): { duration: number; unit: UsageUnit } | undefined {
  if (!isRecord(value)) return undefined;
  const duration = integer(value.duration);
  const unit = normalizeUnit(value.timeUnit);
  if (duration === undefined || duration <= 0 || unit === undefined) return undefined;
  if (unit === "minute" && duration >= 60 && duration % 60 === 0) {
    return { duration: duration / 60, unit: "hour" };
  }
  return { duration, unit };
}

/**
 * One usage row -> UsageWindow. used/limit may arrive as numbers or numeric
 * strings and are clamped to >= 0; a row missing both is dropped, as is a row
 * without a usable window (UsageWindow requires duration + unit).
 */
function usageRow(
  detail: unknown,
  name: string | undefined,
  window: { duration: number; unit: UsageUnit } | undefined,
): UsageWindow | null {
  if (!isRecord(detail)) return null;
  const used = integer(detail.used);
  const limit = integer(detail.limit);
  if (used === undefined && limit === undefined) return null;
  if (window === undefined) return null;
  const normUsed = Math.max(0, used ?? 0);
  const normLimit = Math.max(0, limit ?? 0);
  const remaining = Math.max(0, normLimit - normUsed);
  const remainingPercent =
    normLimit > 0 ? Math.min(100, Math.max(0, (remaining / normLimit) * 100)) : 0;
  const row: UsageWindow = {
    ...(name === undefined ? {} : { name }),
    duration: window.duration,
    unit: window.unit,
    used: normUsed,
    limit: normLimit,
    remainingPercent,
  };
  const resetAt = resetAtFrom(detail);
  if (resetAt !== undefined) row.resetAt = resetAt;
  return row;
}

function fixedPointToCents(value: number): number {
  const cents = value / FIXED_POINT_CENTS;
  if (cents > 0 && cents < 1) return 1;
  return Math.round(cents);
}

/** Booster wallet -> remaining balance in cents; undefined when there is none. */
function boosterCentsFrom(wallet: unknown): number | undefined {
  if (!isRecord(wallet) || !isRecord(wallet.balance)) return undefined;
  if (wallet.balance.type !== "BOOSTER") return undefined;
  const amount = integer(wallet.balance.amount);
  if (amount === undefined || amount <= 0) return undefined;
  const amountLeft = integer(wallet.balance.amountLeft);
  return amountLeft === undefined ? 0 : fixedPointToCents(amountLeft);
}

/**
 * Normalize the /coding/v1/usages wire payload into the reader contract.
 * Returns null when the payload is not an object at all (unusable response body).
 * Quirks kept deliberately (they are what the endpoint sends): numeric strings
 * coerce, whole-hour minute windows fold to hours, and a summary row without a
 * usable window is treated as the default 1-week window.
 */
export function parseUsagePayload(payload: unknown): UsageRead | null {
  if (!isRecord(payload)) return null;

  let summary: UsageWindow | null = null;
  if (isRecord(payload.usage)) {
    summary = usageRow(
      payload.usage,
      nameFrom(payload.usage),
      windowFrom(payload.usage.window) ?? { duration: 1, unit: "week" },
    );
  }

  const windows: UsageWindow[] = [];
  if (Array.isArray(payload.limits)) {
    for (const item of payload.limits as unknown[]) {
      if (!isRecord(item)) continue;
      const row = usageRow(item.detail, nameFrom(item), windowFrom(item.window));
      if (row !== null) windows.push(row);
    }
  }

  const boosterCents = boosterCentsFrom(payload.boosterWallet);
  return {
    summary,
    windows,
    ...(boosterCents === undefined ? {} : { boosterCents }),
  };
}

// --------------------------------------------------------------- footer render --
function fillColorRole(remainingPercent: number): "accent" | "warning" | "error" {
  if (remainingPercent > ACCENT_ABOVE) return "accent";
  if (remainingPercent >= ERROR_BELOW) return "warning";
  return "error";
}

/** Fill-cell count for a remaining percent on a bar of `cells` cells: nearest cell count, clamped. */
function fillCells(remainingPercent: number, cells: number): number {
  return Math.min(cells, Math.max(0, Math.round((remainingPercent / 100) * cells)));
}

/** Footer frame: dim bracket + 5h label around the fill run and dim empty remainder. */
function footerFrame(
  theme: ExtensionContext["ui"]["theme"],
  fillRun: string,
  emptyRun: string,
): string {
  return theme.fg("dim", "[") + fillRun + theme.fg("dim", emptyRun + "]•" + LABEL_5H);
}

/**
 * Footer renders are gated on the ACTIVE model (#4): a read that completes
 * after the user switched to another provider must not (re)appear there.
 */
function kimiFooterActive(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === PROVIDER_ID;
}

function renderFooterBar(theme: ExtensionContext["ui"]["theme"], remainingPercent: number): string {
  const fill = fillCells(remainingPercent, FOOTER_CELLS);
  return footerFrame(
    theme,
    theme.fg(fillColorRole(remainingPercent), "#".repeat(fill)),
    "-".repeat(FOOTER_CELLS - fill),
  );
}

// ------------------------------------------------------------------ panel render --
/** Display label for a window: the payload's name if present, else duration+unit. */
function windowLabel(window: UsageWindow): string {
  return window.name ?? `${window.duration}${UNIT_SUFFIX[window.unit]}`;
}

/** 20-cell snapshot bar: the filled ▰ run carries the threshold role, empty ▱ are dim. */
function panelBar(theme: ExtensionContext["ui"]["theme"], remainingPercent: number): string {
  const fill = fillCells(remainingPercent, PANEL_CELLS);
  return (
    theme.fg(fillColorRole(remainingPercent), "▰".repeat(fill)) +
    theme.fg("dim", "▱".repeat(PANEL_CELLS - fill))
  );
}

/**
 * The row's reset column (#7), computed against the injected clock and rendered
 * with LOCAL Date methods on the epoch instant - documented decision: the user
 * wall clock wins over whatever zone the API stamps (the test suite pins
 * process.env.TZ, so expectations stay host-independent). Under 24h away:
 * "resets HH:MM", zero-padded 24h clock. From 24h: "resets Mon D" - exactly
 * 24h away belongs to the DATE form (inclusive boundary, pinned by tests).
 * Absent or unparsable resetTime: no column at all. A resetTime already past
 * counts as "under 24h away" and renders its clock form unchanged (the row
 * shows what the API stamped; deciding the window actually reset is the
 * payload's problem, not the panel's).
 */
function resetLabel(resetAt: string | undefined, nowMs: number): string | undefined {
  if (resetAt === undefined) return undefined;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs)) return undefined;
  const when = new Date(resetMs);
  if (resetMs - nowMs >= RESET_DATE_THRESHOLD_MS) {
    return `${RESET_WORD} ${MONTH_ABBREVIATIONS[when.getMonth()]} ${when.getDate()}`;
  }
  const hh = String(when.getHours()).padStart(2, "0");
  const mm = String(when.getMinutes()).padStart(2, "0");
  return `${RESET_WORD} ${hh}:${mm}`;
}

/**
 * Panel (#7): map a final refused HTTP status to its cause row. Only the
 * contract-named statuses map; undefined means the generic row. 418 stays
 * generic on purpose - a whimsical 4xx is not a named failure mode.
 */
function causeForStatus(status: number): string | undefined {
  if (status === 401) return CAUSE_LOGIN;
  if (status === 402 || status === 403) return CAUSE_QUOTA;
  return undefined;
}

/**
 * Booster wallet line (#7). boosterCents is INTEGER cents - the parser already
 * converted the fixed-point balance, rounding fractional cents to nearest and
 * keeping a positive sub-cent remainder as one cent (fixedPointToCents) - so
 * cents/100 printed with toFixed(2) is exact at cent scale and never re-rounds
 * a fraction (documented rounding decision).
 */
function boosterLine(boosterCents: number): string {
  return `${BOOSTER_WORD} ${(boosterCents / 100).toFixed(2)} ${BOOSTER_CURRENCY}`;
}

/**
 * Snapshot rows: title, then the summary row (the payload's monthly aggregate,
 * when present) and one row per limit window. Names are padStart-aligned to the
 * widest label and percents padded to PANEL_PERCENT_WIDTH, so mixed rows right-align:
 * "usage → ▰▰▱... →  88%". Rows carrying a usable resetAt get the reset column
 * (#7): "... →  88% → resets 21:45". Zero-length runs still render (empty tag),
 * matching the footer's run rendering.
 */
function panelLines(
  theme: ExtensionContext["ui"]["theme"],
  usage: UsageRead,
  nowMs: number,
): string[] {
  const rows = usage.summary === null ? usage.windows : [usage.summary, ...usage.windows];
  const nameWidth = rows.reduce((widest, row) => Math.max(widest, windowLabel(row).length), 0);
  return [
    PANEL_TITLE,
    ...rows.map((row) => {
      const percent = `${Math.round(row.remainingPercent)}%`;
      const reset = resetLabel(row.resetAt, nowMs);
      return (
        windowLabel(row).padStart(nameWidth) +
        PANEL_SEPARATOR +
        panelBar(theme, row.remainingPercent) +
        PANEL_SEPARATOR +
        percent.padStart(PANEL_PERCENT_WIDTH) +
        (reset === undefined ? "" : PANEL_SEPARATOR + reset)
      );
    }),
    // Booster wallet line (#7): only for a positive balance; absent/zero shows
    // no line at all (an empty wallet is not headroom worth reporting).
    ...(usage.boosterCents !== undefined && usage.boosterCents > 0
      ? [boosterLine(usage.boosterCents)]
      : []),
  ];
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

// ------------------------------------------------------------------ extension --
export interface KimiUsageExtensionDeps {
  /** Injectable fetch for tests; defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Controllable clock (epoch ms) for TTL/refresh timing tests; defaults to Date.now. */
  now?: () => number;
}

export function createKimiUsageExtension(deps: KimiUsageExtensionDeps = {}) {
  const doFetch = deps.fetch;
  const now = deps.now ?? ((): number => Date.now());

  return function kimiUsageExtension(pi: ExtensionAPI): void {
    let lastKimiActive = false;
    /** Last successful read: full parsed payload + clock stamp. Panel (#6/#7) reads this. */
    let lastRead: { usage: UsageRead; readAt: number } | undefined;
    /**
     * Footer error state (#4). Set when a read attempt fails, cleared when one
     * succeeds - so it always describes the LATEST outcome. Decision (#4):
     * last-outcome-wins. While set, every footer render shows the broken bar,
     * including re-renders from suppressed in-TTL triggers (model switch back,
     * settled during an in-flight read), and the broken bar persists until a
     * successful read replaces it. Rationale: story 16 promises the broken bar
     * 'whenever the usage read fails' - re-showing a stale success after the
     * latest attempt failed would claim data the API just refused (a 402 quota
     * exhaustion shown under an '85% left' bar is exactly the ambiguity this
     * ticket removes). A suppressed trigger must never re-trigger or bypass the
     * attempt gate either: the error state changes what it RENDERS, not whether
     * it requests.
     */
    let footerError = false;
    /**
     * Panel (#7): display text of the failure cause for the LATEST failed
     * read, set alongside footerError by failFooter and cleared by any
     * success. Undefined for unmapped failures - the panel then renders the
     * generic "usage unavailable". Like footerError it describes the latest
     * outcome; the panel command always performs a read (force, #7), so a
     * failed panel always shows the cause of THAT read, never an older one.
     */
    let failureCause: string | undefined;
    /**
     * Single-flight marker (#3): set for the whole read operation (auth + fetch +
     * parse) so concurrent triggers start no second request. Cleared when the
     * read finishes; a past-deadline read is abandoned by the next trigger, which
     * aborts its controller and clears this record. Late completions of an
     * abandoned read are ignored via the token guard (no stale cache/render).
     */
    let inflight:
      | { token: object; startedAt: number; controller: AbortController; done: Promise<void> }
      | undefined;
    /** Start time of the last read attempt, success OR failure (#3 story 7). */
    let lastAttemptAt: number | undefined;
    /**
     * The sticky host (#5): whichever host last COMPLETED a successful read,
     * for the process lifetime - this closure IS the module instance, so
     * sessions ending, model switches and failed reads never reset it, and
     * nothing else writes it (no config, no UI). Attempts start here; until any
     * host has proven itself that is PRIMARY_HOST. A failed exchange changes
     * nothing: stickiness only ever follows success.
     */
    let stickyHost = PRIMARY_HOST;

    const pastDeadline = (startedAt: number): boolean => now() - startedAt >= REQUEST_TIMEOUT_MS;
    /** The last successful read while still inside the TTL, else undefined. */
    const freshRead = (): UsageRead | undefined =>
      lastRead !== undefined && now() - lastRead.readAt < REFRESH_TTL_MS
        ? lastRead.usage
        : undefined;

    /**
     * Whether the footer currently shows one of OUR renders (#8). Tracking it
     * lets a SUCCESSFUL read with no 5h window clear a stale bar (e.g. the
     * broken bar left by the previous failed read) instead of silently leaving
     * it up - while still never writing before the first renderable outcome
     * (footer-bar: a first read without a 5h window leaves no trace at all).
     */
    let footerShown = false;
    /**
     * Render the cached/successful read's 5h window into the footer. A success
     * whose payload carries no 5h window CLEARS a stale bar (#8): the latest
     * outcome is success, so an old broken bar would claim a failure that was
     * just disproven.
     */
    const renderFooterFromRead = (ctx: ExtensionContext, usage: UsageRead): void => {
      if (!kimiFooterActive(ctx)) return; // not our row to draw or clear
      const five = usage.windows.find((w) => w.duration === 5 && w.unit === "hour");
      if (five === undefined) {
        if (footerShown) {
          ctx.ui.setStatus(STATUS_KEY, undefined);
          footerShown = false;
        }
        return;
      }
      ctx.ui.setStatus(STATUS_KEY, renderFooterBar(ctx.ui.theme, five.remainingPercent));
      footerShown = true;
    };
    /**
     * The broken footer bar (#4, story 16): [??????]•5h - a failed read means
     * the data behind the bar is broken, and silence must never be ambiguous.
     * Lossy on purpose: the exact cause belongs to the panel (#7), never the
     * footer.
     */
    const renderFooterError = (ctx: ExtensionContext): void => {
      if (!kimiFooterActive(ctx)) return;
      ctx.ui.setStatus(
        STATUS_KEY,
        footerFrame(ctx.ui.theme, ctx.ui.theme.fg("error", "?".repeat(FOOTER_CELLS)), ""),
      );
      footerShown = true;
    };

    /**
     * A read attempt just failed (#4): mark the footer's latest outcome broken
     * and show the broken bar. Never touches the attempt gate or the success
     * cache - the gate already counts this attempt (lastAttemptAt was set at
     * its start), so a failed read cannot re-trigger or bypass the throttle.
     */
    const failFooter = (ctx: ExtensionContext, cause?: string): void => {
      footerError = true;
      failureCause = cause; // #7: panel display text; undefined keeps the generic row
      renderFooterError(ctx);
    };

    /**
     * Re-render the footer for a trigger that starts no request (#4 decision:
     * last outcome wins). The broken bar when the latest attempt failed - a
     * suppressed trigger must not revive a success the failed attempt
     * dethroned - else the last successful read while it is still fresh, so a
     * model switch back shows the bar immediately.
     */
    const renderLastOutcome = (ctx: ExtensionContext): void => {
      if (footerError) {
        renderFooterError(ctx);
        return;
      }
      const cached = freshRead();
      if (cached !== undefined) renderFooterFromRead(ctx, cached);
    };

    /**
     * Policy-gated read (#3/#4/#5) shared by the event triggers and the panel
     * command. The `force` option is reserved for the user-initiated command (#7):
     * the kimi-model entry gate is skipped (the command resolves kimi auth
     * directly, so it works while any model is active), and BOTH throttle
     * gates - the attempt window and the result TTL - are BYPASSED: a user
     * typing /kimi-usage asked for the current number, so the command always
     * performs the exchange. Decision (#7): when a read is already in flight,
     * a forced call JOINS it (awaits its completion) instead of queueing a
     * second request - single-flight stays single. The forced read still
     * stamps lastAttemptAt, so the window keeps bounding every OTHER trigger
     * after it. A forced call renders no footer convenience output of its
     * own: the command handler renders the panel from the resulting state.
     * Real renders (a read's own success/failure) still update the footer,
     * whose own kimi gate keeps a forced read under a foreign model from
     * touching it.
     */
    const refresh = async (
      ctx: ExtensionContext,
      options: { force?: boolean } = {},
    ): Promise<void> => {
      const force = options.force === true;
      if (!ctx.hasUI) return;
      if (!force) {
        if (ctx.model?.provider !== PROVIDER_ID) {
          if (lastKimiActive) ctx.ui.setStatus(STATUS_KEY, undefined);
          lastKimiActive = false;
          footerShown = false; // the bar left the screen with the model (#8)
          return;
        }
        lastKimiActive = true;
      }

      if (inflight !== undefined) {
        if (!pastDeadline(inflight.startedAt)) {
          // Someone else already reads: no second request. A forced command
          // call (#7) joins that read - the panel renders its outcome once it
          // lands. An automatic trigger re-renders the last outcome (broken
          // bar, or the fresh success bar) so a model switch shows the right
          // bar immediately, then returns.
          if (force) await inflight.done;
          else renderLastOutcome(ctx);
          return;
        }
        // Past the 15s deadline: abandon it - abandoning IS the read failing
        // (#4): the footer's latest outcome is now broken, rendered below by
        // whichever path this trigger takes (a replacement attempt's own
        // outcome replaces it again when that read lands). The abandoned run
        // exits silently on its token guard whenever it lands - a late
        // success must not revive itself over the error state.
        inflight.controller.abort();
        inflight = undefined;
        footerError = true;
        failureCause = undefined; // an abandoned read is unmappable: generic row
      }

      if (!force) {
        // Attempt gate: at most one read per TTL since the last attempt START,
        // counted even when that attempt failed - a failing API (401, DNS) must
        // not turn every trigger into a fresh request. The suppressed trigger
        // still re-renders the last outcome (#4: error bar after a failure).
        if (lastAttemptAt !== undefined && now() - lastAttemptAt < REFRESH_TTL_MS) {
          renderLastOutcome(ctx);
          return;
        }
        // Result TTL: a successful read younger than 60s is rendered, no request
        // (reachable when the attempt gate is open but the cache is still fresh).
        // A failure always outranks the cache; footerError + a fresh success
        // cache is in fact unreachable (attempts are >= TTL apart, so the cache
        // of the read before a failed attempt has aged out), but the guard keeps
        // the error state first regardless.
        const cached = footerError ? undefined : freshRead();
        if (cached !== undefined) {
          renderFooterFromRead(ctx, cached);
          return;
        }
      }

      // The whole operation (auth + fetch + parse) is the single flight: marked
      // before the first await so no concurrent trigger can start a second read.
      const token = {};
      const startedAt = now();
      lastAttemptAt = startedAt;
      const controller = new AbortController();
      // #7: forced command calls await this to JOIN the read; resolved in the
      // finally below (also when abandoned), so every joiner wakes exactly once.
      let finishRead = (): void => {};
      const done = new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      inflight = { token, startedAt, controller, done };
      /** True once a later trigger has abandoned this run (or a new one owns the slot). */
      const abandoned = (): boolean => inflight?.token !== token;
      try {
        const authResult = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
        if (abandoned()) return; // abandoned; already counted failed
        // #4: signed-out / broken provider auth - the read failed before any
        // network call. Decision (#7): BOTH auth shapes map to 'login required' -
        // an unresolved provider auth and a resolved-but-bearer-less one are the
        // same user story (pi cannot sign a Kimi request), and the #4 comment
        // here already named this the panel's 'login required' case. The footer
        // contract stays lossy: broken bar either way.
        if (!authResult) {
          failFooter(ctx, CAUSE_LOGIN);
          return;
        }
        const bearer = bearerToken(authResult.auth.apiKey, authResult.auth.headers);
        if (!bearer) {
          failFooter(ctx, CAUSE_LOGIN); // #4/#7: resolved auth carries no usable bearer
          return;
        }

        // The read exchange (#5): sticky host first; if it answers non-2xx,
        // the SAME request goes once to the other region host with the same
        // Bearer. One AbortController covers both fetches, so abandonment
        // aborts whichever of them is in flight.
        const sendTo = (host: string): Promise<Response> =>
          (doFetch ?? fetch)(host + USAGE_PATH, {
            method: "GET",
            headers: { authorization: `Bearer ${bearer}` },
            signal: controller.signal,
          });
        /**
         * One host attempt in the exchange (#8 tidy, was duplicated per host):
         * GET `host` plus the shared bookkeeping - a superseded run exits
         * silently (the newer attempt owns the footer), and a transport throw
         * fails the read; our own abort was already counted failed at abandon
         * time (#4). Undefined means "already handled - caller must return".
         */
        const attempt = async (target: string): Promise<Response | undefined> => {
          try {
            const got = await sendTo(target);
            if (abandoned()) return undefined; // superseded: the newer attempt owns the footer
            return got;
          } catch {
            if (abandoned()) return undefined; // our own abort: counted failed at abandon time (#4)
            // #4 + #8-C: a named cause from earlier in the exchange outranks
            // the generic network row; only a pure transport story says network.
            failFooter(ctx, firstMappedCause ?? CAUSE_NETWORK);
            return undefined;
          }
        };
        let host = stickyHost; // sticky-or-primary (#5); set on success below
        /**
         * #8-C: the FIRST mapped cause seen in this exchange - the primary's
         * status, recorded before the fallback runs. When the exchange's FINAL
         * answer is unmapped (transport throw or unnamed status) this wins over
         * the generic reading: primary 401 + fallback unreachable is a 'login
         * required' story, not a network one. A mapped FINAL answer still wins
         * outright (#7: a later answer supersedes an earlier one).
         */
        let firstMappedCause: string | undefined;
        const first = await attempt(host);
        if (first === undefined) return; // failure rendered, or this run was superseded
        let response = first;
        if (!response.ok) {
          // #5: the host refused (any non-2xx). One retry, other region host.
          // The REQUEST_TIMEOUT_MS deadline bounds the WHOLE exchange, not each
          // fetch: primary and fallback share one budget, so if the first answer
          // already spent it, the exchange fails right here without spending a
          // second request. A fallback answer that lands late is failed on
          // completion by the same deadline check the single fetch used (#3).
          if (pastDeadline(startedAt)) {
            failFooter(ctx); // exchange budget spent: no fallback request
            return;
          }
          host = host === PRIMARY_HOST ? FALLBACK_HOST : PRIMARY_HOST;
          firstMappedCause = causeForStatus(response.status); // #8-C, see above
          const second = await attempt(host);
          if (second === undefined) return; // failure rendered, or this run was superseded
          response = second;
          // #4: ANY non-2xx (401, 402, 403 and friends) is a failed read -
          // here that means BOTH hosts refused. Decision (#7 + #8-C): the
          // FINAL answer's mapped cause wins outright (primary 401 + fallback
          // 402 is 'quota unavailable' - the last answer is what the user
          // would act on); when the final answer is unmapped, the FIRST mapped
          // cause of the exchange takes over instead of the generic row. The
          // footer stays lossy, so every refused status renders the same
          // broken bar.
          if (!response.ok) {
            failFooter(ctx, causeForStatus(response.status) ?? firstMappedCause);
            return;
          }
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          if (abandoned()) return; // our own abort: counted failed at abandon time (#4)
          // #4: body read failed - the read failed. #8-C: an unmapped 2xx
          // answer keeps the story an earlier refusal named.
          failFooter(ctx, firstMappedCause);
          return;
        }
        if (abandoned()) return;
        if (pastDeadline(startedAt)) {
          // #4: finished past the 15s deadline - the read failed: broken bar,
          // nothing cached (a slow answer is too old to trust either).
          failFooter(ctx);
          return;
        }
        const usage = parseUsagePayload(payload);
        if (usage === null) {
          // #4: an ok response whose body is not usage data is still a read
          // that failed to produce usage - broken bar, nothing cached. #8-C:
          // a mapped cause from earlier in the exchange survives this
          // unmapped final answer.
          failFooter(ctx, firstMappedCause);
          return;
        }
        lastRead = { usage, readAt: now() };
        stickyHost = host; // #5: the host that answered is now the sticky one
        footerError = false; // a success replaces the failure (see footerError)
        failureCause = undefined; // #7: no stale cause survives a success
        renderFooterFromRead(ctx, usage);
      } finally {
        if (inflight?.token === token) inflight = undefined;
        finishRead(); // wake every joiner of this read (#7)
      }
    };

    // ------------------------------------------------------------- panel (#6) ---
    /**
     * Snapshot panel visibility. Documented decisions (#6, amended by #7):
     * - The command handler AWAITS refresh(ctx, { force: true }) - a FORCED read (#7):
     *   every show performs the exchange, bypassing the attempt window and
     *   the result TTL (the typed command IS the cache-buster), and renders
     *   ONLY when the read lands - an open or absent panel is never pre-filled
     *   with stale data, and there is no loading row. Once shown, the panel
     *   is a static snapshot: reads that complete later update the footer
     *   only, never this widget.
     * - Invoking while a read is in flight (#7): the command JOINS that read
     *   (awaits it, no second request) and renders its outcome - superseding
     *   #6's silent no-op: a user asking deserves the answer the running read
     *   produces, not silence.
     * - A failed read shows the title + a cause row (#7: 'login required',
     *   'quota unavailable', 'network unreachable') or the generic
     *   "usage unavailable"; expired stale data is NOT shown on failure
     *   (honest over stale).
     * - #8: a turn starting while a forced read is pending CANCELS the panel
     *   open (turnEpoch check after the await) - the read still updates the
     *   footer when it lands, but a panel resurrected mid-turn would contradict
     *   the hide-on-agent_start lifecycle; and a join whose read was abandoned
     *   and replaced renders the generic cause row instead of staying silent.
     */
    let panelVisible = false;
    /**
     * Turn counter (#8-B): bumped by every agent_start. The panel command
     * captures it before forcing a read; if a turn starts while the read is
     * pending, the panel open is taken over - the panel's whole lifecycle is
     * "hidden while a turn runs", so painting when the read lands would
     * resurrect what agent_start just hid, mid-turn. The footer is unaffected:
     * it updates whenever a read lands, turn or not.
     */
    let turnEpoch = 0;
    const showPanel = (ctx: ExtensionContext, lines: string[]): void => {
      panelVisible = true;
      ctx.ui.setWidget(PANEL_WIDGET_KEY, lines, { placement: "aboveEditor" });
    };
    /** Idempotent: hiding a hidden - or never-shown - panel emits nothing at all. */
    const hidePanel = (ctx: ExtensionContext): void => {
      if (!panelVisible) return;
      panelVisible = false;
      ctx.ui.setWidget(PANEL_WIDGET_KEY, undefined);
    };

    pi.registerCommand("kimi-usage", {
      description: "Show a snapshot of Kimi Code usage windows above the editor",
      handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
        if (!ctx.hasUI) return; // print/headless mode: nothing to draw
        if (panelVisible) {
          hidePanel(ctx); // re-invoking hides
          return;
        }
        const epoch = turnEpoch; // #8-B: a turn starting during the read takes over
        await refresh(ctx, { force: true }); // force (#7): always a fresh exchange, or join
        if (turnEpoch !== epoch) return; // #8-B: a new turn started while we waited
        const cached = freshRead();
        if (cached !== undefined) {
          showPanel(ctx, panelLines(ctx.ui.theme, cached, now()));
          return;
        }
        // #8: a past-deadline abandonment may have handed the slot to a newer
        // read while we waited - that read owns the FOOTER from now on, but
        // the panel already owes the user an answer: the joined read failed,
        // so render the cause (generic when unmapped). The old early-return
        // on an active replacement read left the command silently doing
        // nothing - a user asking never gets silence.
        // #7: mapped cause when the failed read names one, else the generic row.
        showPanel(ctx, [PANEL_TITLE, failureCause ?? PANEL_UNAVAILABLE]);
      },
    });

    // Starting a new agent turn hides the snapshot (#6 acceptance) and takes
    // over any panel open still waiting on its read (#8-B).
    pi.on("agent_start", (_event, ctx) => {
      turnEpoch += 1;
      hidePanel(ctx);
    });

    // Fire-and-forget ON PURPOSE: real pi awaits each handler serially and
    // awaits the agent_settled emit before resolving idle. Returning the
    // refresh promise would make turn completion wait on the usage fetch and
    // starve the next trigger - the one that would abort a past-deadline read.
    // The test harness drains microtasks instead (fake-pi settle()).
    pi.on("session_start", (_event, ctx) => {
      void refresh(ctx).catch(() => {});
    });
    pi.on("model_select", (_event, ctx) => {
      void refresh(ctx).catch(() => {});
    });
    pi.on("agent_settled", (_event, ctx) => {
      void refresh(ctx).catch(() => {});
    });
  };
}

export default createKimiUsageExtension();

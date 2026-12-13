/**
 * pi extension showing the Kimi Code usage windows in the status bar: a 5h
 * bar refreshed on session start, model select, and agent settle, at most one
 * read per minute, preferring the region host that last succeeded.
 * /kimi-usage renders a static snapshot panel of every usage window above the
 * editor; each invocation forces a fresh read, joining one already in flight.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// All tunables: there is deliberately no user configuration - these constants are the config.
/** Used-percent thresholds: below 50 accent, 50 to 80 warning (yellow), above 80 error (red). */
const ACCENT_BELOW = 50;
const ERROR_ABOVE = 80;
/** Bar widths in cells: the compact footer bar, and the panel's snapshot bars. */
const FOOTER_CELLS = 6;
const PANEL_CELLS = 20;
/** Width of the panel percent column (padStart(4) renders "  85%" style). */
const PANEL_PERCENT_WIDTH = 4;
/** Minimum spacing between read attempts, counted from the last attempt's start, pass or fail, so a failing API cannot turn trigger storms into retry storms. */
const REFRESH_TTL_MS = 60_000;
/** Read deadline: a read at least this old is abandoned as failed; no timers - elapsed time is checked at observation points - and the budget bounds the whole two-host exchange, not one fetch. */
const REQUEST_TIMEOUT_MS = 15_000;
const PROVIDER_ID = "kimi-coding";
const PRIMARY_HOST = "https://api.kimi.com";
/** Region fallback host: tried once when the sticky host answers non-2xx. */
const FALLBACK_HOST = "https://api.kimi.ai";
const USAGE_PATH = "/coding/v1/usages";
const STATUS_KEY = "kimi-usage";
const LABEL_5H = "5h";
/** Snapshot panel widget key and title. */
const PANEL_WIDGET_KEY = "kimi-usage";
const PANEL_TITLE = "Kimi usage";
/** Generic panel failure row, shown when no specific cause is known. */
const PANEL_UNAVAILABLE = "usage unavailable";
/** Panel row separator between the name, bar, and percent columns. */
const PANEL_SEPARATOR = " → ";
/** Panel reset column: word prefix, and the distance at which the date form "resets Mon D" starts (inclusive). */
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
/** Booster wallet line words: "booster 12.34 USD". */
const BOOSTER_WORD = "booster";
const BOOSTER_CURRENCY = "USD";
/** Panel rows for the causes the API contract names (401, 402/403, transport failure); every other failure keeps the generic row so we never over-claim what a failed read distinguishes. */
const CAUSE_LOGIN = "login required";
const CAUSE_QUOTA = "quota unavailable";
const CAUSE_NETWORK = "network unreachable";
/** Derived window label when the payload has no name: duration + unit suffix (45m, 5h, 30d, 1w). */
const UNIT_SUFFIX: Record<UsageUnit, string> = { minute: "m", hour: "h", day: "d", week: "w" };
/** Booster balance is fixed-point: 1e6 units per cent. */
const FIXED_POINT_CENTS = 1_000_000;

export type UsageUnit = "minute" | "hour" | "day" | "week";

/** One normalized usage window. */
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

/** Map "TIME_UNIT_HOUR" to "hour"; anything else has no unit. */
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

/** Build one UsageWindow from a wire row: used/limit may be numbers or numeric strings, clamped to >= 0; a row missing both, or without a usable window, is dropped. */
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

/** Read the booster wallet's remaining balance in cents; undefined when there is none. */
function boosterCentsFrom(wallet: unknown): number | undefined {
  if (!isRecord(wallet) || !isRecord(wallet.balance)) return undefined;

  if (wallet.balance.type !== "BOOSTER") return undefined;

  const amount = integer(wallet.balance.amount);
  if (amount === undefined || amount <= 0) return undefined;

  const amountLeft = integer(wallet.balance.amountLeft);

  return amountLeft === undefined ? 0 : fixedPointToCents(amountLeft);
}

/**
 * Normalize the /coding/v1/usages payload into the reader contract; null when
 * the body is not an object. Quirks kept on purpose - numeric strings coerce,
 * whole-hour minutes fold to hours, a windowless summary defaults to 1 week.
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

function fillColorRole(usedPercent: number): "accent" | "warning" | "error" {
  if (usedPercent < ACCENT_BELOW) return "accent";

  if (usedPercent <= ERROR_ABOVE) return "warning";

  return "error";
}

/** Flip the internally stored remaining share into the displayed used share; the UI always speaks used (CONTEXT.md: Used is the display metric). */
function toUsed(remainingPercent: number): number {
  return 100 - remainingPercent;
}

/** Count the filled cells for a percent on a bar of `cells` cells, rounded and clamped. */
function fillCells(percent: number, cells: number): number {
  return Math.min(cells, Math.max(0, Math.round((percent / 100) * cells)));
}

/** Frame the footer bar: dim 5h label and brackets around the fill and empty runs; the used percent trails the closing bracket when a reading exists, and is absent on the broken bar. */
function footerFrame(
  theme: ExtensionContext["ui"]["theme"],
  fillRun: string,
  emptyRun: string,
  percentText?: string,
): string {
  const tail = percentText === undefined ? "]" : `] ${percentText}`;

  return theme.fg("dim", LABEL_5H + " [") + fillRun + theme.fg("dim", emptyRun + tail);
}

/** Test whether the active model is Kimi; footer renders gate on this so a completed read cannot repaint another provider's bar. */
function kimiFooterActive(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === PROVIDER_ID;
}

/** Render the 5h footer bar: fill and empty runs sized by the used share, followed by the used percent. */
function renderFooterBar(theme: ExtensionContext["ui"]["theme"], remainingPercent: number): string {
  const used = toUsed(remainingPercent);

  const fill = fillCells(used, FOOTER_CELLS);

  return footerFrame(
    theme,
    theme.fg(fillColorRole(used), "#".repeat(fill)),
    "-".repeat(FOOTER_CELLS - fill),
    `${Math.round(used)}%`,
  );
}

/** Return the display label: the payload name if present, else duration+unit. */
function windowLabel(window: UsageWindow): string {
  return window.name ?? `${window.duration}${UNIT_SUFFIX[window.unit]}`;
}

/** Render the 20-cell snapshot bar of the used share: the filled ▰ run takes the threshold role, the empty ▱ stay dim. */
function panelBar(theme: ExtensionContext["ui"]["theme"], usedPercent: number): string {
  const fill = fillCells(usedPercent, PANEL_CELLS);

  return (
    theme.fg(fillColorRole(usedPercent), "▰".repeat(fill)) +
    theme.fg("dim", "▱".repeat(PANEL_CELLS - fill))
  );
}

/**
 * Format the reset column against the injected clock, in the user's local wall
 * clock rather than the zone the API stamps. Under 24h away: "resets HH:MM";
 * from 24h (inclusive): "resets Mon D"; absent or unparsable resetAt: no column.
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
 * Map a refused HTTP status to its named cause row (401 login, 402/403 quota);
 * undefined keeps the generic row - an unnamed status is not a named failure mode.
 */
function causeForStatus(status: number): string | undefined {
  if (status === 401) return CAUSE_LOGIN;

  if (status === 402 || status === 403) return CAUSE_QUOTA;

  return undefined;
}

/** Render the booster wallet line from integer cents - the parser already rounded to whole cents, so toFixed(2) never re-rounds a fraction. */
function boosterLine(boosterCents: number): string {
  return `${BOOSTER_WORD} ${(boosterCents / 100).toFixed(2)} ${BOOSTER_CURRENCY}`;
}

/**
 * Build the snapshot rows: title, the summary row when present, then one row per
 * window, names and percents padded so columns right-align. Rows show the used
 * share (bar fill and percent, CONTEXT.md) in the threshold color; rows with a
 * usable resetAt get the reset column; zero-length runs still render, like the footer.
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
      const used = toUsed(row.remainingPercent);
      const percent = theme.fg(
        fillColorRole(used),
        `${Math.round(used)}%`.padStart(PANEL_PERCENT_WIDTH),
      );
      const reset = resetLabel(row.resetAt, nowMs);

      return (
        windowLabel(row).padStart(nameWidth) +
        PANEL_SEPARATOR +
        panelBar(theme, used) +
        PANEL_SEPARATOR +
        percent +
        (reset === undefined ? "" : PANEL_SEPARATOR + reset)
      );
    }),
    // Only a positive booster balance gets a line; an empty wallet is not headroom worth reporting.
    ...(usage.boosterCents !== undefined && usage.boosterCents > 0
      ? [boosterLine(usage.boosterCents)]
      : []),
  ];
}

/** Read a header value case-insensitively from a loosely typed headers bag. */
function headerValue(headers: unknown, wanted: string): string | undefined {
  if (headers === null || typeof headers !== "object") return undefined;

  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() === wanted && typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }

  return undefined;
}

/** Resolve the usage-call bearer from apiKey or an authorization header, stripping a leading Bearer scheme. */
function bearerToken(apiKey: string | undefined, headers: unknown): string | undefined {
  const raw =
    apiKey !== undefined && apiKey.trim() !== ""
      ? apiKey.trim()
      : headerValue(headers, "authorization")?.trim();
  if (!raw) return undefined;

  return raw.toLowerCase().startsWith("bearer ") ? raw.slice(7).trim() : raw;
}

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
    /** The last successful read (parsed payload + stamp); the panel reads this. */
    let lastRead: { usage: UsageRead; readAt: number } | undefined;
    /** Footer error state: set when a read attempt fails, cleared when one succeeds, so it always describes the latest outcome; while set every footer render shows the broken bar until a success replaces it. */
    let footerError = false;
    /** Display text of the failure cause for the latest failed read; undefined for unmapped failures, which render the generic row. */
    let failureCause: string | undefined;
    /**
     * Mark a read in flight for the whole operation (auth + fetch + parse) so
     * concurrent triggers start no second request; a past-deadline read is aborted
     * by the next trigger, and late completions of an abandoned read are ignored
     * via the token guard.
     */
    let inflight:
      | { token: object; startedAt: number; controller: AbortController; done: Promise<void> }
      | undefined;
    /** Start time of the last read attempt, success or failure. */
    let lastAttemptAt: number | undefined;
    /** Host that last completed a successful read, for the process lifetime; attempts start here, and only success changes it. */
    let stickyHost = PRIMARY_HOST;

    const pastDeadline = (startedAt: number): boolean => now() - startedAt >= REQUEST_TIMEOUT_MS;
    /** Get the last successful read while it is still inside the TTL, else undefined. */
    const freshRead = (): UsageRead | undefined =>
      lastRead !== undefined && now() - lastRead.readAt < REFRESH_TTL_MS
        ? lastRead.usage
        : undefined;

    /** Whether the footer currently shows one of our renders; lets a success with no 5h window clear a stale bar instead of leaving it up. */
    let footerShown = false;
    /** Render the read's 5h window into the footer; a success with no 5h window clears a stale bar, because the new success disproves it. */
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
    /** Render the broken footer bar: a failed read must never read as silence; the specific cause belongs to the panel, never the footer. */
    const renderFooterError = (ctx: ExtensionContext): void => {
      if (!kimiFooterActive(ctx)) return;

      ctx.ui.setStatus(
        STATUS_KEY,
        footerFrame(ctx.ui.theme, ctx.ui.theme.fg("error", "?".repeat(FOOTER_CELLS)), ""),
      );
      footerShown = true;
    };

    /** Record a failed read attempt: mark the footer's latest outcome broken and show the broken bar; the attempt gate already counted this attempt, so failures cannot bypass the throttle. */
    const failFooter = (ctx: ExtensionContext, cause?: string): void => {
      footerError = true;
      failureCause = cause; // panel display text; undefined keeps the generic row
      renderFooterError(ctx);
    };

    /** Re-render the footer for a trigger that starts no request: the broken bar when the latest attempt failed, else the last successful read while it is still fresh. */
    const renderLastOutcome = (ctx: ExtensionContext): void => {
      if (footerError) {
        renderFooterError(ctx);

        return;
      }

      const cached = freshRead();
      if (cached !== undefined) renderFooterFromRead(ctx, cached);
    };

    /**
     * Run one policy-gated read, shared by the event triggers and the panel
     * command. A forced call skips the kimi-model gate and both throttle gates,
     * and joins an in-flight read instead of starting a second request.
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
          footerShown = false; // the bar left the screen with the model

          return;
        }

        lastKimiActive = true;
      }

      if (inflight !== undefined) {
        if (!pastDeadline(inflight.startedAt)) {
          // A forced call joins the in-flight read; an automatic trigger re-renders the last outcome instead.
          if (force) await inflight.done;
          else renderLastOutcome(ctx);

          return;
        }

        // Abandoning a past-deadline read is the read failing: the latest outcome becomes broken, and the abandoned run exits silently on its token guard when it lands.
        inflight.controller.abort();
        inflight = undefined;
        footerError = true;
        failureCause = undefined; // an abandoned read is unmappable: generic row
      }

      if (!force) {
        // Attempt gate: one read per TTL since the last attempt started, pass or fail, so a failing API cannot turn every trigger into a new request.
        if (lastAttemptAt !== undefined && now() - lastAttemptAt < REFRESH_TTL_MS) {
          renderLastOutcome(ctx);

          return;
        }

        // Result TTL: a fresh successful read renders without a request; a failure always outranks the cache.
        const cached = footerError ? undefined : freshRead();
        if (cached !== undefined) {
          renderFooterFromRead(ctx, cached);

          return;
        }
      }

      // The whole operation (auth + fetch + parse) is the single flight, marked before the first await so no concurrent trigger starts a second read.
      const token = {};
      const startedAt = now();
      lastAttemptAt = startedAt;
      const controller = new AbortController();
      // Forced command calls await this to join the read; resolved in the finally below, also when abandoned, so every joiner wakes exactly once.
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

        // Signed-out or broken provider auth fails the read before any network call; both auth shapes are the same "login required" story.
        if (!authResult) {
          failFooter(ctx, CAUSE_LOGIN);

          return;
        }

        const bearer = bearerToken(authResult.auth.apiKey, authResult.auth.headers);
        if (!bearer) {
          failFooter(ctx, CAUSE_LOGIN); // resolved auth carries no usable bearer

          return;
        }

        // The read exchange: sticky host first; a non-2xx sends the same request once to the other region host with the same bearer, and one AbortController covers both fetches.
        const sendTo = (host: string): Promise<Response> =>
          (doFetch ?? fetch)(host + USAGE_PATH, {
            method: "GET",
            headers: { authorization: `Bearer ${bearer}` },
            signal: controller.signal,
          });
        /**
         * Send one host attempt in the exchange: a superseded run exits silently,
         * a transport throw fails the read, and our own abort was already counted
         * failed at abandon time. Undefined means "already handled - caller must return".
         */
        const attempt = async (target: string): Promise<Response | undefined> => {
          try {
            const got = await sendTo(target);
            if (abandoned()) return undefined; // superseded: the newer attempt owns the footer

            return got;
          } catch {
            if (abandoned()) return undefined; // our own abort: counted failed at abandon time

            // A named cause from earlier in the exchange outranks the generic network row.
            failFooter(ctx, firstMappedCause ?? CAUSE_NETWORK);

            return undefined;
          }
        };
        let host = stickyHost; // sticky or primary; updated on success
        /** The first mapped cause seen in this exchange; it replaces the generic row when the final answer is unmapped, while a mapped final answer still wins outright. */
        let firstMappedCause: string | undefined;
        const first = await attempt(host);
        if (first === undefined) return; // failure rendered, or this run was superseded
        let response = first;
        if (!response.ok) {
          // The host refused; one retry on the other region host, and the deadline bounds the whole exchange, so a spent budget fails without a second request.
          if (pastDeadline(startedAt)) {
            failFooter(ctx); // exchange budget spent: no fallback request

            return;
          }

          host = host === PRIMARY_HOST ? FALLBACK_HOST : PRIMARY_HOST;
          firstMappedCause = causeForStatus(response.status); // recorded for the unmapped-final-answer rule
          const second = await attempt(host);
          if (second === undefined) return; // failure rendered, or this run was superseded
          response = second;

          // Both hosts refused: the final answer's mapped cause wins, else the first mapped cause of the exchange, else the generic row.
          if (!response.ok) {
            failFooter(ctx, causeForStatus(response.status) ?? firstMappedCause);

            return;
          }
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          if (abandoned()) return; // our own abort: counted failed at abandon time

          // The read failed on an unreadable body; an unmapped final answer keeps the story an earlier refusal named.
          failFooter(ctx, firstMappedCause);

          return;
        }

        if (abandoned()) return;

        if (pastDeadline(startedAt)) {
          // Finished past the deadline: the read failed, and a slow answer is too old to trust, so nothing is cached.
          failFooter(ctx);

          return;
        }

        const usage = parseUsagePayload(payload);
        if (usage === null) {
          // An ok response whose body is not usage data is a failed read: broken bar, nothing cached, and a mapped cause from earlier survives this unmapped answer.
          failFooter(ctx, firstMappedCause);

          return;
        }

        lastRead = { usage, readAt: now() };
        stickyHost = host; // the host that answered is now the sticky one
        footerError = false; // a success replaces the failure
        failureCause = undefined; // no stale cause survives a success
        renderFooterFromRead(ctx, usage);
      } finally {
        if (inflight?.token === token) inflight = undefined;

        finishRead(); // wake every joiner of this read
      }
    };

    /** Snapshot panel visibility: shown only once a forced read lands, hidden while a turn runs, a static snapshot that later reads never repaint. */
    let panelVisible = false;
    /** Turn counter bumped by every agent_start; a panel open whose turn moved on while its read was pending is dropped. */
    let turnEpoch = 0;
    /** Paint the snapshot panel lines above the editor. */
    const showPanel = (ctx: ExtensionContext, lines: string[]): void => {
      panelVisible = true;
      ctx.ui.setWidget(PANEL_WIDGET_KEY, lines);
    };
    /** Hide the panel; hiding a hidden or never-shown panel emits nothing. */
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

        const epoch = turnEpoch; // a turn starting during the read takes over
        await refresh(ctx, { force: true }); // always a fresh exchange, or join one
        if (turnEpoch !== epoch) return; // a new turn started while we waited

        const cached = freshRead();
        if (cached !== undefined) {
          showPanel(ctx, panelLines(ctx.ui.theme, cached, now()));

          return;
        }

        // The joined read failed (a replacement may have taken the slot and now owns the footer); the command still owes an answer: the mapped cause when there is one, else the generic row.
        showPanel(ctx, [PANEL_TITLE, failureCause ?? PANEL_UNAVAILABLE]);
      },
    });

    // A new agent turn hides the snapshot and drops any panel open still waiting on its read.
    pi.on("agent_start", (_event, ctx) => {
      turnEpoch += 1;
      hidePanel(ctx);
    });

    // Fire-and-forget on purpose: pi awaits handlers serially, so returning the refresh promise would make turn completion wait on the usage fetch and starve the next trigger.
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

/**
 * Ticket #6 at the public entry seam: /kimi-usage registers as a command and
 * opens a snapshot panel above the editor while ANY model is active; rows are
 * `name → 20-cell ▰▱ bar → right-aligned %` with threshold-colored fills; the
 * panel toggles off on re-invoke and hides on agent_start; it is a static
 * snapshot while later reads update the footer only; invocation re-reads
 * subject to the refresh TTL. Panel *details* (reset countdowns, booster row,
 * mapped error reasons, forced refresh) are ticket #7 - only the minimal
 * 'usage unavailable' row is pinned here.
 */
import { describe, expect, it } from "vitest";
import { makeFakePi } from "./fake-pi.ts";
import {
  BAR_30,
  BAR_85,
  BAR_ERROR,
  activate,
  expireTtl,
  fixtureNormal,
  jsonResponse,
  payloadWithFiveHour,
} from "./helpers.ts";

const PANEL_KEY = "kimi-usage";
const TITLE = "Kimi usage";
const UNAVAILABLE = "usage unavailable";

/**
 * One panel row exactly as rendered: name left-padded (padStart) to the
 * column width, " → " separators, filled ▰ tagged with the threshold role,
 * empty ▱ dim, percent right-aligned to width 4 (the fake theme tags colors,
 * see fake-pi fg), and the #7 reset column when the row carries a resetTime.
 */
function row(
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

// The normal fixture renders (CLOCK_START = 2026-12-13T00:00:00Z, TZ pinned to
// UTC by helpers.ts): summary 'usage' 87.65% -> fill 18, 88%, reset +7d;
// 5h 85% -> fill 17, reset +10h; week 60% -> fill 12, reset +7d.
// Name column width = 5 ("usage"). The fixture's booster wallet carries
// 3,000,000 fixed-point units = 3 cents -> the booster line renders too.
const NORMAL_PANEL = [
  TITLE,
  row("usage", 5, "accent", 18, "88", "resets Dec 20"),
  row("5h", 5, "accent", 17, "85", "resets 10:00"),
  row("week", 5, "accent", 12, "60", "resets Dec 20"),
  "booster 0.03 USD",
];

describe("usage panel: command registration and opening (public entry seam)", () => {
  it("registers the kimi-usage command while any model is active", () => {
    const kimi = makeFakePi();
    activate(kimi);
    const other = makeFakePi({ provider: "anthropic", modelId: "opus" });
    activate(other);
    expect(kimi.commands.has("kimi-usage")).toBe(true);
    expect(other.commands.has("kimi-usage")).toBe(true);
  });

  it("opens the panel while a non-kimi model is active, reading kimi auth directly and leaving the footer empty", async () => {
    const fake = makeFakePi({
      provider: "anthropic",
      modelId: "opus",
      responses: [jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.fetchCalls).toHaveLength(1);
    expect(fake.fetchCalls[0]?.url).toBe("https://api.kimi.com/coding/v1/usages");
    const widget = fake.latestWidget();
    expect(widget?.key).toBe(PANEL_KEY);
    expect(widget?.placement).toBe("aboveEditor");
    expect(widget?.lines).toEqual(NORMAL_PANEL);
    expect(fake.statuses).toHaveLength(0); // footer stays kimi-only (#4)
  });

  it("renders an in-TTL cached read immediately, starting no new request", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.invokeCommand("kimi-usage");
    expect(fake.fetchCalls).toHaveLength(1); // only the session_start read
    expect(fake.widgets).toHaveLength(1);
    expect(fake.latestWidget()?.lines).toEqual(NORMAL_PANEL);
  });

  it("re-invoking hides the panel; invoking again re-shows the identical cached snapshot", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.invokeCommand("kimi-usage"); // show
    await fake.invokeCommand("kimi-usage"); // hide
    expect(fake.widgets[1]?.key).toBe(PANEL_KEY);
    expect(fake.widgets[1]?.lines).toBeUndefined();
    await fake.invokeCommand("kimi-usage"); // show again, cache still fresh
    expect(fake.widgets[2]?.lines).toEqual(NORMAL_PANEL);
    expect(fake.fetchCalls).toHaveLength(1); // never re-read while cached and fresh
  });
});

describe("usage panel: hide-on-turn and static-snapshot lifecycle (public entry seam)", () => {
  it("hides when a new agent turn starts and stays silent when there is nothing to hide", async () => {
    const fake = makeFakePi({ responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage"); // show (widget #1)
    await fake.emit("agent_start"); // hide (widget #2)
    expect(fake.widgets).toHaveLength(2);
    expect(fake.widgets[1]?.lines).toBeUndefined();
    await fake.emit("agent_start"); // double-hide: no setWidget at all
    await fake.emit("agent_start"); // hide when never shown: still nothing
    expect(fake.widgets).toHaveLength(2);
    await fake.invokeCommand("kimi-usage"); // hidden-then-reinvoked re-shows
    expect(fake.widgets[2]?.lines).toEqual(NORMAL_PANEL);
    expect(fake.fetchCalls).toHaveLength(1);
  });

  it("keeps an open panel static: a TTL refresh updates the footer only", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_85);
    await fake.invokeCommand("kimi-usage"); // open @ 85% snapshot
    expect(fake.widgets).toHaveLength(1);
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false }); // policy re-reads
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(payloadWithFiveHour(70, 100))); // 5h now 30%
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_30); // footer followed the fresh read
    expect(fake.widgets).toHaveLength(1); // open panel untouched: static snapshot
  });

  it("expired cache: invoking re-reads under the policy and renders the fresh snapshot when it lands", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    await fake.invokeCommand("kimi-usage"); // open
    await fake.invokeCommand("kimi-usage"); // close
    expireTtl(fake);
    const invoking = fake.invokeCommand("kimi-usage"); // gate expired: read #2 in flight
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(2);
    expect(fake.widgets).toHaveLength(2); // no stale re-render while the read is pending
    fake.fetchDeferreds[1]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await invoking;
    expect(fake.widgets).toHaveLength(3);
    expect(fake.latestWidget()?.lines?.[2]).toBe(row("5h", 5, "warning", 6, "30"));
    expect(fake.latestStatus()).toBe(BAR_30); // the shared read also refreshed the footer
  });

  it("is a silent no-op while another read is in flight with nothing cached", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read in flight, nothing cached yet
    await fake.invokeCommand("kimi-usage");
    expect(fake.fetchCalls).toHaveLength(1); // no second request
    expect(fake.widgets).toHaveLength(0); // neither a premature snapshot nor an unavailable row
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_85); // late arrival updates the footer only
    expect(fake.widgets).toHaveLength(0); // and never opens the panel
  });
});

describe("usage panel: row formatting (public entry seam)", () => {
  it("derives names from duration/unit, colors by threshold and right-aligns percents across mixed rows", async () => {
    const payload = JSON.stringify({
      limits: [
        { window: { duration: 30, timeUnit: "TIME_UNIT_DAY" }, detail: { used: 50, limit: 100 } }, // 50% -> warning
        { window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { used: 85, limit: 100 } }, // 15% -> error
        {
          window: { duration: 45, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { used: 10, limit: 100 },
        }, // 90% -> accent
        { window: { duration: 1, timeUnit: "TIME_UNIT_DAY" }, detail: { used: 0, limit: 0 } }, // 0% -> no fill
        { window: { duration: 2, timeUnit: "TIME_UNIT_HOUR" }, detail: { used: 0, limit: 100 } }, // 100% -> full
      ],
    });
    const fake = makeFakePi({ responses: [jsonResponse(payload)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.latestWidget()?.lines).toEqual([
      TITLE,
      row("30d", 3, "warning", 10, "50"),
      row("5h", 3, "error", 3, "15"),
      row("45m", 3, "accent", 18, "90"),
      row("1d", 3, "error", 0, "0"),
      row("2h", 3, "accent", 20, "100"),
    ]);
  });

  it("shows the 'login required' cause row when provider auth is unresolved (#7 mapping)", async () => {
    // ADAPTED for #7: #6 pinned this row as the generic 'usage unavailable';
    // unresolved auth is now a NAMED cause - 'login required'. Everything else
    // (#4 footer break, hide/re-show, zero network calls) is unchanged.
    const fake = makeFakePi({ auth: undefined });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.latestWidget()?.lines).toEqual([TITLE, "login required"]);
    expect(fake.latestStatus()).toBe(BAR_ERROR); // same failed read breaks the footer (#4)
    await fake.invokeCommand("kimi-usage"); // hide
    await fake.invokeCommand("kimi-usage"); // re-show within TTL: still no new request
    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.widgets).toHaveLength(3);
    expect(fake.widgets[2]?.lines).toEqual([TITLE, "login required"]);
  });

  it("degrades to a no-op without UI", async () => {
    const fake = makeFakePi({ hasUI: false, responses: [jsonResponse(fixtureNormal)] });
    activate(fake);
    await fake.invokeCommand("kimi-usage");
    expect(fake.widgets).toHaveLength(0);
    expect(fake.fetchCalls).toHaveLength(0);
    expect(fake.statuses).toHaveLength(0);
  });
});

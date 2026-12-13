/**
 * Ticket #6 at the public entry seam: /kimi-usage registers as a command and
 * opens a snapshot panel above the editor while ANY model is active; rows are
 * `name → 20-cell ▰▱ bar → right-aligned %` with threshold-colored fills; the
 * panel toggles off on re-invoke and hides on agent_start; it is a static
 * snapshot while later reads update the footer only. ADAPTED for #7: opening
 * the panel now FORCES a fresh read (bypassing the refresh TTL gates), and
 * failure rows carry mapped causes - tests that pinned #6's cached-in-TTL
 * render or silent-in-flight no-op were inverted accordingly (see each test).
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
// #7: 'usage unavailable' is no longer referenced here - the one failing-read
// test now pins the mapped 'login required' cause row.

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

  // ADAPTED for #7: #6 pinned "in-TTL cached renders, no request"; the forced
  // command now always performs the exchange. The panel still renders the same
  // data and only opens after the read lands.
  it("opening inside the TTL forces a fresh read instead of rendering the cache (#7)", async () => {
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.invokeCommand("kimi-usage");
    expect(fake.fetchCalls).toHaveLength(2); // session_start read + forced command read
    expect(fake.widgets).toHaveLength(1);
    expect(fake.latestWidget()?.lines).toEqual(NORMAL_PANEL);
  });

  // ADAPTED for #7: re-show is a user-initiated open -> forced re-read (#7),
  // so three reads happen (startup, show, re-show) instead of #6's single one.
  it("re-invoking hides the panel; invoking again re-reads and re-shows the snapshot (#7 force)", async () => {
    const fake = makeFakePi({
      responses: [
        jsonResponse(fixtureNormal),
        jsonResponse(fixtureNormal),
        jsonResponse(fixtureNormal),
      ],
    });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" });
    await fake.invokeCommand("kimi-usage"); // show (forced read)
    await fake.invokeCommand("kimi-usage"); // hide
    expect(fake.widgets[1]?.key).toBe(PANEL_KEY);
    expect(fake.widgets[1]?.lines).toBeUndefined();
    await fake.invokeCommand("kimi-usage"); // show again: forced re-read, same fresh data
    expect(fake.widgets[2]?.lines).toEqual(NORMAL_PANEL);
    expect(fake.fetchCalls).toHaveLength(3);
  });
});

describe("usage panel: hide-on-turn and static-snapshot lifecycle (public entry seam)", () => {
  it("hides when a new agent turn starts and stays silent when there is nothing to hide", async () => {
    // #7: each show is a forced read, so this now counts two fetches.
    const fake = makeFakePi({
      responses: [jsonResponse(fixtureNormal), jsonResponse(fixtureNormal)],
    });
    activate(fake);
    await fake.invokeCommand("kimi-usage"); // show (widget #1, read #1)
    await fake.emit("agent_start"); // hide (widget #2)
    expect(fake.widgets).toHaveLength(2);
    expect(fake.widgets[1]?.lines).toBeUndefined();
    await fake.emit("agent_start"); // double-hide: no setWidget at all
    await fake.emit("agent_start"); // hide when never shown: still nothing
    expect(fake.widgets).toHaveLength(2);
    await fake.invokeCommand("kimi-usage"); // hidden-then-reinvoked re-shows (forced read #2)
    expect(fake.widgets[2]?.lines).toEqual(NORMAL_PANEL);
    expect(fake.fetchCalls).toHaveLength(2);
  });

  it("keeps an open panel static: a TTL refresh updates the footer only", async () => {
    // #7: opening now forces its own read (read #2 here), so the open awaits a
    // second controlled fetch; everything after the panel is open is #6 as-is.
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read #1
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_85);
    const opening = fake.invokeCommand("kimi-usage"); // open: forced read #2 (#7)
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(2);
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await opening;
    expect(fake.widgets).toHaveLength(1); // 85% snapshot
    expireTtl(fake);
    await fake.emit("agent_settled", { aborted: false }); // policy re-read #3
    expect(fake.fetchCalls).toHaveLength(3);
    fake.fetchDeferreds[2]?.resolve(jsonResponse(payloadWithFiveHour(70, 100))); // 5h now 30%
    await fake.settle();
    expect(fake.latestStatus()).toBe(BAR_30); // footer followed the fresh read
    expect(fake.widgets).toHaveLength(1); // open panel untouched: static snapshot
  });

  it("renders the forced snapshot only when it lands: no stale re-render while pending", async () => {
    // #7: every open performs a forced read, so both invokes below run reads;
    // the pinned behavior that SURVIVES is "an open/absent panel is never
    // pre-filled with stale data while the forced read is pending".
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read #1
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await fake.settle();
    const opening = fake.invokeCommand("kimi-usage"); // open: forced read #2
    await fake.settle();
    fake.fetchDeferreds[1]?.resolve(jsonResponse(fixtureNormal));
    await opening;
    await fake.invokeCommand("kimi-usage"); // close
    expireTtl(fake);
    const invoking = fake.invokeCommand("kimi-usage"); // reopen: forced read #3
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(3);
    expect(fake.widgets).toHaveLength(2); // no stale re-render while the read is pending
    fake.fetchDeferreds[2]?.resolve(jsonResponse(payloadWithFiveHour(70, 100)));
    await invoking;
    expect(fake.widgets).toHaveLength(3);
    expect(fake.latestWidget()?.lines?.[2]).toBe(row("5h", 5, "warning", 6, "30"));
    expect(fake.latestStatus()).toBe(BAR_30); // the forced read also refreshed the footer
  });

  // INVERTED by #7: #6 pinned a silent no-op while a read was in flight.
  // A forced command now JOINS the running read (still no second request) and
  // renders its outcome when it lands - the user gets an answer, not silence.
  it("joins an in-flight read (no second request) and renders its outcome when it lands", async () => {
    const fake = makeFakePi({ controlled: true });
    activate(fake);
    await fake.emit("session_start", { reason: "startup" }); // read in flight, nothing cached yet
    const showing = fake.invokeCommand("kimi-usage"); // joins the read (#7)
    await fake.settle();
    expect(fake.fetchCalls).toHaveLength(1); // no second request
    expect(fake.widgets).toHaveLength(0); // blocked on the read: nothing rendered yet
    fake.fetchDeferreds[0]?.resolve(jsonResponse(fixtureNormal));
    await showing;
    expect(fake.latestWidget()?.lines).toEqual(NORMAL_PANEL); // panel from the joined read
    expect(fake.latestStatus()).toBe(BAR_85); // the shared read also set the footer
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

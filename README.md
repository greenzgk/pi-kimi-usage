# pi-kimi-usage

A pi extension that shows your Kimi Code subscription usage right inside the
editor. One file, no dependencies beyond pi's own extension types, nothing to
configure.

## What it shows

- **Footer bar** - while a Kimi model is active, the status line carries the
  5-hour window as `5h [#####-] 15%`: the fill and the printed percent are the
  share of quota used (<50% accent, 50-80% warning, >80% error). The bar sits on
  the extension status line - pi exposes no API to merge it into the model row.
  A failed usage read replaces the bar with `5h [??????]` (no percent) instead of
  leaving a stale number up.
- **`/kimi-usage` panel** - above the editor: a title row, an overall summary
  row when the account reports one, one row per usage window the API reports
  (name, a 20-cell used-quota bar, the percentage of quota used, and when the window
  resets), and a booster-wallet row whenever booster credits are above zero.

## Using `/kimi-usage`

- Every invocation performs a **fresh exchange** with the Kimi usage API - a
  typed command is a cache-buster and never shows stale numbers. If a read is
  already in flight the command joins that one instead of firing a second
  request, and renders its outcome when it lands.
- Invoking again **hides** the panel; starting a new agent turn also hides it.
  A shown panel is a static snapshot - later background reads update only the
  footer.
- If the read fails the panel says why: login required, quota unavailable,
  network unreachable, or usage unavailable - unless a successful read from
  the last 60 seconds is still fresh, in which case the panel just shows
  those numbers; a failure never wipes fresher data.

Background reads need no timers and no setup: they run on session start,
model switches and agent-settled moments, at most one per 60 seconds, each
bounded to 15 seconds. In headless pi - print mode (`pi -p`) and `--mode
json` - there is no UI channel and the extension is completely inert: no
renders, no requests. In RPC mode (`pi --mode rpc`) pi does give extensions
a UI channel, so the bar and panel travel as ordinary UI requests over the
protocol, which the client may render or ignore; the extension never
crashes in any mode.

## Install

Built against pi 1.10.0's extension API. pi auto-discovers any `*.ts` file
sitting directly in `~/.pi/agent/extensions/`, so symlink this repo's source
into that directory:

```bash
mkdir -p ~/.pi/agent/extensions
ln -s "$(pwd)/src/kimi-usage.ts" ~/.pi/agent/extensions/kimi-usage.ts
```

Run this from the repo folder, then restart pi (or run `/reload`). To remove
the extension, delete the symlink. The same layout works project-local via
`.pi/extensions/` instead.

The extension uses the Kimi credentials your pi session already has; it
stores nothing and never writes the token - or any raw API response - to
the terminal UI (asserted by tests).

## Development

`vp install`, then the three gates:

- `vp check` - format + lint (`vp check --fix` autofixes)
- `vp test` - the vitest suite, run through the fake pi harness
- `pnpm exec tsc --noEmit` - types

`npm run check` and `npm test` are shorthands for the first two.

CI (GitHub Actions, `.github/workflows/ci.yml`) runs all three gates on every push and PR.
For a local pre-commit fast path, run `vp hooks enable` once per clone: the hook then
formats and lints the staged files (`vp staged`) before each commit; disable it per
commit with `HUSKY=0 git commit` or per machine via `VP_GIT_HOOKS=0`.

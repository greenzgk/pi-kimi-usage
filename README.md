# pi-kimi-usage

A pi extension that shows your Kimi Code subscription usage right inside the
editor. One file, no dependencies beyond pi's own extension types, nothing to
configure.

## What it shows

- **Footer bar** - while a Kimi model is active, the status line carries the
  5-hour window as `[#####-]•5h`: the fill is the share of quota remaining,
  (>50% accent, 20-50% warning, <20% error). A failed usage read
  replaces the bar with `[??????]•5h` instead of leaving a stale number up.
- **`/kimi-usage` panel** - above the editor, one row per usage window the
  API reports (up to three): name, a 20-cell remaining-quota bar, the
  percentage, and when the window resets.

## Using `/kimi-usage`

- Every invocation performs a **fresh exchange** with the Kimi usage API - a
  typed command is a cache-buster and never shows stale numbers. If a read is
  already in flight the command joins that one instead of firing a second
  request, and renders its outcome when it lands.
- Invoking again **hides** the panel; starting a new agent turn also hides it.
  A shown panel is a static snapshot - later background reads update only the
  footer.
- If the read fails the panel says why: login required, quota unavailable,
  network unreachable, or usage unavailable.

Background reads need no timers and no setup: they run on session start,
model switches and agent-settled moments, at most one per 60 seconds, each
bounded to 15 seconds. In print/RPC (headless) mode the extension is inert.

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

`vp install`, then `vp test` (vitest through the fake pi harness) and
`pnpm exec tsc --noEmit`.

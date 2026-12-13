# pi-kimi-usage

pi extension that surfaces the Kimi Code subscription quota in the editor UI
(footer bar + `/kimi-usage` panel).

## Language

**Used**:
The share of a quota window already consumed. The canonical displayed metric in
every UI surface (footer bar, panel percentages) — chosen to match what the
Kimi console reports.
_Avoid_: showing remaining-share as the displayed number or bar fill.

**Remaining**:
The complement of used within a window (limit − used). Internal source data for
computations; never what the UI displays.
_Avoid_: displaying it as the headline number.

**5h window**:
The rolling five-hour Kimi Code quota window; the one the footer bar tracks.

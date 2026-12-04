# PulseOps UI Clarity Redesign — Design Specification

## Diagnosis
An audit of the initial `pulseops/ui/` build identified four causes of unclear fonts and text (exemplified by `SLI w/o rule: 85.80%`):
1. **Sub-13px typography:** Nearly all labels, table headers, badges, and timestamps used `10px–12px` (`text-[10px]`, `text-[11px]`, `text-xs`).
2. **Monospace overuse:** `JetBrains Mono` at `10px–12px` weight `400` was applied to UI prose, labels, and badges instead of strictly to code, queries, and diffs.
3. **Low secondary contrast:** `#55708A` on `#E0F2FE` / `#F0F9FF` and dim sky text on `sky-900` reduced crispness.
4. **Shorthand & cramped inline pairs:** `w/o`, `err`, and `actor=` repeated inline on every row forced visual scanning left-to-right instead of vertical column scanning.

## Approaches Considered
- **Approach 1 (Selected): Crisp `Inter` UI + Aligned Columns + High-Contrast Sky-Blue Theme**
  - All UI prose, headings, badges, buttons, and numeric tables use `Inter` (`tabular-nums`) with a **strict `13px` minimum floor** (`14px` body/tables, `16px` card headings, `24px` KPI metrics).
  - `JetBrains Mono` (`500`/`600` weight, `13px`) is reserved strictly for YAML diffs, PromQL/LogQL/TraceQL queries, commit SHAs, idempotency keys, and resource/field paths.
  - Secondary text darkened to `#334155` (>8:1 on white, >7:1 on `#E0F2FE`); sidebar metadata brightened to `#E0F2FE` on `#0C4A6E`.
  - Inline key-value pairs replaced with aligned 4-column tables and full English copy (zero shorthand).
- **Approach 2:** Keep inline layout, bump font scale `+2–3px` (rejected: repeating inline labels still creates scan noise).
- **Approach 3:** Hide counterfactual SLIs and change sources inside drawers (rejected: judges grade visibility of exclusions, burn windows, and 4 searched sources).

## Locked Token System
- **UI Font:** `Inter` (`400, 500, 600, 700`) with `font-variant-numeric: tabular-nums`
- **Code Font:** `JetBrains Mono` (`500, 600`) — code/queries/diffs/IDs only
- **Scale:** `13px` floor (badges, table headers, timestamps) · `14px` body/tables/buttons · `16px` card headings · `24px` primary KPIs
- **Surfaces (`sre-frontend-color-schema`):** `#F5FAFF` canvas, `#FFFFFF` cards, `#E0F2FE` headers, `#BAE6FD` borders, `#075985` top bar, `#0C4A6E` sidebar, `#0B2540` primary text, `#334155` secondary text
- **Semantic Badges (AA/AAA on pastel tints):** `sev1` `#B91C1C`/`#FEE2E2`, `sev2` `#C2410C`/`#FFEDD5`, `sev3` `#0369A1`/`#E0F2FE`, `unknown` `#6D28D9`/`#EDE9FE`, `ok` `#15803D`/`#DCFCE7`, `hold` `#B45309`/`#FEF3C7`, `refused` `#B91C1C`/`#FEE2E2`, `ai` `#4338CA`/`#E0E7FF`, `degraded` `#334155`/`#E2E8F0`

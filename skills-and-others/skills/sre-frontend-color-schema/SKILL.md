---
name: cha-bagan-ui-theme
description: Sky-blue UI theme and design tokens for the CHA-BAGAN OPS AI incident-commander frontend (AI Builders Hackathon 2026). Use this skill whenever the user asks to build, style, mock up or review any screen, component, chart, badge, dashboard or color choice for the CHA-BAGAN / Kolapata Pay incident platform - incident view, burn-rate gauge, exclusion waterfall, safety-chain panel, approval queue, lifecycle timeline, trajectory replay, degraded-mode banner - or mentions the "bluish / sky blue theme", severity colors SEV-1/2/3, or status colors for NEEDS_REVIEW, ESCALATED, AWAITING_APPROVAL. Apply it even if the user just says "style the dashboard" within this project.
---

# CHA-BAGAN OPS AI - sky-blue UI theme

Use these tokens for every screen. Ready-made files: `assets/theme.css` (CSS variables + badge/card/button classes, light and dark) and `assets/tailwind.extend.js` (Tailwind colors).

## Sky scale

| Token | Hex | Use |
|---|---|---|
| sky-50 | `#F0F9FF` | page tint |
| sky-100 | `#E0F2FE` | card header, selected row |
| sky-200 | `#BAE6FD` | borders, dividers |
| sky-300 | `#7DD3FC` | secondary chart, hover |
| sky-400 | `#38BDF8` | focus ring, links in dark mode |
| sky-500 | `#0EA5E9` | brand accent |
| sky-600 | `#0284C7` | primary hover |
| sky-700 | `#0369A1` | filled buttons (white text, AA) |
| sky-800 | `#075985` | headings, top bar |
| sky-900 | `#0C4A6E` | sidebar |
| sky-950 | `#082F49` | dark background base |

## Semantic status colors (text on background)

| Meaning | Color / bg | Where |
|---|---|---|
| SEV-1 (page) | `#DC2626` / `#FEE2E2` | severity badge, burn gauge above threshold |
| SEV-2 | `#EA580C` / `#FFEDD5` | subset failure (canary, pod, route) |
| SEV-3 | `#0284C7` / `#E0F2FE` | anomaly, no user impact |
| UNATTRIBUTED / NEEDS_REVIEW | `#7C3AED` / `#EDE9FE` | "I don't know, review needed" |
| Verified / RESOLVED / healthy | `#16A34A` / `#DCFCE7` | recovery, SLI in target |
| Held for approval | `#D97706` / `#FEF3C7` | AWAITING_APPROVAL, L2 actions |
| Refused / ESCALATED | `#B91C1C` / `#FEE2E2` | guard refusals |
| AI-proposed | `#4F46E5` / `#E0E7FF` | anything the model suggested |
| Degraded / read-only | `#475569` / `#E2E8F0` | LLM or backend down banner |

Design intent: **violet = the system declined to guess**, **indigo = the AI proposed this**, **red/amber = a guard acted**. A judge should see at a glance what the machine proposed, what it refused, and what a human decided.

## Surface tokens

Light: bg `#F5FAFF`, surface `#FFFFFF`, surface-2 `#E0F2FE`, border `#BAE6FD`, text `#0B2540`, muted `#55708A`, primary `#0369A1`.
Dark: bg `#071A2B`, surface `#0C2740`, surface-2 `#123556`, border `#1B3D5E`, text `#E6F2FF`, muted `#8FB0CC`, primary `#38BDF8`.
Toggle with `data-theme="light|dark"` on `:root`; default follows `prefers-color-scheme`.

## Component guidance

- **Top bar / sidebar:** sky-800 / sky-900, white text, sky-400 active indicator.
- **Cards:** white surface, sky-200 border, sky-100 header strip.
- **Buttons:** primary sky-700 + white text. Approve green, Reject red, Escalate outlined sky-700.
- **Burn-rate gauge:** sky below threshold, amber near, red above; draw the tier threshold line (14.4x, 6x, 3x, 1x) in sky-800 and label both windows (long and short).
- **Exclusion waterfall:** raw requests sky-800, each exclusion a graded sky bar (200/300/400) with its removed count, user-visible requests sky-500.
- **Safety-chain panel:** one row per guard (human-recency, emergency, self-heal, sync window, idempotency, blast radius, autonomy, approval); PASS in ok-green, the refusing guard in refused-red with its name and reason.
- **Lifecycle timeline:** done = sky-500, current = sky-700 with a ring, future = muted blue-gray; ESCALATED/NEEDS_REVIEW branches use their semantic colors.
- **Evidence chips:** metric / log / trace links in sky-100 with sky-700 text; "gap" (failed join) in the degraded gray.
- **Banners:** degraded or read-only mode always shown in the degraded gray with an explicit label ("DEGRADED - LLM down, rules fallback").

## Accessibility rules

- Never use color alone: pair every status with a text label or icon (SEV-1, HELD, REFUSED).
- Small text on white uses sky-700 or darker; sky-500 is for large text, fills and accents only.
- Keep visible focus rings (`--focus`) on every interactive element.
- Use typographic apostrophes and quotes in visible text.

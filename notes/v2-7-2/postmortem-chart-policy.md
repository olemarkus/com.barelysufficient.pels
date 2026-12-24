# Postmortem chart-visibility policy (active vs historic)

> Status: shipped via the v2.7.2 train; per-hour delivery contributions are
> wired in production as of `ec60f06f` (v2.8.0). Reference doc for the
> active-vs-historic asymmetry the smart-task pages enforce.

## TL;DR

| Page | Chart default | Why |
|------|---------------|-----|
| Active deadline-plan (`DeadlinePlan.tsx`) | always-on, not toggleable | The chart **is** the answer: "what is going to happen in the next hours?" |
| Historic detail (`DeadlinePlanHistoryDetail.tsx`), outcome=Succeeded | collapsed by default; expand on "View details" | The receipt **is** the answer ("hit 65 °C at 14:32, 28 min before deadline"). The chart is supporting evidence. |
| Historic detail, outcome=Missed | expanded by default; no toggle | The diagnosis needs the chart shape inline ("plan went flat in the last 2 h"). |
| Historic detail, outcome=Abandoned / Replaced (v2.7.3) | **no chart card at all**; Material `<details>` body for on-demand evidence | The user-initiated swap is the answer, not a plan diagnosis. Chip + one sentence + disclosure. |
| Historic detail, outcome=Device idle | collapsed by default; expand on "View details" | The device stopped taking power while PELS allowed it to run; the chart is evidence on demand. |
| Historic detail, recorded before upgrade | **no chart card at all**, same shape as Abandoned | Nothing to draw. |

The producer-side flag backing this table is `chartCollapsedByDefault`
(Succeeded=`true`, Missed=`false`, Device idle=`true`, Abandoned=`true`,
Replaced=`true`, recorded before upgrade=`true`), resolved in
`packages/settings-ui/src/ui/deadlinePlanHistoryDetailHero.ts`. The view
layer never branches on outcome — it consumes the flat boolean. These are
the `chartCollapsedByDefault` values only; whether the chart card is
*rendered at all* is a separate `quietAbandoned` discriminator.
Abandoned, Replaced and entries recorded before the upgrade additionally carry `quietAbandoned: true` so the
view drops the chart card section entirely (the boolean alone doesn't
disambiguate "collapsed chart card with a toggle" from "no chart card at
all").

A resolved entry never has the `unknown` outcome, so no row covers it.

## v2.7.3 history-loveable additions

Three asymmetric hero affordances were folded in on top of the chart policy:

- **Succeeded — 3-row receipt timeline.** Producer
  `formatPlanHistoryReceiptTimeline` resolves up to three rows (`Started`,
  `Largest planned period`, `Ready`) from `progressSamples`, the largest
  recorded planned hour, and `metAtMs`/`deadlineAtMs`. Suppressed when
  fewer than two rows can be composed honestly — a one-row "timeline"
  reads as a fragmentary log. Rendered beneath the outcome headline.
- **Missed — shortfall chip.** `formatPlanHistoryShortfallChip` emits a
  blameless one-line summary (`Delivered 17.0 of 24.0 kWh · short ≈ 23 min`)
  rendered in the muted chip primitive (never red). Lives next to the
  existing diagnosis sentence so the user reads "what" and "how short"
  in sequence.
- **Cost narrative chip (Succeeded + Missed).** `formatPlanHistoryCostNarrative`
  emits `≈ 3.10 kr · 0.52 kr/kWh on average · 6.0 kWh delivered` on a
  Succeeded run (two decimals for kr) and `≈ 12 kr spent` (whole kroner) on
  a Missed run; a device-idle run shows the amount only. History entries
  carry no per-hour spot prices, so there is no peak comparison.
- **Abandoned — quiet `<details>`.** `formatPlanHistoryAbandonedDetails`
  composes the disclosure body (delivered kWh + last device state). The
  view layer renders a Material `<details>` element with an Android
  chevron summary; no chart card, no recourse, no second sentence.

All four helpers live in `packages/settings-ui/src/ui/deferredPlanHistoryReceipt.ts`. See `notes/ui-terminology.md` § "Smart task history detail (receipt-first)".

## v2.7.3 past-tasks list — weekly archive

`groupPlanHistoryByIsoWeek` (`packages/settings-ui/src/ui/deferredPlanHistoryIsoWeekArchive.ts`,
re-exported from the receipt file) groups the past-tasks list into
ISO-week sections. Each section renders a quiet heading
("This week · 4 succeeded · ≈ 41 kr") above the existing card list: `This week`,
`Last week` or `Week of <date>`, then the non-zero outcome counts.
The grouping uses ISO-8601 week numbering anchored to the user's time
zone so a Sunday-night deadline in Europe doesn't shift to the previous
ISO week the UTC date would imply. Cost roll-up takes its unit from each
entry's own recorded display provenance (`resolveWeekHeadingUnit`) and
suppresses cleanly when that unit is empty; the section heading still
renders the outcome counts.

## Why the asymmetry

The two pages answer different questions:

- **Active** answers "what is the plan?" The chart is a planning instrument; hiding it would defeat the page's reason for existing.
- **Historic** answers "what was the outcome of this run?" The one-sentence outcome headline (`hero.lead.sentence`, producer-resolved in `packages/shared-domain/src/deferredPlanHistoryPostmortem.ts`) is the page's primary content. The chart serves evidence/diagnosis, not framing.

Treating them symmetrically (chart-on-default everywhere) hides the outcome under a chart on succeeded runs — the chart is the loudest element by area, and the user looking up a past run wants the receipt first, the chart only if they're auditing.

## Toggle copy: "View details" / "Hide details" (NOT "View schedule")

The toggle was renamed in PR10 from "View schedule" → "View details" because:

1. "Schedule" is the live deadline-plan page's vocabulary — using it on the historic detail page overloads the noun.
2. The expanded view doesn't just show "the schedule" — it shows the scheduled-vs-observed comparison chart *plus* the per-revision log (gated on the same toggle, per the `RevisionsCard` comment in `DeadlinePlanHistoryDetail.tsx`). "Details" is the honest umbrella term for that grouping.

> Update 2026-06-11 (chart-overhaul Phase 1B, PR #1681): the receipt-first pass extended the same collapse — "View details" now gates the trajectory chart **and** the cost-paying hourly strip together. The Succeeded-collapsed / Missed-expanded asymmetry in the TL;DR table is unchanged.

## Outcome headline styling

PR10 promoted `hero.lead.sentence` from a muted-supporting paragraph
(`<p class="plan-history-detail__postmortem">`, font-size base, font-weight
medium) to a display-tier headline
(`<p class="plan-history-detail__outcome-headline">`, display-tier tokens —
`--pels-text-display-font-size`, `--pels-text-display-font-weight`,
`--pels-text-display-font-line-height`).

The element kept its position inside the hero card, immediately after the
`<header>` that carries the device-name + when. The supporting lines that
explain the outcome (cost + delivered, "Why" diagnosis, recourse CTA,
progress line) follow it, so the reading order is
headline → supporting → chart.

The headline now reads at visual parity with the live deadline-plan page's
main hero headline (`.plan-hero__headline`), so the outcome sentence carries
the same content-importance signal across both pages.

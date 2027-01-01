# Settings-UI Semantic Map (consolidation foundation)

The canonical role/naming map every page composes. Approved 2026-05-30.

## North-star principles (CSS *and* JSX)

1. **Consistency across pages beats preserving any page's current styling.** Migrating a surface
   means stripping its divergent overrides onto the canonical role; small look changes are expected.
2. **Divergence is a smell — consider WHY.** Prefer a structural fix (split a crowded card into
   several canonical cards) over bespoke styling.
3. **Reuse shared classes AND shared Preact components; never invent bespoke per-page ones.**
4. **Semantic naming, not page-based.** `.entity-name`, `<Card>`, `<Hero>` — never
   `.price-aware-grid__name`, `PlanHero`-only markup. The ~274 page-scoped BEM blocks
   (`plan-*`, `usage-*`, `budget-*`, `deadline-*`) are the anti-pattern to unwind.
5. A given *kind* of element resolves to **one** app-wide role/component, decided once here and
   applied everywhere — not guessed per surface.

## Text atoms → canonical role → shared class

Each maps onto a merged `.pels-text-*` role (PR #1312). The shared semantic class applies the role
class; page blocks keep only structural props (layout/padding/border), and their bespoke
font/colour/transform is deleted.

| Element kind | Canonical role | Shared class |
|---|---|---|
| entity / device name | `answer` (md + semibold + primary — a prominent identifier) | `.entity-name` |
| card / surface title | `card-title` | `.pels-text-card-title` |
| section header / heading / headline | `section-headline` | `.pels-text-section-headline` |
| metric value / stat / target value | `answer` (large readings: `display`) | `.pels-text-answer` / `.pels-text-display` |
| field / metric / step / cell label | `caption` | `.metric-label` |
| summary text | `body` (or `supporting` when secondary) | `.pels-text-body` |
| status line | `status-line` | `.pels-text-status-line` |
| compact hint | `caption` | `.pels-text-caption` |
| form help | `card-supporting` size/line-height + muted text | `.field__hint` |
| compact list-group heading (such as device-picker zones) | `title` | `<Group title level>` (`.pels-text-title`) |
| subline | `supporting` | `.pels-text-supporting` |
| settings row label | `settings-label` | `.pels-text-settings-label` |
| settings row trailing value | `settings-trailing` | `.pels-text-settings-trailing` |

The "Shared class" column is the **live, defined** selector for each atom.
`.entity-name` and `.metric-label` are the two dedicated semantic aliases that
exist today (each composes its `--pels-text-{role}` token bundle); the rest apply
the `.pels-text-{role}` role utility directly until a dedicated alias is added.
Settings labels include body-size text and tight line-height so their typography does not depend
on whether the host element is a heading, paragraph, label, or span. Form help uses the
13px supporting-text size and normal line-height for readable multi-line guidance.

Refine as surfaces hit edge cases; record the decision here so it stays
one-per-kind.

## Structural components → shared Preact component

Page-based card/hero/row markup collapses onto shared components that bake in the canonical
surface + composition. JSX views import these; bespoke per-page structure is deleted.

| Structure | Shared component | Built on |
|---|---|---|
| any card-shaped surface | `<Card tone? interactive?>` | `.pels-surface-card` + `data-tone` (exists) |
| titled group of cards or rows inside a page | `<Group title level>` | `.pels-group` + `.pels-text-title` |
| tappable rows in one card | `<ListRow>` in a `.settings-nav-list` | `.pels-list-row` |
| page hero / summary banner | `<Hero>` | canonical hero primitive |
| hero led by one answer, with its live values behind a Details row | `<StatusHero heading support alarming help>` + `<StatusHeroDetails>` | `.pels-hero` + `.pels-status-hero` |
| one figure against its limit | `<MeterFigure>` + `<Meter>` | `.pels-meter-figure` + `.pels-meter-track` |
| label and value rows | `<FactList facts>` | `.pels-fact-list` |
| labelled metric / stat | `<Metric label value>` | `.metric-label` + `.pels-text-answer` / `.pels-text-display` |
| device / entity row | `<DeviceRow>` | converge the imperative `buildRedesignDeviceRow` (`devices.ts`) + the Preact `DeviceRow` (`PriceAwareDevicesView.tsx`) |
| chip | `<Chip tone>` | `.plan-chip` tonal primitive |
| segmented / toggle-group filter | `<SegmentedControl>` | `.segmented` primitive |

## Execution

- One surface (or one shared primitive) per PR, screenshot-gated (render-gate harness, real mobile
  dark theme) judged on convergence + consistency, **not** pixel-identity.
- Land the shared class/component, migrate its consumers, delete the page-based block + bespoke CSS.
- Retire imperative `createElement` builders to JSX as their surfaces migrate; then extend the
  no-imperative-DOM lint (see consolidation charter).
- Naming: introduce the semantic class/component name; the page-based block name is removed once
  its last bespoke prop is gone.

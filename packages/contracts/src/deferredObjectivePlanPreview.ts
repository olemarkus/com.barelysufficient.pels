// Browser-safe contract for the deferred-objective plan-preview estimate.
// Runtime backend produces it; the Settings UI (future PRs) consumes it. Per
// the packaging boundary this file is type-only and imports nothing from
// `lib/`; the status union below mirrors `DeferredObjectiveHorizonStatus` in
// `lib/objectives/deferredObjectives/types` and must stay in sync with it.
//
// IMPORTANT: every numeric field here is an *estimate*. When the caller supplies
// the live roster, higher-priority smart tasks are planned first and the
// candidate sees their remaining capacity; the estimate still cannot predict
// future measurements, re-plans, or device response, so it is not a guarantee.
// Legacy callers that omit the roster retain the isolated projection mode.

import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
  DeferredObjectivePlanInterval,
} from './deferredObjectiveActivePlans.js';
import type { PowerLimitAxis } from './capacitySettings.js';
import type { DeferredObjectiveSettingsEntry } from './deferredObjectiveSettings.js';

// The candidate objective to project: the same shape the settings store
// persists, minus `enabled` (a preview is implicitly "what would happen if
// this were enabled"). Reusing the settings contract keeps the projection
// wired to the exact fields the planner reads, so there is no separate
// candidate schema to drift. The conditional preserves the discriminated union
// (a bare `Omit<Union, 'enabled'>` would collapse to the common keys and lose
// the per-kind `targetPercent` / `targetTemperatureC`).
export type DeferredObjectivePlanPreviewCandidate =
  DeferredObjectiveSettingsEntry extends infer Entry
    ? Entry extends DeferredObjectiveSettingsEntry
      ? Omit<Entry, 'enabled'>
      : never
    : never;

// Mirror of `DeferredObjectiveHorizonStatus` (lib/objectives/deferredObjectives/types).
// Duplicated because contracts must stay browser-safe and cannot import lib.
export type DeferredObjectivePlanPreviewStatus =
  | 'at_risk'
  | 'cannot_meet'
  | 'invalid'
  | 'on_track'
  | 'satisfied'
  // The candidate could not be projected because the runtime lacked the
  // context the planner needs (no price horizon yet, missing device reading,
  // price-aware optimisation disabled, …). Distinct from `cannot_meet`, which
  // is a real planner verdict that the deadline cannot be met.
  | 'unavailable';

export type DeferredObjectivePlanPreviewUnavailableReason =
  | 'invalid_deadline'
  | 'invalid_session'
  | 'missing_capacity'
  | 'missing_device'
  | 'device_unmanaged'
  | 'needs_observation'
  | 'missing_prices'
  | 'missing_reading'
  | 'price_feature_disabled'
  | 'waiting_for_car'
  | 'progress_stale'
  | 'settings_unavailable'
  | 'unknown';

// Preview and persisted schedules share the same interval booking contract.
export type DeferredObjectivePlanPreviewInterval = DeferredObjectivePlanInterval;

// One native price interval, or an explicit unpublished gap (`price: null`).
// Both edges are absolute instants. Consumers position it by elapsed time and
// intersect scheduled intervals by coverage, so source-grid changes stay honest.
export type DeferredObjectivePlanPreviewPricePoint = {
  startsAtMs: number;
  endsAtMs: number;
  price: number | null;
};

export type DeferredObjectivePlanPreviewEstimate = {
  // Projected planner verdict for the candidate. `unavailable` means the
  // projection could not run (see the status union doc); the numeric fields
  // below are then all null.
  status: DeferredObjectivePlanPreviewStatus;
  departureTail?: import('./deferredObjectiveActivePlans.js').DeferredObjectiveDepartureTail;
  // Resolved by the horizon producer; preview surfaces do not infer a cause
  // from the schedule or from permission settings. Unavailable previews use none.
  budgetRole: 'none' | 'sole' | 'contributing';
  // The horizon producer's verdict on what bound the floor, the same value an
  // active plan's revision carries. Omitted when the floor was not short, as on
  // the revision. Lets the preview say that higher-priority load
  // (`higher_priority_load`), not a short window, holds the task back.
  floorShortfallCause?: DeferredObjectiveActivePlanFloorShortfallCause;
  // Present when `status === 'unavailable'`. Lets small preview surfaces explain
  // the real missing input instead of blaming every unavailable preview on
  // missing prices.
  unavailableReason?: DeferredObjectivePlanPreviewUnavailableReason;
  // Scheduled intervals the planner would book, ascending by
  // `startsAtMs`. Empty when nothing is scheduled (e.g. already-satisfied,
  // deadline passed, or `unavailable`).
  scheduledHours: DeferredObjectivePlanPreviewInterval[];
  // Projected finish/ETA in UTC ms, estimated from the last planned bucket's
  // fill ratio. Null when nothing is scheduled or the projection is
  // `unavailable`.
  projectedFinishAtMs: number | null;
  // Buffered energy (kWh) the planner would book to meet the deadline — the
  // same `mean + k·SE` figure the active-plan recorder persists, rounded to
  // milliWh. Null only when the projection is `unavailable`.
  energyEstimateKWh: number | null;
  // Mean-based energy (kWh) with no variance buffer — the honest "expected"
  // figure paired with `energyEstimateKWh` so a UI can render an
  // `expected…planned` range. Null when there is no buffer to show (cold-start,
  // bootstrap, steady device) or the projection is `unavailable`.
  energyExpectedKWh: number | null;
  // Estimated TOTAL cost = Σ(bucket price × bucket kWh) over the scheduled
  // hours, using the same per-bucket price data the planner's policy horizon
  // consumes. Null when nothing is scheduled, the projection is `unavailable`,
  // or no price was available for the scheduled buckets.
  costEstimate: number | null;
  // Money/amount unit for the TOTAL `costEstimate` — e.g. "øre", "kr", "NOK",
  // or the neutral "price units" fallback. This is deliberately an
  // amount unit, NOT a per-kWh rate ("øre/kWh"): `costEstimate` is a total, so
  // pairing it with a rate label would mislabel the value. Absent when the unit
  // is unknown or `costEstimate` is null.
  costUnit?: string;
  // Native-period price curve across the preview window (now → deadline), ascending by
  // `startsAtMs`. Lets the widget draw the price line and highlight the
  // `scheduledHours` against it. Absent when no price horizon is available
  // (the projection is then `unavailable`, or has no priced buckets to show).
  // No `priceAxisUnit` is published here: the create-task chart renders the curve
  // as a shape (no y-axis values), so a rate label has nothing to label. Add one
  // when/if the chart grows axis values.
  priceSeries?: DeferredObjectivePlanPreviewPricePoint[];
  // At-limit honesty flag. Even a coordinated preview cannot promise that the
  // measured house load will leave the planned capacity available right now.
  // `atPowerLimitNow` names the enabled power limit the measured whole-home
  // draw is already pressed against (`capacity`: at the configured hard cap;
  // `grid`: at the grid import target, where live control holds import; the one
  // reached first when both are enabled) when the candidate's plan would run the
  // device in the CURRENT
  // clock hour — so the projected "runs now" can overstate
  // what physically runs until something frees up. It is a FACTUAL signal
  // (measured draw vs an enabled limit), NOT a prompt to raise the limit (the cap
  // is physical), and never names a limit that is switched off. Absent when
  // there is no usable measured-draw reading, no enabled limit is pressed, or
  // the current hour is not scheduled.
  atPowerLimitNow?: PowerLimitAxis;
  // The rescue "Extra permissions" that SURVIVED the candidate's per-device
  // gate (`AppSmartTaskApi.gateCandidateExtraPermissions`). The producer is handed the
  // already-gated candidate, so this reflects exactly what the rescue would
  // persist — a non-eligible device sees `limitLowerPriorityDevices: false`
  // even though it requested it, because the gate drops a grant the planner
  // would ignore. A summary UI must derive its permission list from THIS, not
  // from the user's pre-gate request, or it claims a permission the rescue
  // won't grant. Absent when the candidate carried no rescue permissions at all.
  grantedRescuePermissions?: {
    exemptFromBudget: boolean;
    limitLowerPriorityDevices: boolean;
    pauseLowerPriorityDevices: boolean;
  };
};

// One quick-target choice for a new smart task: the target, the deadline PELS
// would plan toward (the earliest finish the power limits allow, plus slack so
// PELS can still skip an expensive hour), and the estimate for that deadline.
export type SmartTaskQuickTarget = {
  target: number;
  deadlineAtMs: number;
  estimate: DeferredObjectivePlanPreviewEstimate;
};

// The quick targets a device offers now. `ready` may list none: an energy task,
// a device at its maximum, or targets that cannot finish within a day leave the
// creation surface with Customize only. `unavailable` carries why no target can
// be timed at all (a charger with no car connected reads `invalid_session`).
export type SmartTaskQuickTargetsRead =
  | { state: 'ready'; targets: SmartTaskQuickTarget[] }
  | { state: 'unavailable'; reason: DeferredObjectivePlanPreviewUnavailableReason };

/** Device eligibility checks precede a preview of the accepted goal. */
export type SmartTaskCandidatePreview = DeferredObjectivePlanPreviewEstimate
  | { status: 'rejected'; reason: 'invalid_candidate' | 'device_not_eligible' | 'device_not_planned' };

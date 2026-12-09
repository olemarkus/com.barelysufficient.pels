import type { TaskEvaluation } from './taskEvaluation';
import type { TaskCompletion } from './taskCompletion';
import type { DeferredObjectiveKwhPerUnitSource, EvRateRung } from './profileEnergyResolution';
import type {
  DeferredObjectivePolicyHorizonUnavailableReason,
  PriceHorizonEntry,
} from './policyHorizon';
import type {
  DeferredObjectivePreparationOrigin,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveHorizonPlan } from './types';
import type { ObjectiveProgressDirectionRead } from '../types';
import type { StallEvidence } from '../../../packages/contracts/src/idleClassification';

// Injected by the wiring layer: resolves the price-layer allocation horizon for
// `[nowMs, deadlineAtMs)`. Defined as a closure (not a `CombinedPricesV2` input)
// so this leafward subsystem never imports the `lib/price` peer — the producer
// (`buildPriceHorizonFromPeriods` in lib/price) lives in the price layer.
export type TaskPriceBasis = 'import' | 'planning';
export type BuildPriceHorizon = (nowMs: number, deadlineAtMs: number, basis: TaskPriceBasis) => PriceHorizonEntry[];

// Injected by the wiring layer: reads the observer-layer idle classifier
// (`lib/observer/idleClassifier.ts`). `undefined` is the classifier's own
// answer that the device has no reportable classification right now.
export type DeferredObjectiveStallClassificationReader = (
  deviceId: string,
) => StallEvidence | undefined;

/**
 * Why a diagnostic carries no trajectory verdict.
 *
 * OWNED BY: this module, and it is the planner-facing contract — the codes are
 * consumed as data (label tables, untrustworthy-progress sets, preview reasons),
 * never parsed as prose. Callers may rely on each code naming ONE cause: a code
 * that says "missing device" must not be reused for a device that is present
 * but out of scope, which is why the exclusions carry their own arms. Governing
 * note: `notes/deferred-load-objectives/README.md` § reason codes.
 */
export type DeferredObjectiveDiagnosticReasonCode =
  | DeferredObjectivePolicyHorizonUnavailableReason
  // The task's device belongs to a separate-meter sub-home (multi-home v1
  // scopes smart tasks to the main home). Dedicated code so an EXISTING task
  // whose device is later moved to a sub-home reads honestly, instead of the
  // misleading `objective_missing_device` (the device is present — it is out
  // of scope). Like `objective_missing_device`, the diagnostic is `unknown`
  // and never plans: admission treats it as inactive, releasing the device to
  // normal control.
  | 'objective_device_in_sub_home'
  // The owner turned "Managed by PELS" off for the task's device. Same shape as
  // the sub-home code and for the same reason: the device is present, it is out
  // of the planned set, and `objective_missing_device` would be a lie. The task
  // pauses rather than ending — nothing is deleted, and the first cycle after
  // the device is managed again plans it normally.
  | 'objective_device_unmanaged'
  | 'objective_waiting_for_plan'
  | 'objective_invalid_deadline'
  | 'objective_invalid_session'
  | 'objective_missing_capacity'
  | 'objective_missing_charge_rate'
  | 'objective_missing_device'
  | 'objective_missing_temperature'
  | 'objective_waiting_for_car'
  | 'objective_progress_stale'
  // Confirmed device-side delivery causes the horizon plan cannot see, set by
  // the live overlay in `deliveryEvidence.ts:reportTaskDeliveryStatus`: the
  // device stopped accepting energy, stopped at its own limit, or is held by
  // its own schedule.
  | 'objective_not_accepting_energy'
  | 'objective_device_limit'
  | 'objective_device_schedule'
  // Live status resolved to `satisfied` because the device parked in a stall
  // classification (see `withStallSatisfiedStatus`). `near_target` = inside
  // the hysteresis band; `device_capped` = at the device's own internal cap.
  | 'objective_stalled_near_target'
  | 'objective_stalled_device_capped';

type BaseDeferredObjectiveDiagnostic = {
  preparation?: DeferredObjectivePreparationOrigin;
  evaluation: TaskEvaluation;
  deviceId: string;
  // Whether progress toward this task moves up or down. Resolved at the
  // device/progress boundary, then carried through gates that compare units.
  progressDirection: ObjectiveProgressDirectionRead;
  deviceName?: string;
  objectiveId: string;
  enforcement: DeferredObjectiveSettingsEntry['enforcement'];
  /**
   * The trajectory verdict, or the reason there is none.
   *
   * Split deliberately. `status` used to carry a `'unknown'` arm alongside the
   * real verdicts (`on_track` / `at_risk` / `cannot_meet` / `satisfied` /
   * `invalid`), stamped for transient DATA problems — a missing rate, an
   * unavailable battery level. Every consumer then had to remember to branch on
   * a value that meant "we could not compute one", and one that forgot shipped
   * a bug: gating the external-off overlay on the live status meant a degraded
   * reading silently reverted every surface to a cached **On track** while the
   * device was held off.
   *
   * With the union, "no verdict" cannot be mistaken for a verdict — reach the
   * status through `resolvedTrajectoryStatus`, which answers `undefined` when
   * there is none. The `'unknown'` arm survives only on the PUBLISHED status
   * (`DeferredObjectivePublishedStatus`), where the UI needs something to show;
   * `statusTransitions` maps it at that boundary and nowhere else.
   */
  trajectory:
    | { kind: 'resolved'; status: DeferredObjectiveHorizonPlan['status'] }
    | { kind: 'unavailable'; reasonCode: DeferredObjectiveDiagnosticReasonCode };
  reasonCode: DeferredObjectiveDiagnosticReasonCode | DeferredObjectiveHorizonPlan['statusDetail'];
  targetPercent: number | null;
  currentPercent: number | null;
  // Unit-AGNOSTIC current/target reading, in the task's own unit, identical to
  // the kind-split `currentTemperatureC`/`targetTemperatureC` (temperature),
  // `currentPercent`/`targetPercent` (ev_soc) or the kWh delivered /
  // `targetEnergyKWh` (energy, which has no current column of its own). A
  // heater, an EV and a relay are the same planning problem; the unit is only a
  // display label (resolve it via `unitForObjectiveKind(objectiveKind)`).
  // Consumers read these instead of forking on `objectiveKind` to pick a value.
  // Invariant, for every diagnostic:
  //   temperature: currentValue === currentTemperatureC, targetValue === targetTemperatureC
  //   ev_soc:      currentValue === currentPercent,      targetValue === targetPercent
  //   energy:      targetValue === targetEnergyKWh, and currentPercent is null
  currentValue: number | null;
  targetValue: number;
  // Reporting-only device ceiling in the same unit, capped by a known car limit.
  // Energy sizing, allocation and completion always use the requested targetValue.
  reachableTargetValue: number;
  completion: TaskCompletion | { kind: 'inactive' };
  deadlineAtMs: number | null;
  deadlineLocalTime: string;
  energyNeededKWh: number | null;
  // Mean-based estimate (no variance buffer). Pairs with the buffered
  // `energyNeededKWh` so the UI can render an `expected…planned` range. Omitted
  // on the unresolved paths; absent or equal to `energyNeededKWh` means there is
  // no buffer to show (cold-start, bootstrap, steady device).
  energyExpectedKWh?: number | null;
  // Banded remaining-interval display average (kWh/unit), kind-agnostic. Shifts
  // as a task crosses bands. Sourced from `profileEnergy.kWhPerUnit`.
  kWhPerUnitBanded: number | null;
  // Buffered per-unit rate (`energyNeededKWh / remainingUnits`), kind-agnostic.
  // The buffered-currency analog of the mean `kWhPerUnitBanded`.
  // Consumed by the unit-milestone stamp so the cumulative milestone lands on
  // target instead of overshooting by the buffer ratio. Optional/back-compatible:
  // absent on legacy diagnostics, where the stamp falls back to the mean rate.
  kWhPerUnitBuffered?: number | null;
  // Sample-driven global learned mean (kWh/unit), kind-agnostic. Distinct from
  // `kWhPerUnitBanded`, which is the banded remaining-interval display average
  // and so shifts as a task crosses bands.
  // This only moves on genuine rate drift, so it is the stable statistic the
  // active-plan recorder's `measured_deviation` detector compares. Null on
  // bootstrap / unresolved. See `profileEnergyResolution.kWhPerUnitMean`.
  kwhPerUnitLearnedMean: number | null;
  rateConfidence: string | null;
  // Band-aware aggregated confidence for the smart-task chip. Honest about
  // whether the *model in use* (bands integrated for this resolution) is
  // well-supported, instead of the raw per-sample CV which sits at "low" on
  // thermal devices effectively forever. Null on bootstrap / unresolved.
  displayConfidence: 'low' | 'medium' | 'high' | null;
  kwhPerUnitSource: DeferredObjectiveKwhPerUnitSource | null;
  // Which profile-ladder rung sized an EV battery task (`EvRateRung`); null for
  // other kinds and when no rate was resolved. Debug payload only.
  evRateRung: EvRateRung | null;
  // Number of accepted samples that produced the learned profile mean. Zero
  // when `kwhPerUnitSource` is `bootstrap` or null. Surfaced so the UI can
  // explain EV learning progress without re-reading the profile store.
  kwhPerUnitAcceptedSamples: number;
  // UTC ms of the last accepted sample. Null when no learned profile exists
  // yet (bootstrap or unresolved).
  kwhPerUnitLastAcceptedAtMs: number | null;
  // The "useful" planning power in kW that the planner would commit per
  // active hour. For stepped devices this is the lowest non-zero step's
  // useful power; for binary devices (EV chargers) it is the single step's
  // useful power. Null when no steps were resolvable. Surfaced as the
  // "Y.Y kW" speed-mode reading in the hero meta line.
  planningSpeedKw: number | null;
  /** Present only on a fresh allocation constrained by learned sustainable heating power. */
  heatingDeliveryBasis?: 'learned';
  // The device's measured draw this tick, as the observer resolved it. A watt
  // reading is a level that holds until the next report, so the plan-history
  // recorder books it over its own tick clock. Null only when the device is
  // missing from this tick's roster.
  currentDrawKw: number | null;
  // Planning-affecting rescue permissions participate in the active-plan signature
  // so permission edits invalidate stale committed schedules.
  rescue?: DeferredObjectiveRescuePermissions;
  departureMode?: import('../../../packages/contracts/src/deferredObjectiveSettings').EvDepartureMode;
  horizonBucketCount: number;
  expectedStepId: string | null;
  // The live step ladder was unavailable this cycle and the diagnostic was served
  // from the frozen committed plan instead of degrading to `unknown` (a
  // flow-registered stepped profile does not survive an app restart until the
  // Flow re-fires; SDK reads transiently fail — see `diagnosticsBridge`). Pure
  // log-visibility flag: admission and every other consumer treat the diagnostic
  // identically; `expectedStepId` is null while it is set.
  liveStepsUnavailable?: true;
  horizonPlan?: DeferredObjectiveHorizonPlan;
  // Batch-allocation provenance. The recorder persists the signature on fresh
  // revisions and may replace (rather than floor-merge) a lower-priority
  // commitment when higher-priority claims changed its future schedule.
  allocationContextSignature?: string;
  /** Position in the eligible device roster used for this fresh allocation. */
  allocationRank?: number;
  replaceCommitment?: true;
  /** This fresh heating plan was sized against a materially different delivery rate. */
  heatingDeliveryRateChanged?: true;
  /** A lifecycle queue turn authorizes a fresh revision even after the settle window. */
  scheduledReplan?: true;
  /** This non-EV binary energy task can safely retry using its expected draw. */
  energyIdleEligible?: true;
  /** An ordinary allocation after renewed draw now backs the task. */
  energyIdleBookingRestored?: true;
  /** This turn is removing positive future bookings while the task is idle. */
  releasesIdleBookings?: true;
  /** This reopened task's new bookings fit around all committed tasks. */
  restoresIdleBookings?: true;
  /** The task's queue turn could not allocate and served its commitment in this context. */
  contextReviewed?: true;
  // True only while the current bucket is a planned bucket for a smart task whose "exempt
  // from budget" rescue permission is active. Admission consumes this flat flag to set the
  // device's existing `budgetExempt` for that bucket; idle/background cycles stay normal.
  budgetExemptApplied?: boolean;
  // True when the "limit lower-priority devices" rescue permission is granted (mode
  // 'always'). Admission consumes this flat flag to engage the device's boost while the
  // task is in its planned hours, so the existing escalation/shedding machinery claims
  // capacity from lower-priority devices. Producer resolves it; consumers don't re-derive.
  limitLowerPriorityApplied?: boolean;
  // True when the "pause lower-priority devices" rescue permission is granted (mode
  // 'always'). Admission consumes this flat flag to set the device's `reservesStartupPower`
  // while the task is in its planned hours. Unlike `limitLowerPriorityApplied`, this does
  // NOT engage boost and sheds nobody — the plan layer holds the device's lowest-active-step
  // power back from lower-priority devices' admission until it starts. Producer resolves it;
  // consumers don't re-derive.
  pauseLowerPriorityApplied?: boolean;
};

export type { BaseDeferredObjectiveDiagnostic };

// Discriminated by `objectiveKind`. Temperature variants always carry a
// numeric `targetTemperatureC` (the setting requires it); EV variants omit
// both temperature fields entirely so consumers can't accidentally read
// them. `currentTemperatureC` stays `number | null` on the temperature
// variant because sensor reads can legitimately fail. The energy variant
// carries its target in kWh and reads its progress as `currentValue` (energy fed
// since the task started); it has neither a percent nor a temperature.
export type DeferredObjectiveDiagnostic =
  | (BaseDeferredObjectiveDiagnostic & {
    objectiveKind: 'temperature';
    targetTemperatureC: number;
    currentTemperatureC: number | null;
  })
  | (BaseDeferredObjectiveDiagnostic & {
    objectiveKind: 'ev_soc';
    targetTemperatureC?: never;
    currentTemperatureC?: never;
  })
  | (BaseDeferredObjectiveDiagnostic & {
    objectiveKind: 'energy';
    targetEnergyKWh: number;
    targetTemperatureC?: never;
    currentTemperatureC?: never;
  });

/** Expired tasks remain observable for finalization, but no longer govern a device or publish live status. */
export const isDeferredObjectiveExpired = (diagnostic: DeferredObjectiveDiagnostic, nowMs: number): boolean => (
  diagnostic.deadlineAtMs !== null && diagnostic.deadlineAtMs <= nowMs
);

/**
 * The trajectory verdict when there is one, `undefined` when there is not.
 *
 * The single accessor for `trajectory`, so a consumer asking "is this task
 * satisfied?" gets `false` for a diagnostic that could not be computed, rather
 * than having to remember that one arm of an enum means "no answer".
 */
export const resolvedTrajectoryStatus = (
  diagnostic: Pick<BaseDeferredObjectiveDiagnostic, 'trajectory'>,
): DeferredObjectiveHorizonPlan['status'] | undefined => (
  diagnostic.trajectory.kind === 'resolved' ? diagnostic.trajectory.status : undefined
);

/**
 * Whether the car's own charge limit is what holds this task short of its
 * target: the reachable target sits below the owner's, and so does the reading.
 * A task satisfied while this holds is satisfied only at the car's limit. A car
 * that arrived above both (fast-charged on a trip) reached the owner's target,
 * and is met the ordinary way.
 */
export const isCarLimitBinding = (diagnostic: DeferredObjectiveDiagnostic): boolean => (
  diagnostic.targetValue !== null
  && diagnostic.currentValue !== null
  && diagnostic.reachableTargetValue < diagnostic.targetValue
  && diagnostic.currentValue < diagnostic.targetValue
);

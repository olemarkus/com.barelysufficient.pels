/**
 * One record per plan reason code: every classification the planner, executor,
 * diagnostics and logging make of a reason code, in one place. The table is
 * `satisfies Record<PlanReasonCode, PlanReasonCodeDescriptor>` with every facet
 * required, so a new code does not compile until it is classified once, here.
 * The lookups below are built from it once, at module load.
 *
 * Pure reason-code facts: no planner state, timing or device shape. Whether a
 * device may carry a code also depends on its posture flags, which the
 * planner's reason validation checks.
 */
import { PLAN_REASON_CODES, type PlanReasonCode } from '../../packages/shared-domain/src/planReasonSemantics';
import type { DeviceDiagnosticsStarvationCountingCause } from '../../packages/contracts/src/deviceDiagnosticsTypes';

export type PlanStarvationPauseReason =
  | 'restore'
  | 'keep'
  | 'inactive'
  | 'deferred_objective_avoid'
  | 'deferred_objective_departure'
  | 'deferred_objective_satisfied'
  | 'deferred_objective_battery_discharge'
  | 'deferred_objective_waiting_for_plan'
  | 'awaiting_solar_surplus'
  | 'awaiting_pels_start';

export type PlanReasonPlannedState = 'keep' | 'shed' | 'inactive';

/** A plan-device posture a reason asserts (`validatePlanReasonPair`). */
export type PlanReasonPostureFlag =
  | 'surplusOnly'
  | 'surplusTracking'
  | 'externalOffHoldActive'
  | 'startPolicyHoldActive'
  | 'chargeTargetHeld'
  | 'carCurrentRangeHeld';

/**
 * The membership classes; each consumer documents its class where it reads it.
 * - `restoreAdmissionHold`, `blocksDeferredRestore`,
 *   `allowsSteppedKeepInvariantRestore`, `cooldownBlock`, `smartTaskHold`:
 *   `planDecisionSemantics.ts`.
 * - `waitingForPower`: the activity log (`lib/plan/deviceOverviewLog.ts`).
 * - `steppedPowerHold`: `lib/plan/steppedFairness.ts`.
 * - `steppedFairnessExplainsOther`: `lib/plan/planSteppedFairnessHold.ts`.
 * - `steppedStepUpWait`: `lib/plan/planSteppedStepUpHold.ts`.
 */
export type PlanReasonClass =
  | 'restoreAdmissionHold'
  | 'blocksDeferredRestore'
  | 'allowsSteppedKeepInvariantRestore'
  | 'cooldownBlock'
  | 'smartTaskHold'
  | 'waitingForPower'
  | 'steppedPowerHold'
  | 'steppedFairnessExplainsOther'
  | 'steppedStepUpWait';

/**
 * How a reason sets the starvation clock behind the "Held back" badge and the
 * "Let it run now" rescue (`resolveStarvationSuppressionSemantics`). The rule
 * (owner ruling, 2026-08-08; `notes/starvation/README.md`): the clock runs
 * whenever PELS is the reason the device is down, and the counting cause names
 * WHICH hold, so device detail can tell a cooldown from a reservation. If the
 * owner or the device is the reason, it pauses. Who turned the device off
 * decides, never how transient the hold is. Whether a headroom hold is the
 * budget's is decided per device where reasons are folded
 * (`isBudgetReleasableHold`, `lib/plan/planReasonShortfall.ts`), which hands
 * this lookup `dailyBudget` for one; do not pull that condition in here.
 */
export type PlanReasonStarvation =
  | 'none'
  | { paused: PlanStarvationPauseReason }
  | { counting: DeviceDiagnosticsStarvationCountingCause };

export type PlanReasonCodeDescriptor = {
  /** The planned states the reason may ride; validation names them in this table's order. */
  plannedStates: readonly PlanReasonPlannedState[];
  /** The device must carry one of these postures to carry the reason; empty when none is asked. */
  postureFlags: readonly PlanReasonPostureFlag[];
  starvation: PlanReasonStarvation;
  classes: readonly PlanReasonClass[];
};

export const PLAN_REASON_CODE_DESCRIPTORS = {
  [PLAN_REASON_CODES.none]: {
    plannedStates: [], postureFlags: [],
    starvation: 'none',
    classes: [],
  },
  // `keep` is the device running normally: PELS has not turned it off, so the
  // starvation clock pauses.
  [PLAN_REASON_CODES.keep]: {
    plannedStates: ['keep'], postureFlags: [],
    starvation: { paused: 'keep' },
    classes: ['allowsSteppedKeepInvariantRestore', 'steppedFairnessExplainsOther', 'steppedStepUpWait'],
  },
  // A restore code that lands on a keep-state device that is ON and merely
  // wants a step up, so the starvation clock pauses for it, unlike its
  // `restorePending` siblings.
  [PLAN_REASON_CODES.restoreNeed]: {
    plannedStates: ['keep'], postureFlags: [],
    starvation: { paused: 'restore' },
    classes: ['allowsSteppedKeepInvariantRestore'],
  },
  [PLAN_REASON_CODES.swapPending]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'swap_pending' },
    classes: ['waitingForPower', 'steppedPowerHold'],
  },
  [PLAN_REASON_CODES.swappedOut]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'swapped_out' },
    classes: ['waitingForPower', 'steppedPowerHold'],
  },
  [PLAN_REASON_CODES.hourlyBudget]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'hourly_budget' },
    classes: ['waitingForPower'],
  },
  // `dailyBudget` and `hourlyBudget` do not block a deferred restore, but the
  // coupling is LATENT today: `buildExecutableReleaseIntent` requires
  // `plannedState === 'keep'` before consulting the reason, and every
  // budget-attributed hold rides a shed device, so a smart-task binary_restore
  // cannot lift those holds. Pinned in `test/unit/planDecisionSemantics.test.ts`;
  // if budget holds ever ride keep-state devices, revisit deliberately.
  [PLAN_REASON_CODES.dailyBudget]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'daily_budget' },
    classes: ['waitingForPower', 'steppedPowerHold'],
  },
  // The same headroom hold read with the end-of-hour drain's cut. It rides
  // keep-state stepped devices too, so it blocks a deferred restore the same way,
  // and it counts as the same admission hold.
  [PLAN_REASON_CODES.endOfHourDrain]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'insufficient_headroom' },
    classes: ['blocksDeferredRestore', 'waitingForPower'],
  },
  [PLAN_REASON_CODES.shortfall]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'shortfall' },
    classes: ['waitingForPower', 'steppedPowerHold'],
  },
  // The three timers PELS runs against itself (`cooldownShedding`,
  // `cooldownRestore`, `meterSettling`) count: they are its own pacing, not a
  // reprieve for the device, which stays off across them.
  [PLAN_REASON_CODES.cooldownShedding]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'cooldown' },
    classes: ['blocksDeferredRestore', 'cooldownBlock', 'waitingForPower', 'steppedFairnessExplainsOther'],
  },
  [PLAN_REASON_CODES.cooldownRestore]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'cooldown' },
    classes: ['restoreAdmissionHold', 'blocksDeferredRestore', 'cooldownBlock', 'waitingForPower'],
  },
  [PLAN_REASON_CODES.meterSettling]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'cooldown' },
    classes: [
      'restoreAdmissionHold', 'blocksDeferredRestore', 'cooldownBlock', 'waitingForPower',
      'steppedFairnessExplainsOther',
    ],
  },
  [PLAN_REASON_CODES.activationBackoff]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'activation_backoff' },
    classes: ['blocksDeferredRestore'],
  },
  // The planner declined to resume this device this cycle: it is off because
  // PELS says so, whether the queue is busy (`restorePending`) or other devices
  // have not settled yet (`waitingForOtherDevices`). Its counting cause shares the
  // `restore` name with `restoreNeed`'s pause reason, because the two read
  // identically to a user.
  [PLAN_REASON_CODES.restorePending]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'restore' },
    classes: ['blocksDeferredRestore', 'cooldownBlock', 'waitingForPower'],
  },
  [PLAN_REASON_CODES.restoreThrottled]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'restore_throttled' },
    classes: ['blocksDeferredRestore', 'waitingForPower'],
  },
  [PLAN_REASON_CODES.waitingForOtherDevices]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'restore' },
    classes: ['restoreAdmissionHold', 'blocksDeferredRestore', 'waitingForPower'],
  },
  [PLAN_REASON_CODES.insufficientHeadroom]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'insufficient_headroom' },
    classes: ['blocksDeferredRestore', 'waitingForPower', 'steppedStepUpWait', 'steppedPowerHold'],
  },
  // Unplugged or physically unavailable: not PELS's doing, so the starvation
  // clock pauses.
  [PLAN_REASON_CODES.inactive]: {
    plannedStates: ['inactive'], postureFlags: [],
    starvation: { paused: 'inactive' },
    classes: [],
  },
  [PLAN_REASON_CODES.capacity]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'capacity' },
    classes: ['blocksDeferredRestore', 'waitingForPower', 'steppedPowerHold'],
  },
  [PLAN_REASON_CODES.gridImport]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'capacity' },
    classes: ['blocksDeferredRestore', 'waitingForPower', 'steppedPowerHold'],
  },
  [PLAN_REASON_CODES.phaseLimit]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { counting: 'capacity' },
    classes: ['blocksDeferredRestore', 'waitingForPower', 'steppedPowerHold'],
  },
  // The silent-meter fail-closed pass's directive: `shed` and nothing else. With
  // no measurement nothing admits a resume, a smart task's included; the pass
  // marks every device `shed`, which `buildExecutableReleaseIntent` never
  // consults, so blocking the deferred restore changes nothing today and says so
  // outright. No starvation entry, deliberately: only that pass mints it, and it
  // observes no diagnostics (`planBuilderSilentMeter.ts` never calls
  // `observeDiagnostics`), while every measured build re-derives its reasons.
  // Give it one only together with a path that observes it, and a cause of its
  // own: no existing one describes a meter that stopped reporting.
  [PLAN_REASON_CODES.meterSilent]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  // The silent-meter hold: a device left on (`keep`) or off (`inactive`) as it is
  // (`planBuilderSilentMeter.ts`). Nothing starts it without a measurement
  // either, so it blocks a deferred restore.
  [PLAN_REASON_CODES.meterSilentHold]: {
    plannedStates: ['keep', 'inactive'], postureFlags: [],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  // The smart-task holds pause the starvation clock: PELS turned the device off
  // at the owner's own explicit request, and flagging "Held back" or offering
  // "Let it run now" would tell the owner their own setting is a problem.
  // `deferredObjectiveAvoid` defers to a cheaper or reserved hour;
  // `deferredObjectiveSatisfied` holds a reached target until the ready-by time.
  [PLAN_REASON_CODES.deferredObjectiveAvoid]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { paused: 'deferred_objective_avoid' },
    classes: ['smartTaskHold'],
  },
  [PLAN_REASON_CODES.deferredObjectiveDeparture]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { paused: 'deferred_objective_departure' },
    classes: ['smartTaskHold'],
  },
  [PLAN_REASON_CODES.deferredObjectiveWaitingForPlan]: {
    plannedStates: ['keep'], postureFlags: [],
    starvation: { paused: 'deferred_objective_waiting_for_plan' },
    classes: ['smartTaskHold'],
  },
  [PLAN_REASON_CODES.deferredObjectiveSatisfied]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { paused: 'deferred_objective_satisfied' },
    classes: ['smartTaskHold'],
  },
  [PLAN_REASON_CODES.deferredObjectiveBatteryDischarge]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: { paused: 'deferred_objective_battery_discharge' },
    classes: ['smartTaskHold'],
  },
  // The "Run on solar surplus" hold, a standing baseline-off posture: a
  // smart-task binary_restore must never lift it (the plan-side
  // admittedDeviceIds exclusion means the two should not co-occur; this is the
  // defense-in-depth classifier). It pauses the starvation clock as an opted-in
  // posture. Either surplus posture that can hold a device OFF earns the reason:
  // the binary dump load, and a tracking device whose allocation clamped it to an
  // off rung. A tracking device under the `'minimum'` floor is limited rather
  // than held, so it never carries this code.
  [PLAN_REASON_CODES.awaitingSolarSurplus]: {
    plannedStates: ['shed'], postureFlags: ['surplusOnly', 'surplusTracking'],
    starvation: { paused: 'awaiting_solar_surplus' },
    classes: ['blocksDeferredRestore'],
  },
  // The "Only PELS starts this device" hold, legal in BOTH states, and the pair is
  // the whole lifecycle: `shed` while the device still runs (which actuates the
  // turn-off), `inactive` once it is off (which makes the card read `Off`). It is
  // PERMANENT by design: a device with no smart task carries it on every build.
  // An earlier draft shipped the hold without its `shed` entry, so every affected
  // device logged `plan_reason_pair_invalid` on every rebuild; a new reason is
  // not landed until a full build has produced it
  // (`test/integration/startPolicyPlanBuild.test.ts`).
  // It blocks a deferred restore like its solar twin: a task whose current hour
  // is idle must not have its release lift the very hold that idleness
  // justifies. It pauses the starvation clock because the device stays
  // starvation-ELIGIBLE (unlike `externalOffHold`); without an entry device
  // detail would read "Service reason unknown". It pairs with
  // `startPolicyHoldActive`, the derived per-cycle answer `buildBasePlanDevice`
  // stamps from the one shared predicate, so the reason and the posture come
  // from the same place.
  [PLAN_REASON_CODES.awaitingPelsStart]: {
    plannedStates: ['shed', 'inactive'], postureFlags: ['startPolicyHoldActive'],
    starvation: { paused: 'awaiting_pels_start' },
    classes: ['blocksDeferredRestore'],
  },
  // The charge target's three reasons have the start-policy lifecycle (`shed` while
  // the charger runs, `inactive` once it is off) and pair with the hold
  // `buildBasePlanDevice` stamps from `resolveHeldChargeTarget`. Only a `planned`
  // decision lifts them, and that lift removes the reason before the plan is
  // built, so a deferred restore under either would come from a task that is not
  // driving the charger.
  [PLAN_REASON_CODES.chargeTargetReached]: {
    plannedStates: ['shed', 'inactive'], postureFlags: ['chargeTargetHeld'],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  [PLAN_REASON_CODES.carLimitReached]: {
    plannedStates: ['shed', 'inactive'], postureFlags: ['chargeTargetHeld'],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  [PLAN_REASON_CODES.awaitingBatteryLevel]: {
    plannedStates: ['shed', 'inactive'], postureFlags: ['chargeTargetHeld'],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  [PLAN_REASON_CODES.carCurrentRangeUnavailable]: {
    plannedStates: ['shed', 'inactive'], postureFlags: ['carCurrentRangeHeld'],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  // No starvation entry, deliberately: a device the owner turned off outside
  // PELS is excluded from starvation ELIGIBILITY upstream
  // (`resolveEligibleForStarvation`, `lib/plan/planDiagnostics.ts`), which resets
  // any accrual instead of latching a paused episode
  // (`test/integration/externalOffHoldPlan.test.ts`).
  [PLAN_REASON_CODES.externalOffHold]: {
    plannedStates: ['inactive'], postureFlags: ['externalOffHoldActive'],
    starvation: 'none',
    classes: [],
  },
  [PLAN_REASON_CODES.neutralStartupHold]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: 'none',
    classes: [],
  },
  [PLAN_REASON_CODES.startupStabilization]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: 'none',
    classes: ['blocksDeferredRestore'],
  },
  [PLAN_REASON_CODES.capacityControlOff]: {
    plannedStates: ['keep'], postureFlags: [],
    starvation: 'none',
    classes: [],
  },
  [PLAN_REASON_CODES.shedInvariant]: {
    plannedStates: ['keep'], postureFlags: [],
    starvation: 'none',
    classes: ['blocksDeferredRestore', 'steppedFairnessExplainsOther'],
  },
  // A startup reservation is a restore admission hold: the planner declined to
  // resume this cycle, it did not decide to switch anything off. That makes "a
  // startup reservation never raises or restores a device" structurally true;
  // without it the reject path's `plannedState: 'shed'` builds a shed intent that
  // only the executor's already-off precheck swallows. A kept stepped device
  // under it can still be stepped down (`executableSteppedLoadProjection.ts`).
  // One smart task's binary_restore must not lift another task's reservation:
  // the reserving device is higher priority by construction. It counts: the
  // reserve is bounded (`HEADROOM_RESERVE_MAX_MS`) and issues no write, but the
  // held device is still off by PELS's decision
  // (`notes/deferred-load-objectives/preemptive-power-reservation.md`).
  [PLAN_REASON_CODES.reservedForStart]: {
    plannedStates: ['keep', 'shed'], postureFlags: [],
    starvation: { counting: 'reserved_for_start' },
    classes: ['restoreAdmissionHold', 'blocksDeferredRestore', 'waitingForPower'],
  },
  // A last-resort relay whose maximum never fits the limit: the planner keeps it
  // off, the same class of hold as a declined resume.
  [PLAN_REASON_CODES.lastResortAboveLimit]: {
    plannedStates: ['shed'], postureFlags: [],
    starvation: 'none',
    classes: ['restoreAdmissionHold', 'blocksDeferredRestore'],
  },
} as const satisfies Record<PlanReasonCode, PlanReasonCodeDescriptor>;

const DESCRIPTOR_ENTRIES = Object.entries(PLAN_REASON_CODE_DESCRIPTORS) as [PlanReasonCode, PlanReasonCodeDescriptor][];

const codesWhere = (matches: (descriptor: PlanReasonCodeDescriptor) => boolean): PlanReasonCode[] => (
  DESCRIPTOR_ENTRIES.filter(([, descriptor]) => matches(descriptor)).map(([code]) => code)
);

const codesIn = (reasonClass: PlanReasonClass): ReadonlySet<PlanReasonCode> => (
  new Set(codesWhere((descriptor) => descriptor.classes.includes(reasonClass)))
);

/** The codes in each class, as sets built once at module load. */
export const PLAN_REASON_CODES_BY_CLASS = {
  restoreAdmissionHold: codesIn('restoreAdmissionHold'),
  blocksDeferredRestore: codesIn('blocksDeferredRestore'),
  allowsSteppedKeepInvariantRestore: codesIn('allowsSteppedKeepInvariantRestore'),
  cooldownBlock: codesIn('cooldownBlock'),
  smartTaskHold: codesIn('smartTaskHold'),
  waitingForPower: codesIn('waitingForPower'),
  steppedPowerHold: codesIn('steppedPowerHold'),
  steppedFairnessExplainsOther: codesIn('steppedFairnessExplainsOther'),
  steppedStepUpWait: codesIn('steppedStepUpWait'),
} as const satisfies Record<PlanReasonClass, ReadonlySet<PlanReasonCode>>;

/** The codes each planned state may carry, in table order. */
export const PLAN_REASON_CODES_BY_PLANNED_STATE = {
  keep: codesWhere((descriptor) => descriptor.plannedStates.includes('keep')),
  shed: codesWhere((descriptor) => descriptor.plannedStates.includes('shed')),
  inactive: codesWhere((descriptor) => descriptor.plannedStates.includes('inactive')),
} as const satisfies Record<PlanReasonPlannedState, readonly PlanReasonCode[]>;

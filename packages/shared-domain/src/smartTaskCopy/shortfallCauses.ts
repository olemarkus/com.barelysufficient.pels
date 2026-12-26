// What holds a smart task back from its target: the car's own charge limit,
// a confirmed device-side stop, or the daily budget, with the why and recourse
// lines the detail hero, the list card and the widget share.
import type {
  DeferredObjectiveActivePlanCarChargeLimitV1,
  DeferredObjectiveActivePlanDiagnosticReason,
  DeferredObjectiveActivePlanFloorShortfallCause,
} from '../../../contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveSettingsKind } from '../../../contracts/src/deferredObjectiveSettings';
import { formatSmartTaskGoalValue } from './valueFormat';

export const WHY_CANNOT_MEET_BUDGET = 'Today’s daily budget runs out before the deadline.';
export const WHY_CANNOT_MEET_DEVICE = 'Not enough delivery before the deadline.';
// At-risk is the same two causes as cannot-finish, hedged to "may" because the
// task can still land. Disambiguated so the detail panel never shows the
// "time OR budget" guess the user would otherwise have to resolve themselves.
export const WHY_AT_RISK_BUDGET = 'Today’s daily budget may run out before the deadline.';
const WHY_AT_RISK_TIME = 'Limited time left before the deadline.';
// The window is long enough, but higher-priority tasks and devices use the room
// the house limit leaves (`higher_priority_load`). Says nothing about time.
export const WHY_AT_RISK_HIGHER_PRIORITY_LOAD = 'Other devices use the power your limit allows before the deadline.';
// The budget squeezed the schedule without being the whole reason. Deliberately
// does NOT point at Budget settings the way the sole-cause lines do — lifting the
// budget would not close this gap, and the honest lever is the task's own
// permission (see `cannotMeetDailyBudgetContributed` for the hero's wording).
export const WHY_CANNOT_MEET_BUDGET_PARTIAL = 'Today’s daily budget is holding part of this back, '
  + 'but there is not enough time either.';
export const WHY_AT_RISK_BUDGET_PARTIAL = 'Today’s daily budget may be holding part of this back, '
  + 'and time is short too.';

// Exported so the widget's recently-ended detail reuses the SAME recourse copy
// for a Missed task that the active cannot-finish path uses — budget-bound vs
// device-bound — keeping the two surfaces consistent and hard-cap-safe (never
// "raise the cap"). Which one applies is resolved per missed entry in the
// widget payload builder from the plan snapshot's daily-budget-exhausted count.
export const RECOURSE_CANNOT_MEET_BUDGET = 'Budget settings show whether future days need power reserved earlier.';
export const RECOURSE_CANNOT_MEET_DEVICE = 'Check the device and its settings.';
export const RECOURSE_BUDGET_PARTIAL = 'Edit the task and open Extra permissions to let it go over budget.';

/**
 * An EV smart task whose car's own charge limit sits below its target: the
 * car's limit, the owner's target above it, and whether the car has reached the
 * limit. The task plans to the limit; a car stopped there has not met the
 * task, which reads Device idle until the limit is raised. Only an EV task
 * carries one, so both values are percentages.
 */
export type SmartTaskCarChargeLimit = { limitValue: number; targetValue: number; reached: boolean };

/** Resolves the cap from a plan's flat fields; null unless the limit sits below the target. */
export const resolveSmartTaskCarChargeLimit = (
  carChargeLimit: DeferredObjectiveActivePlanCarChargeLimitV1 | undefined,
  targetValue: number | null,
): SmartTaskCarChargeLimit | null => (
  carChargeLimit !== undefined && targetValue !== null && carChargeLimit.limitValue < targetValue
    ? { limitValue: carChargeLimit.limitValue, targetValue, reached: carChargeLimit.reached }
    : null
);

const formatCarLimitPercent = (value: number): string => formatSmartTaskGoalValue(value, '%');

/** The car-side action while a task whose car stopped at its own limit runs. */
export const RECOURSE_RAISE_CAR_LIMIT = 'Raise the car’s charge limit to continue the task.';
/** The car-side action for an ended run whose car stopped at its own limit. */
export const RECOURSE_RAISE_CAR_LIMIT_NEXT_TIME = 'Raise the car’s charge limit to reach the target next time.';

/**
 * The detail page's line for a task capped below its target by its car's limit:
 * while it charges toward the limit, and once the car has stopped there.
 */
export const formatSmartTaskCarLimitReason = (cap: SmartTaskCarChargeLimit): string => {
  const limit = formatCarLimitPercent(cap.limitValue);
  const target = formatCarLimitPercent(cap.targetValue);
  return cap.reached
    ? `Your car stopped at its own charge limit of ${limit}, below this smart task’s ${target} target. `
      + RECOURSE_RAISE_CAR_LIMIT
    : `Your car stops at its own charge limit of ${limit}, below this smart task’s ${target} target.`
      + ` PELS charges it to ${limit}.`;
};

/** The smart-task list card's one-line note, beside "Target 80%". */
export const formatSmartTaskCarLimitListLine = (cap: SmartTaskCarChargeLimit): string => (
  cap.reached
    ? `Car stopped at its limit of ${formatCarLimitPercent(cap.limitValue)}`
    : `Car stops at ${formatCarLimitPercent(cap.limitValue)}`
);

/**
 * The goal field's note while a battery-level goal sits above the limit the
 * car's own app reports: the task is planned to that limit and continues once
 * the limit is raised.
 * Null for any other goal, or when the car reports no limit.
 */
export const formatSmartTaskCarLimitGoalNote = (
  goal: { kind: DeferredObjectiveSettingsKind; carChargeLimitPercent?: number },
  value: number | null,
): string | null => {
  const limitValue = goal.carChargeLimitPercent;
  if (goal.kind !== 'ev_soc' || limitValue === undefined || value === null || value <= limitValue) return null;
  const limit = formatCarLimitPercent(limitValue);
  return `Your car is set to stop at ${limit}. PELS charges it to ${limit}. `
    + 'Raise the car’s charge limit to reach this target.';
};

/**
 * A live cause outside the plan that explains why a task is at risk or cannot
 * finish: a confirmed device-side stop, or the car stopping at a limit PELS
 * does not know. `why`
 * and `recourseHint` are the Smart tasks widget's short lines; `listLine` is
 * the Smart tasks list card's line beside the target; `reason` is the detail
 * hero's reason line. None of them comes with a
 * PELS settings button: the fix is on the device or in the car.
 */
export type SmartTaskLiveCause = {
  why: string;
  recourseHint: string | null;
  listLine: string;
  reason: string;
};

export const DEVICE_IDLE_LIST_LINE = 'Device stopped taking power';
export const DEVICE_IDLE_WIDGET_REASON = 'The device can draw again when power is available.';
export const DEVICE_IDLE_HISTORY_REASON = 'The device stopped taking power while PELS allowed it to run.';
export const DEVICE_IDLE_LIVE_REASON = DEVICE_IDLE_HISTORY_REASON + ' '
  + 'For example, a water heater stops heating when it reaches its set temperature. '
  + 'It can draw again when power is available.';

// Device-neutral: the 15-minute non-delivery confirmation covers any metered
// device (a water heater at its own thermostat, a relay cut-off, a car that
// stopped charging). Never says "charge": temperature devices read it too.
const LIVE_CAUSE_NOT_ACCEPTING: SmartTaskLiveCause = {
  why: 'Device stopped taking power.',
  recourseHint: null,
  listLine: DEVICE_IDLE_LIST_LINE,
  reason: 'The device stopped taking power while PELS allowed it to run. Check the device. '
    + 'For example, a water heater stops heating when it reaches its set temperature.',
};
// `objective_device_limit` and `objective_device_schedule` have one producer,
// the EV car link (`lib/device/evCarLinkSelfStop.ts`), which reads them from the
// car behind a charger whatever the task's kind. A new producer must revisit
// this wording.
const LIVE_CAUSE_CAR_LIMIT_UNKNOWN: SmartTaskLiveCause = {
  why: 'Your car stopped at its own charge limit.',
  recourseHint: RECOURSE_RAISE_CAR_LIMIT,
  listLine: 'Car stopped at its own limit',
  reason: `Your car stopped at its own charge limit, below this smart task’s target. ${RECOURSE_RAISE_CAR_LIMIT}`,
};
export const RECOURSE_CAR_SCHEDULE = 'Turn off the car’s own charging schedule or smart charging.';
const LIVE_CAUSE_CAR_SCHEDULE: SmartTaskLiveCause = {
  why: 'Your car is delaying charging on its own schedule.',
  recourseHint: RECOURSE_CAR_SCHEDULE,
  listLine: 'Car is delaying charging',
  reason: 'Your car is delaying charging, for example on its own charging schedule or smart charging. '
    + 'Turn that off in the car so PELS can charge it before the deadline.',
};

/**
 * The one resolver for a task's live cause, shared by the detail hero, the
 * Smart tasks list card and widget, so they can never explain the same task
 * differently. Its causes are exactly the confirmed device-side causes that
 * downgrade a healthy status in `resolveEffectivePlanStatus`, in precedence
 * order. A known car charge limit below the target is not one: the task plans
 * to that limit and states it in `formatSmartTaskCarLimitReason`.
 *
 * Null when no live cause applies; the caller then explains the committed
 * verdict (budget, time) itself.
 */
export const resolveSmartTaskLiveCause = (
  diagnosticReasonCode: DeferredObjectiveActivePlanDiagnosticReason | null | undefined,
): SmartTaskLiveCause | null => {
  if (diagnosticReasonCode === 'objective_device_limit') return LIVE_CAUSE_CAR_LIMIT_UNKNOWN;
  if (diagnosticReasonCode === 'objective_device_schedule') return LIVE_CAUSE_CAR_SCHEDULE;
  if (diagnosticReasonCode === 'objective_not_accepting_energy') return LIVE_CAUSE_NOT_ACCEPTING;
  return null;
};

const DEVICE_IDLE_CAUSE: SmartTaskLiveCause = {
  why: DEVICE_IDLE_WIDGET_REASON,
  recourseHint: null,
  listLine: DEVICE_IDLE_LIST_LINE,
  reason: DEVICE_IDLE_LIVE_REASON,
};

/**
 * What a Device idle task's surfaces say about the device's stop: the car at
 * the limit it reports, the car at a limit the car link saw it stop at, else
 * the device-neutral line for an energy task whose device stopped taking power.
 * The detail hero, the list card and the widget read it here, so they name the
 * same stop.
 */
export const resolveSmartTaskDeviceIdleCause = (
  carChargeLimit: SmartTaskCarChargeLimit | null | undefined,
  diagnosticReasonCode: DeferredObjectiveActivePlanDiagnosticReason | null | undefined,
): SmartTaskLiveCause => {
  if (carChargeLimit?.reached === true) {
    const listLine = formatSmartTaskCarLimitListLine(carChargeLimit);
    return {
      why: `${listLine}.`,
      recourseHint: RECOURSE_RAISE_CAR_LIMIT,
      listLine,
      reason: formatSmartTaskCarLimitReason(carChargeLimit),
    };
  }
  if (diagnosticReasonCode === 'objective_device_limit') return LIVE_CAUSE_CAR_LIMIT_UNKNOWN;
  return DEVICE_IDLE_CAUSE;
};

/**
 * How far the daily budget accounts for a task's shortfall, from the revision's
 * producer-resolved fields. The one rule the detail hero, the list card and
 * the widget share. `floorShortfallCause` decides, alone (per
 * `feedback_layering_resolution_in_producer`). Absence is NOT "unknown": the
 * recorder suppresses the `none` case for byte-stability, so an absent cause
 * means the floor was not short at all.
 */
export const resolveSmartTaskBudgetRole = (revision: {
  floorShortfallCause?: DeferredObjectiveActivePlanFloorShortfallCause;
  budgetContributedToShortfall?: true;
}): DeadlineBudgetRole => {
  if (revision.floorShortfallCause === 'budget') return 'sole';
  // Only a genuine miss. `estimate` (short only by the estimator's confidence
  // padding) and `step_power` (climbing fits) are at-risk shapes, and the
  // contributing sentence asserts the task cannot finish.
  if (revision.floorShortfallCause === 'time_capacity' && revision.budgetContributedToShortfall === true) {
    return 'contributing';
  }
  return 'none';
};

/**
 * The at-risk why-line for a task with no live cause, hedged because the task
 * can still land. Shared by the widget row, the detail hero's reason line and
 * the create preview so they say the same thing about the same task. The
 * budget role comes first; otherwise the producer's `floorShortfallCause` says
 * whether higher-priority load holds the task back, and only a task it does not
 * explain is told its time is short.
 */
export const resolveSmartTaskAtRiskWhy = (
  budgetRole: DeadlineBudgetRole,
  floorShortfallCause: DeferredObjectiveActivePlanFloorShortfallCause | undefined,
): string => {
  if (budgetRole === 'sole') return WHY_AT_RISK_BUDGET;
  if (budgetRole === 'contributing') return WHY_AT_RISK_BUDGET_PARTIAL;
  if (floorShortfallCause === 'higher_priority_load') return WHY_AT_RISK_HIGHER_PRIORITY_LOAD;
  return WHY_AT_RISK_TIME;
};

/**
 * How far the soft daily budget accounts for a cannot-finish shortfall, as the
 * surface reports it. Mirrors the producer's own three states so the copy and
 * the recourse cannot disagree: `sole` sends the owner to the Budget tab,
 * `contributing` names the budget without promising it is the fix, and `none`
 * says nothing about it at all.
 */
export type DeadlineBudgetRole = 'none' | 'contributing' | 'sole';

import { SmartTaskReadRetry } from './smartTaskReadRetry.ts';
import { isSmartTaskLiveCause } from '../../../shared-domain/src/smartTaskCopy/listStatus.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards';
import { readDeferredObjectiveLiveCompletion } from '../../../shared-domain/src/deferredObjectiveLiveCompletion';
import type {
  DeferredObjectiveActivePlanStatusV1,
  DeferredObjectiveLiveUpdate,
  ResolvedDeferredObjectiveActivePlansV2,
  ResolvedDeferredObjectiveActivePlanV1,
  OverviewDeferredObjectiveActivePlan,
  OverviewDeferredObjectiveActivePlans,
  SmartTaskPause,
} from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import {
  normalizeDeferredObjectiveActivePlansShape,
} from '../../../shared-domain/src/deferredObjectiveActivePlanShape.ts';
import { refreshPlanSurface } from './planSurfaceRefresh.ts';
import { state } from './state.ts';
import { readCompleteSmartTaskRoster } from './deferredObjectiveRoster.ts';
import { SETTINGS_UI_BOOTSTRAP_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import type { SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import { callApi } from './homey.ts';

// Narrow per-device predicate for the Overview view. The settings UI has no
// access to the runtime's deep `isActivePlan` validator (the `settings-ui ↛ lib`
// architecture boundary forbids importing it), so here a plan is "valid enough"
// when it is a non-null object with a finite `deadlineAtMs` (the smart-task
// row's ETA) whose `latest` is null (not yet planned) or a revision with a known
// `planStatus` (the smart-task row's verdict) and `hours` — what the Overview
// EV-state line and the first-start time walk — as an array of hours with a
// finite start and a finite `plannedKWh` (a booking may promise 0 kWh). Optional
// chaining does not guard a non-array `hours`, so the shape is checked here, at
// the persisted boundary, rather than by the resolver. This drops a non-object
// entry (e.g. a tampered `plansByDeviceId['ev-1'] = 7`) and a plan with a
// malformed deadline, a missing `latest`, a revision with no known verdict, or
// malformed hours.
const isOverviewHour = (hour: unknown): boolean => (
  isUnknownRecord(hour)
  && isFiniteNumber(hour.startsAtMs)
  && isFiniteNumber(hour.endsAtMs)
  && hour.endsAtMs > hour.startsAtMs
  && isFiniteNumber(hour.plannedKWh) && hour.plannedKWh >= 0
);

const PLAN_STATUSES: Record<DeferredObjectiveActivePlanStatusV1, true> = {
  at_risk: true,
  cannot_meet: true,
  invalid: true,
  on_track: true,
  satisfied: true,
};

const isPlanStatus = (value: unknown): boolean => (
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(PLAN_STATUSES, value)
);

const isOverviewLatest = (latest: unknown): boolean => {
  if (latest === null) return true;
  if (!isUnknownRecord(latest)) return false;
  const { hours, partialPriceSchedule, planStatus } = latest;
  const validFallback = partialPriceSchedule === undefined || (isUnknownRecord(partialPriceSchedule)
    && Array.isArray(partialPriceSchedule.fallbackWindows)
    && partialPriceSchedule.fallbackWindows.every(isOverviewHour)
    && (partialPriceSchedule.fallbackStartsAtMs === undefined
      || isFiniteNumber(partialPriceSchedule.fallbackStartsAtMs)));
  return isPlanStatus(planStatus) && Array.isArray(hours) && hours.every(isOverviewHour) && validFallback;
};

const PAUSES: Record<SmartTaskPause, true> = {
  awaiting_horizon_plan: true, device_data_missing: true, device_in_sub_home: true, device_unmanaged: true,
  invalid_session: true, missing_capacity: true, not_yet_planned: true, price_feature_disabled: true,
  temperature_hold: true, waiting_for_car: true,
};

const isAssessment = (value: unknown): boolean => {
  if (!isUnknownRecord(value) || typeof value.simulation !== 'boolean') return false;
  const { status, pause, cause, carChargeLimit } = value;
  return (status === null ? pause !== null : status === 'device_idle' || isPlanStatus(status))
    && (pause === null || (typeof pause === 'string' && Object.prototype.hasOwnProperty.call(PAUSES, pause)))
    && (cause === null || isSmartTaskLiveCause(cause))
    && (carChargeLimit === null || (isUnknownRecord(carChargeLimit) && isFiniteNumber(carChargeLimit.limitValue)
      && isFiniteNumber(carChargeLimit.targetValue) && typeof carChargeLimit.reached === 'boolean'));
};

const isOverviewPlanShaped = (plan: unknown): plan is OverviewDeferredObjectiveActivePlan => (
  isUnknownRecord(plan)
  && isAssessment(plan.report)
  && Number.isFinite(plan.deadlineAtMs)
  && isOverviewLatest(plan.latest)
);

// Browser-safe coercion of the active-plans view the bootstrap and the
// `deferred_objective_active_plans_updated` realtime push carry.
// The authoritative deep normaliser lives in `lib/objectives/**` (runtime
// backend) and the settings UI must not import across that architecture
// boundary, so it delegates the shared top-level shape/version guard
// (`normalizeDeferredObjectiveActivePlansShape` in shared-domain) and supplies
// the narrow Overview per-device predicate above. The shared guard enforces the
// version check and per-device filtering the UI previously skipped, and the
// Overview consumers (the `PlanDeviceCards` EV-state line and the smart-task row's
// `resolveSmartTaskListStatus`) read only the fields of the narrow
// `OverviewDeferredObjectiveActivePlans` view — value columns are deliberately
// unreachable here. Anything that is not a `{ version, plansByDeviceId: object }`
// blob (absent, malformed, version-mismatched, or a transient empty SDK read)
// coerces to `null` (the UI's empty fallback). The runtime recorder rejects the
// same shapes via the shared guard but degrades to an empty envelope rather than
// `null` — both refuse the blob; only the per-surface empty value differs.
export const coerceDeferredObjectiveActivePlans = (
  raw: unknown,
): OverviewDeferredObjectiveActivePlans | null => {
  const normalized = normalizeDeferredObjectiveActivePlansShape(raw, {
    isValidPlan: isOverviewPlanShaped,
    empty: () => null,
  });
  if (normalized === null) return null;
  return { ...normalized, plansByDeviceId: Object.fromEntries(
    Object.entries(normalized.plansByDeviceId).map(([deviceId, plan]) => [deviceId, {
      ...plan, liveCompletion: readDeferredObjectiveLiveCompletion(plan.liveCompletion),
    }]),
  ) };
};

export const SMART_TASK_RUN_ENDED = 'smart-task-run-ended';
export const SMART_TASK_LIVE_REPORT_UPDATED = 'smart-task-live-report-updated';

type OrderedSmartTaskPlans = ResolvedDeferredObjectiveActivePlansV2 & { liveUpdate: DeferredObjectiveLiveUpdate };

let accepted: OrderedSmartTaskPlans | undefined;
let unconfirmed: OrderedSmartTaskPlans | undefined;
let sessionGeneration = 0;
let resync: Promise<unknown> | undefined;
let reconfirm = false;
const confirmationRetry = new SmartTaskReadRetry();

export const captureSmartTaskSession = (): number => sessionGeneration;
export const hasOrderedSmartTaskReport = (): boolean => accepted !== undefined;

function parseLiveUpdate(raw: unknown): DeferredObjectiveLiveUpdate | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const { sessionId, sequence, roster } = raw;
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return undefined;
  if (roster === null) return { sessionId, sequence, roster };
  const normalized = readCompleteSmartTaskRoster(roster);
  return normalized ? { sessionId, sequence, roster: normalized } : undefined;
}

function confirmPushedSession(): void {
  if (resync || confirmationRetry.pending || !unconfirmed) return;
  const requested = unconfirmed;
  resync = fetchSmartTaskBootstrap().then(() => {
    confirmationRetry.reset();
    if (!reconfirm && unconfirmed === requested) unconfirmed = undefined;
  }, () => {
    if (unconfirmed) confirmationRetry.afterFailure(confirmPushedSession);
  }).finally(() => {
    resync = undefined;
    reconfirm = false;
    confirmPushedSession();
  });
}

function acceptOrderedReport(next: OrderedSmartTaskPlans, requestSession?: number): boolean {
  const update = next.liveUpdate;
  const current = accepted?.liveUpdate;
  if (current?.sessionId === update.sessionId) {
    if (update.sequence <= current.sequence) return false;
  } else {
    if (requestSession === undefined) {
      // The socket may deliver events left over from an earlier runtime.
      // Only a new request can establish which session is serving now.
      if (unconfirmed?.liveUpdate.sessionId !== update.sessionId
        || unconfirmed.liveUpdate.sequence < update.sequence) unconfirmed = next;
      confirmPushedSession();
      return false;
    }
    if (requestSession !== sessionGeneration) {
      // Concurrent reads crossed a restart. Confirm again after the winning
      // request, even if the losing read was itself a confirmation.
      unconfirmed ??= next;
      reconfirm = resync !== undefined;
      confirmPushedSession();
      return false;
    }
    sessionGeneration += 1;
  }
  let latest = next;
  if (unconfirmed?.liveUpdate.sessionId === update.sessionId) {
    if (unconfirmed.liveUpdate.sequence > update.sequence) latest = unconfirmed;
    unconfirmed = undefined;
    confirmationRetry.reset();
  }
  accepted = latest;
  displayOrderedReport(latest);
  return true;
}

function displayOrderedReport(latest: OrderedSmartTaskPlans): void {
  const { roster } = latest.liveUpdate;
  const readState = roster ? 'ready' : 'unavailable';
  const changed = state.deferredObjectiveSettingsReadState !== readState
    || (roster && JSON.stringify(roster) !== JSON.stringify(state.deferredObjectiveSettings));
  if (roster) state.deferredObjectiveSettings = roster;
  state.deferredObjectiveSettingsReadState = readState;
  displayPlans(latest);
  if (changed) document.dispatchEvent(new CustomEvent('deferred-objectives-updated'));
  document.dispatchEvent(new Event(SMART_TASK_LIVE_REPORT_UPDATED));
}

function isProgressSeries(samples: unknown): boolean {
  return samples === undefined || (Array.isArray(samples) && samples.every((sample: unknown) => (
    isUnknownRecord(sample) && isFiniteNumber(sample.atMs) && (sample.value === null || isFiniteNumber(sample.value))
  )));
}

function isPublishedReading(plan: Record<string, unknown>): boolean {
  if (plan.objectiveKind === 'energy') return isFiniteNumber(plan.deliveredKWh);
  return (plan.objectiveKind === 'temperature' || plan.objectiveKind === 'ev_soc')
    && (plan.observedValue === null || isFiniteNumber(plan.observedValue));
}

function isPublishedPlan(value: unknown): value is ResolvedDeferredObjectiveActivePlanV1 {
  if (!isUnknownRecord(value)) return false;
  const direction = value.progressDirection;
  return isPublishedReading(value) && typeof value.deviceName === 'string' && typeof value.deviceId === 'string'
    && isFiniteNumber(value.startedAtMs) && isFiniteNumber(value.targetValue)
    && (direction === 'increasing' || direction === 'decreasing' || direction === 'unknown')
    && typeof value.pending === 'boolean' && isOverviewLatest(value.original)
    && isProgressSeries(value.progressSamples) && isOverviewPlanShaped(value);
}

export function hasFinishedSmartTask(
  previous: OverviewDeferredObjectiveActivePlans | null, next: OverviewDeferredObjectiveActivePlans | null,
): boolean {
  if (!previous) return false;
  if (!next) return true;
  return Object.entries(previous.plansByDeviceId).some(
    ([id, plan]) => !next.plansByDeviceId[id] || next.plansByDeviceId[id]?.startedAtMs !== plan.startedAtMs,
  );
}

function displayPlans(next: OverviewDeferredObjectiveActivePlans | null): void {
  const previous = state.deferredObjectiveActivePlans;
  state.deferredObjectiveActivePlans = next;
  if (hasFinishedSmartTask(previous, next)) document.dispatchEvent(new Event(SMART_TASK_RUN_ENDED));
  refreshPlanSurface();
}

function applyLiveReport(raw: unknown, requestSession?: number): boolean {
  if (!isUnknownRecord(raw) || !Object.prototype.hasOwnProperty.call(raw, 'liveUpdate')) {
    if (accepted) return false;
    displayPlans(coerceDeferredObjectiveActivePlans(raw));
    return true;
  }
  const update = parseLiveUpdate(raw.liveUpdate);
  if (!update) return false;
  if (raw.version !== 2 || !isUnknownRecord(raw.plansByDeviceId)) return false;
  const plansByDeviceId: ResolvedDeferredObjectiveActivePlansV2['plansByDeviceId'] = {};
  for (const [id, plan] of Object.entries(raw.plansByDeviceId)) {
    if (!isPublishedPlan(plan) || plan.deviceId !== id) return false;
    plansByDeviceId[id] = { ...plan, liveCompletion: readDeferredObjectiveLiveCompletion(plan.liveCompletion) };
  }
  return acceptOrderedReport({ version: 2, plansByDeviceId, liveUpdate: update }, requestSession);
}

export const applyDeferredObjectiveActivePlansPush = (payload: unknown): boolean => applyLiveReport(payload);

export const applySmartTaskBootstrap = (payload: unknown, requestSession: number): void => {
  applyLiveReport(payload, requestSession);
};

export function withLatestSmartTaskReport(bootstrap: SettingsUiBootstrap): SettingsUiBootstrap {
  if (!accepted) return bootstrap;
  return {
    ...bootstrap,
    deferredObjectiveActivePlans: accepted,
    deferredObjectives: accepted.liveUpdate.roster,
  };
}

export async function fetchSmartTaskBootstrap(acceptLegacy = false): Promise<SettingsUiBootstrap> {
  const session = captureSmartTaskSession();
  const bootstrap = await callApi<SettingsUiBootstrap>('GET', SETTINGS_UI_BOOTSTRAP_PATH);
  if (isUnknownRecord(bootstrap)) {
    const plans = bootstrap.deferredObjectiveActivePlans;
    if (acceptLegacy || (isUnknownRecord(plans) && Object.prototype.hasOwnProperty.call(plans, 'liveUpdate'))) {
      applySmartTaskBootstrap(plans, session);
    }
  }
  return bootstrap;
}

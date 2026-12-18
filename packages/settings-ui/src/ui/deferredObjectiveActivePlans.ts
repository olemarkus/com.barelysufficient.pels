import { SmartTaskReadRetry } from './smartTaskReadRetry.ts';
import { isSmartTaskLiveCause } from '../../../shared-domain/src/smartTaskCopy/listStatus.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards';
import { readDeferredObjectiveLiveCompletion } from '../../../shared-domain/src/deferredObjectiveLiveCompletion';
import type {
  DeferredObjectiveActivePlanStatusV1,
  DeferredObjectiveLiveUpdate,
  ResolvedDeferredObjectiveActivePlanV1,
  SmartTaskPause,
} from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { refreshPlanSurface } from './planSurfaceRefresh.ts';
import { state, type SmartTaskReport } from './state.ts';
import { readCompleteSmartTaskRoster } from './deferredObjectiveRoster.ts';
import { SETTINGS_UI_BOOTSTRAP_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import type { SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import { callApi } from './homey.ts';

const isPlanHour = (hour: unknown): boolean => (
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

const isPlanRevision = (latest: unknown): boolean => {
  if (latest === null) return true;
  if (!isUnknownRecord(latest)) return false;
  const { hours, partialPriceSchedule, planStatus } = latest;
  const validFallback = partialPriceSchedule === undefined || (isUnknownRecord(partialPriceSchedule)
    && Array.isArray(partialPriceSchedule.fallbackWindows)
    && partialPriceSchedule.fallbackWindows.every(isPlanHour)
    && (partialPriceSchedule.fallbackStartsAtMs === undefined
      || isFiniteNumber(partialPriceSchedule.fallbackStartsAtMs)));
  return isPlanStatus(planStatus) && Array.isArray(hours) && hours.every(isPlanHour) && validFallback;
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

export const SMART_TASK_RUN_ENDED = 'smart-task-run-ended';
export const SMART_TASK_LIVE_REPORT_UPDATED = 'smart-task-live-report-updated';

let pending: SmartTaskReport | undefined;
let confirming = false;
const confirmationRetry = new SmartTaskReadRetry();

export const captureSmartTaskSession = (): string | undefined => state.smartTaskReport?.liveUpdate.sessionId;

function parseLiveUpdate(raw: unknown): DeferredObjectiveLiveUpdate | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const { sessionId, sequence, roster } = raw;
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return undefined;
  if (roster === null) return { sessionId, sequence, roster };
  const normalized = readCompleteSmartTaskRoster(roster);
  return normalized ? { sessionId, sequence, roster: normalized } : undefined;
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
    && typeof value.pending === 'boolean' && isPlanRevision(value.original)
    && isProgressSeries(value.progressSamples) && isAssessment(value.report)
    && isFiniteNumber(value.deadlineAtMs) && isPlanRevision(value.latest);
}

function readLiveReport(raw: unknown): SmartTaskReport | undefined {
  if (!isUnknownRecord(raw) || raw.version !== 2 || !isUnknownRecord(raw.plansByDeviceId)) return undefined;
  const liveUpdate = parseLiveUpdate(raw.liveUpdate);
  if (!liveUpdate) return undefined;
  const entries: [string, ResolvedDeferredObjectiveActivePlanV1][] = [];
  for (const [id, plan] of Object.entries(raw.plansByDeviceId)) {
    if (!isPublishedPlan(plan) || plan.deviceId !== id) return undefined;
    entries.push([id, { ...plan, liveCompletion: readDeferredObjectiveLiveCompletion(plan.liveCompletion) }]);
  }
  return { version: 2, plansByDeviceId: Object.fromEntries(entries), liveUpdate };
}

function commitReport(next: SmartTaskReport): boolean {
  const previous = state.smartTaskReport;
  if (previous?.liveUpdate.sessionId === next.liveUpdate.sessionId
    && previous.liveUpdate.sequence >= next.liveUpdate.sequence) return false;

  const roster = next.liveUpdate.roster;
  const previousRoster = previous?.liveUpdate.roster;
  state.smartTaskRosterFallback = roster ? null : previousRoster ?? state.smartTaskRosterFallback;
  state.smartTaskReport = next;
  if (previous && Object.entries(previous.plansByDeviceId).some(
    ([id, plan]) => next.plansByDeviceId[id]?.startedAtMs !== plan.startedAtMs,
  )) document.dispatchEvent(new Event(SMART_TASK_RUN_ENDED));
  refreshPlanSurface();
  if (JSON.stringify(previousRoster) !== JSON.stringify(roster)) {
    document.dispatchEvent(new Event('deferred-objectives-updated'));
  }
  document.dispatchEvent(new Event(SMART_TASK_LIVE_REPORT_UPDATED));
  return true;
}

function requestConfirmation(next: SmartTaskReport): void {
  if (pending?.liveUpdate.sessionId !== next.liveUpdate.sessionId
    || pending.liveUpdate.sequence < next.liveUpdate.sequence) pending = next;
  if (confirming || confirmationRetry.pending) return;

  // A socket event may have been queued by an earlier runtime. Use a fresh
  // bootstrap read to establish which session is currently serving.
  const requested = pending;
  const session = captureSmartTaskSession();
  confirming = true;
  void callApi<unknown>('GET', SETTINGS_UI_BOOTSTRAP_PATH).then((bootstrap) => {
    const result = applySmartTaskBootstrap(bootstrap, session);
    if (result === 'invalid') throw new TypeError('Invalid Smart Task report.');
    if (result === 'current' && pending === requested) pending = undefined;
    confirmationRetry.reset();
  }).catch(() => {
    confirmationRetry.afterFailure(() => {
      if (pending) requestConfirmation(pending);
    });
  }).finally(() => {
    confirming = false;
    if (pending) requestConfirmation(pending);
  });
}

export function applyDeferredObjectiveActivePlansPush(payload: unknown): boolean {
  const next = readLiveReport(payload);
  if (!next) return false;
  if (next.liveUpdate.sessionId !== captureSmartTaskSession()) {
    requestConfirmation(next);
    return false;
  }
  return commitReport(next);
}

export function applySmartTaskBootstrap(bootstrap: unknown, requestSession: string | undefined) {
  const next = isUnknownRecord(bootstrap) && readLiveReport(bootstrap.deferredObjectiveActivePlans);
  if (!next) return 'invalid';
  const session = captureSmartTaskSession();
  if (next.liveUpdate.sessionId !== session && requestSession !== session) {
    requestConfirmation(pending ?? next);
    return 'crossed';
  }
  if (pending?.liveUpdate.sessionId === next.liveUpdate.sessionId) {
    const latest = pending.liveUpdate.sequence > next.liveUpdate.sequence ? pending : next;
    pending = undefined;
    confirmationRetry.reset();
    commitReport(latest);
  } else {
    commitReport(next);
  }
  return 'current';
}

export async function fetchSmartTaskBootstrap(): Promise<SettingsUiBootstrap> {
  const session = captureSmartTaskSession();
  try {
    const bootstrap = await callApi<SettingsUiBootstrap>('GET', SETTINGS_UI_BOOTSTRAP_PATH);
    applySmartTaskBootstrap(bootstrap, session);
    return bootstrap;
  } finally {
    if (state.smartTaskReport === undefined) {
      state.smartTaskReport = null;
      document.dispatchEvent(new Event('deferred-objectives-updated'));
    }
  }
}

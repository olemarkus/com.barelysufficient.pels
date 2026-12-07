import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import { buildUnallocatedTaskEvaluation, taskPermissionsForObjective } from './taskEvaluationProducer';
import { inactiveTaskEvaluation, NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import type { PowerTrackerState } from '../../power/tracker';
import {
  resolveProfileEnergy,
  selectLearnedRate,
  type DeferredObjectiveEnergyResolution,
} from './profileEnergyResolution';
import {
  resolveObjectiveProgressDirectionRead,
  type ObjectiveDeviceInput,
  type ObjectiveProgressDirectionRead,
} from '../../objectives/types';
import { resolveObjectiveProfileSubject, type ObjectiveProfileSubject } from '../profileLadder';
import { formatDeadlineLocalTime, isInDeadlineReserve } from './deadline';
import { resolvePlanningSpeedKw } from './planningSpeed';
import { resolveReachableTargetValue, type DeferredObjectiveProgressResolution } from './diagnosticProgress';
import type { DeferredObjectiveKind } from './types';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type {
  BaseDeferredObjectiveDiagnostic,
  DeferredObjectiveDiagnostic,
  DeferredObjectiveDiagnosticReasonCode,
} from './diagnosticTypes';

// Energy resolution for an already-satisfied objective (`remainingUnits <= 0`):
// no energy needed, no rate consulted.
export const ZERO_ENERGY_RESOLUTION: DeferredObjectiveEnergyResolution = {
  energyNeededKWh: 0,
  energyExpectedKWh: 0,
  kWhPerUnit: null,
  kWhPerUnitBuffered: null,
  kWhPerUnitMean: null,
  rateConfidence: null,
  displayConfidence: null,
  kwhPerUnitSource: null,
  evRateRung: null,
  reasonCode: null,
};

type ResolvedProgress = Extract<DeferredObjectiveProgressResolution, { reasonCode: null }>;
export type ObjectiveProfileProgress =
  | { kind: 'level'; value: number }
  | { kind: 'exact_energy'; value: number }
  | { kind: 'unavailable'; reasonCode: Exclude<DeferredObjectiveProgressResolution['reasonCode'], null> };

type ProgressCurrentValueParams = {
  progress: DeferredObjectiveProgressResolution;
  objectiveKind: DeferredObjectiveKind;
};

// An energy task has exact metered progress, not a missing level. Unavailable
// observations carry their owner's reason instead of falling into a rate fallback.
export function progressCurrentValue(
  params: ProgressCurrentValueParams & { progress: ResolvedProgress },
): Exclude<ObjectiveProfileProgress, { kind: 'unavailable' }>;
export function progressCurrentValue(params: ProgressCurrentValueParams): ObjectiveProfileProgress;
export function progressCurrentValue(params: ProgressCurrentValueParams): ObjectiveProfileProgress {
  const { progress, objectiveKind } = params;
  if (progress.reasonCode !== null) return { kind: 'unavailable', reasonCode: progress.reasonCode };
  return { kind: objectiveKind === 'energy' ? 'exact_energy' : 'level', value: progress.currentValue };
}

export const canReportFreshProgressWhileUnknown = (
  reasonCode: DeferredObjectiveDiagnosticReasonCode,
): boolean => (
  reasonCode === 'objective_missing_price_horizon'
    || reasonCode === 'objective_price_feature_disabled'
);

// Single entry point for resolving learned/buffered energy from progress, so
// both diagnostic paths pass the objective's enforcement (which sets the
// variance buffer `k`) and current value identically.
export const resolveProgressEnergy = (
  powerTracker: PowerTrackerState,
  device: ObjectiveDeviceInput,
  objective: DeferredObjectiveSettingsEntry,
  remainingUnits: number,
  progress: ResolvedProgress,
): DeferredObjectiveEnergyResolution => {
  const input = progressCurrentValue({ progress, objectiveKind: objective.kind });
  return resolveProfileEnergy(
    powerTracker,
    resolveObjectiveProfileSubject(device),
    objective.kind,
    objective.enforcement,
    remainingUnits,
    progress.progressDirection,
    input.kind === 'level' ? input.value : undefined,
  );
};

// Variant-preserving merge of the progress reading onto an existing diagnostic.
// The reading is in the task's own unit; the diagnostic's own `objectiveKind`
// says which column holds it besides the unit-agnostic `currentValue`. The
// discriminated union forbids `currentTemperatureC` on the other variants.
export const mergeProgressFields = (
  base: DeferredObjectiveDiagnostic,
  currentValue: number | null,
): DeferredObjectiveDiagnostic => {
  if (base.objectiveKind === 'temperature') {
    return { ...base, currentPercent: null, currentTemperatureC: currentValue, currentValue };
  }
  if (base.objectiveKind === 'energy') return { ...base, currentPercent: null, currentValue };
  return { ...base, currentPercent: currentValue, currentValue };
};

// The diagnostic of a task whose progress is not resolved (yet): its progress
// fields are empty, and the trajectory builders fill them in once it is.
export const buildDiagnosticBase = (
  deviceId: string,
  // `undefined` when the device is missing from this tick's roster.
  device: ObjectiveDeviceInput | undefined,
  objective: DeferredObjectiveSettingsEntry,
  timeZone: string,
  powerTracker: PowerTrackerState,
): DeferredObjectiveDiagnostic => {
  const deadlineAtMs = Number.isFinite(objective.deadlineAtMs) && objective.deadlineAtMs > 0
    ? objective.deadlineAtMs
    : null;
  const progressDirection = resolveObjectiveProgressDirectionRead({
    objectiveKind: objective.kind,
    thermalDirection: device?.thermalDirection ?? 'unknown',
  });
  const profileSnapshot = resolveProfileSnapshot(
    powerTracker,
    device === undefined ? { deviceId, carId: null } : resolveObjectiveProfileSubject(device),
    progressDirection,
  );
  const common: BaseDeferredObjectiveDiagnostic = {
    deviceId: deviceId,
    evaluation: { ...inactiveTaskEvaluation(deviceId, objective.deadlineAtMs,
      resolveObjectiveTargetValue(objective)),
      permissions: taskPermissionsForObjective(objective) },
    progressDirection,
    deviceName: device?.name,
    objectiveId: `${deviceId}:${objective.kind}`,
    enforcement: objective.enforcement,
    ...(objective.rescue ? { rescue: objective.rescue } : {}),
    trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
    reasonCode: 'objective_progress_stale',
    completion: { kind: 'inactive' },
    targetPercent: objective.kind === 'ev_soc' ? objective.targetPercent : null,
    currentPercent: null,
    // Unit-agnostic pair, in the task's own unit for every kind.
    currentValue: null,
    targetValue: resolveObjectiveTargetValue(objective),
    reachableTargetValue: resolveReachableTargetValue(objective, device),
    deadlineAtMs,
    deadlineLocalTime: deadlineAtMs !== null ? formatDeadlineLocalTime(deadlineAtMs, timeZone) : '',
    energyNeededKWh: null,
    kWhPerUnitBanded: null,
    // Base default; resolved diagnostics override via `buildKnownEnergyFields`.
    kwhPerUnitLearnedMean: null,
    rateConfidence: null,
    displayConfidence: null,
    kwhPerUnitSource: null,
    evRateRung: null,
    kwhPerUnitAcceptedSamples: profileSnapshot.acceptedSamples,
    kwhPerUnitLastAcceptedAtMs: profileSnapshot.lastAcceptedAtMs,
    planningSpeedKw: resolvePlanningSpeedKw(device),
    currentDrawKw: device === undefined ? null : device.currentDrawKw,
    horizonBucketCount: 0,
    expectedStepId: null,
  };
  if (objective.kind === 'temperature') {
    return {
      ...common,
      objectiveKind: 'temperature',
      targetTemperatureC: objective.targetTemperatureC,
      currentTemperatureC: null,
    };
  }
  if (objective.kind === 'energy') {
    return {
      ...common,
      objectiveKind: 'energy',
      targetEnergyKWh: objective.targetEnergyKWh,
    };
  }
  return {
    ...common,
    objectiveKind: 'ev_soc',
  };
};

// Pulls accepted-sample provenance from the profile that sizes the task: the
// rung `selectLearnedRate` picks, or the device's own profile while no rung has a
// rate (it is still learning). Returns zeros / nulls when there is none.
const resolveProfileSnapshot = (
  powerTracker: PowerTrackerState,
  subject: ObjectiveProfileSubject,
  progressDirection: ObjectiveProgressDirectionRead,
): { acceptedSamples: number; lastAcceptedAtMs: number | null } => {
  const profile = (
    progressDirection === 'unknown' ? undefined : selectLearnedRate(powerTracker, subject, progressDirection)
  )?.candidate.profile ?? powerTracker.objectiveProfiles?.[subject.deviceId];
  if (!profile) {
    return { acceptedSamples: 0, lastAcceptedAtMs: null };
  }
  const lastAcceptedAtMs = profile.kwhPerUnit?.lastUpdatedMs ?? null;
  return {
    acceptedSamples: profile.acceptedSamples,
    lastAcceptedAtMs: Number.isFinite(lastAcceptedAtMs) ? lastAcceptedAtMs : null,
  };
};

/**
 * "No trajectory could be computed, and here is why."
 *
 * Named for what it produces rather than for the sentinel it used to stamp: the
 * result carries no verdict at all, so a consumer cannot read a data problem as
 * `on_track`.
 */
export const withUnavailableTrajectory = (
  diagnostic: DeferredObjectiveDiagnostic,
  reasonCode: DeferredObjectiveDiagnosticReasonCode,
): DeferredObjectiveDiagnostic => ({
  ...diagnostic,
  trajectory: { kind: 'unavailable', reasonCode },
  reasonCode,
  expectedStepId: null,
});

export const resolveBatteryLevelWaitReason = (
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
  priceOptimizationEnabled: boolean,
  nowMs: number,
): 'objective_waiting_for_car' | 'objective_progress_stale' | null => {
  if (!priceOptimizationEnabled || objective.kind !== 'ev_soc' || objective.deadlineAtMs <= nowMs) return null;
  // The progress producer handles unplugged and non-creditable sessions as
  // objective_invalid_session before it looks up a battery level.
  const { reasonCode } = progress;
  return reasonCode === 'objective_waiting_for_car' || reasonCode === 'objective_progress_stale'
    ? reasonCode : null;
};

export const buildBatteryLevelWaitDiagnostic = (
  base: DeferredObjectiveDiagnostic,
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
  reasonCode: 'objective_waiting_for_car' | 'objective_progress_stale',
): DeferredObjectiveDiagnostic => {
  const evaluation: TaskEvaluation = {
    ...buildUnallocatedTaskEvaluation(base.deviceId, objective, progress),
    permissions: NO_TASK_PERMISSIONS,
    targetControl: { kind: 'battery_hold', hold: { kind: 'awaiting_level' } },
  };
  return withUnavailableTrajectory({ ...base, evaluation, completion: evaluation.completion }, reasonCode);
};

export const allowsDeparturePower = (
  device: ObjectiveDeviceInput,
  settings: EvSmartTaskSettings | undefined,
): boolean => {
  const level = device.stateOfCharge?.level;
  return settings?.departurePower === true && isEvDevice(device) && level?.kind === 'known'
    && (level.carChargeLimitPercent === undefined || level.carChargeLimitPercent <= level.percent);
};

export const applySatisfiedTaskControl = (
  diagnostic: DeferredObjectiveDiagnostic,
  objective: DeferredObjectiveSettingsEntry,
  priceOptimizationEnabled: boolean,
  nowMs: number,
  departurePower = false,
): DeferredObjectiveDiagnostic => {
  if (!priceOptimizationEnabled) {
    return { ...diagnostic, evaluation: { ...diagnostic.evaluation, planning: { kind: 'inactive' } } };
  }
  if (objective.kind !== 'ev_soc' || objective.deadlineAtMs <= nowMs) return diagnostic;
  if (departurePower && isInDeadlineReserve(nowMs, objective.deadlineAtMs)) {
    return {
      ...diagnostic,
      evaluation: { ...diagnostic.evaluation, targetControl: { kind: 'departure_power' } },
    };
  }
  return {
    ...diagnostic,
    evaluation: {
      ...diagnostic.evaluation,
      // The level the task was met at: the car's lower charge limit when it capped the task.
      targetControl: {
        kind: 'battery_hold', hold: { kind: 'target_reached', targetPercent: diagnostic.reachableTargetValue },
      },
    },
  };
};

export const buildKnownEnergyFields = (params: {
  objective: DeferredObjectiveSettingsEntry;
  profileEnergy: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>;
}): Pick<
  DeferredObjectiveDiagnostic,
  'energyNeededKWh' | 'energyExpectedKWh' | 'kWhPerUnitBanded'
  | 'kWhPerUnitBuffered' | 'kwhPerUnitLearnedMean' | 'rateConfidence' | 'displayConfidence' | 'kwhPerUnitSource'
  | 'evRateRung'
> => ({
  energyNeededKWh: params.profileEnergy.energyNeededKWh,
  energyExpectedKWh: params.profileEnergy.energyExpectedKWh,
  kWhPerUnitBanded: params.profileEnergy.kWhPerUnit,
  kWhPerUnitBuffered: params.profileEnergy.kWhPerUnitBuffered,
  kwhPerUnitLearnedMean: params.profileEnergy.kWhPerUnitMean,
  rateConfidence: params.profileEnergy.rateConfidence,
  displayConfidence: params.profileEnergy.displayConfidence,
  kwhPerUnitSource: params.profileEnergy.kwhPerUnitSource,
  evRateRung: params.profileEnergy.evRateRung,
});

/** Waiting grants no rescue; an invalidated commitment holds while a new task leaves normal control intact. */
export const buildWaitingForPlanDiagnostic = (
  base: DeferredObjectiveDiagnostic,
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
  device: Extract<TaskEvaluation['planning'], { kind: 'awaiting_plan' }>['device'],
): DeferredObjectiveDiagnostic => {
  const evaluation = buildUnallocatedTaskEvaluation(base.deviceId, objective, progress);
  return withUnavailableTrajectory({
    ...mergeProgressFields(base, progress.currentValue),
    evaluation: progress.reasonCode ? evaluation : {
      ...evaluation, permissions: NO_TASK_PERMISSIONS, planning: { kind: 'awaiting_plan', device },
    },
    completion: evaluation.completion,
  }, progress.reasonCode ?? 'objective_waiting_for_plan');
};

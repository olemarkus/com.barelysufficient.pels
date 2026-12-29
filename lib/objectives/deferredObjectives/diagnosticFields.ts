import type { AssessedTaskProgress } from './taskCompletion';
import { buildUnallocatedTaskEvaluation, taskPermissionsForObjective } from './taskEvaluationProducer';
import { inactiveTaskEvaluation, NO_TASK_PERMISSIONS, plannedTaskPlan, type TaskEvaluation } from './taskEvaluation';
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
import { resolveObjectiveProfileSubject, type ObjectiveProfileSubject, type ObjectiveProfiles } from '../profileLadder';
import { formatDeadlineLocalTime } from './deadline';
import { resolvePlanningSpeedKw } from './planningSpeed';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import type { TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { resolveReachableTargetValue } from './diagnosticProgress';
import { resolveEvChargeEnergy } from './evChargeTowardTarget';
import { resolveGoalDepartureMode } from './goalDepartureMode';
import type { DeferredObjectiveKind, DeferredObjectiveProgressResolution } from './types';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { planningGoalKey } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import type {
  DeferredObjectiveDiagnostic,
  DeferredObjectiveDiagnosticReasonCode,
} from './diagnosticTypes';

// Energy resolution for an already-satisfied objective (`remainingUnits <= 0`):
// no energy needed, no rate consulted.
export const ZERO_ENERGY_RESOLUTION: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }> = {
  energyNeededKWh: 0,
  energyExpectedKWh: 0,
  kWhPerUnit: null,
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

// Single entry point for resolving learned/buffered energy from progress, so
// both diagnostic paths pass the objective's enforcement (which sets the
// variance buffer `k`) and current value identically.
export const resolveProgressEnergy = (
  profiles: ObjectiveProfiles,
  device: ObjectiveDeviceInput,
  objective: DeferredObjectiveSettingsEntry,
  remainingUnits: number,
  progress: ResolvedProgress,
): DeferredObjectiveEnergyResolution => {
  const input = progressCurrentValue({ progress, objectiveKind: objective.kind });
  const fromValue = input.kind === 'level' ? input.value : undefined;
  if (objective.kind === 'ev_soc') {
    return resolveEvChargeEnergy(profiles, device, objective.enforcement, remainingUnits, fromValue);
  }
  return resolveProfileEnergy(
    profiles,
    resolveObjectiveProfileSubject(device),
    objective.kind,
    objective.enforcement,
    remainingUnits,
    progress.progressDirection,
    fromValue,
  );
};

// The diagnostic of a task whose progress is not resolved (yet): its progress
// fields are empty, and the trajectory builders fill them in once it is.
function departureModeField(
  objective: DeferredObjectiveSettingsEntry,
): Pick<DeferredObjectiveDiagnostic, 'departureMode'> {
  const departureMode = resolveGoalDepartureMode(objective);
  return departureMode ? { departureMode } : {};
}

export const buildDiagnosticBase = (
  deviceId: string,
  // `undefined` when the device is missing from this tick's roster.
  device: ObjectiveDeviceInput | undefined,
  objective: StoredObjectiveEntry,
  { timeZone, profiles, nowMs }: Pick<TaskEvaluationSnapshot, 'timeZone' | 'profiles' | 'nowMs'>,
  heatingPowerKw = resolveTaskHeatingPowerKw(device, objective.kind, profiles, nowMs),
): DeferredObjectiveDiagnostic => {
  const { deadlineAtMs } = objective;
  const progressDirection = resolveObjectiveProgressDirectionRead({
    objectiveKind: objective.kind,
    thermalDirection: device?.thermalDirection ?? 'unknown',
  });
  const profileSnapshot = resolveProfileSnapshot(
    profiles,
    device === undefined ? { deviceId, carId: null } : resolveObjectiveProfileSubject(device),
    progressDirection,
  );
  const targetValue = resolveObjectiveTargetValue(objective);
  const { goalIdentity } = objective;
  return {
    deviceId,
    ...(goalIdentity && { goalRevision: { key: planningGoalKey(objective), startsAtMs: goalIdentity.startsAtMs } }),
    objectiveKind: objective.kind,
    evaluation: { ...inactiveTaskEvaluation(deviceId, deadlineAtMs, targetValue),
      permissions: taskPermissionsForObjective(objective) },
    progressDirection,
    deviceName: device?.name,
    objectiveId: `${deviceId}:${objective.kind}`,
    enforcement: objective.enforcement,
    ...(objective.rescue ? { rescue: objective.rescue } : {}),
    ...departureModeField(objective),
    ...(objective.preparation ? { preparation: objective.preparation } : {}),
    trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
    reasonCode: 'objective_progress_stale',
    currentValue: null,
    targetValue,
    reachableTargetValue: resolveReachableTargetValue(objective, device),
    deadlineLocalTime: formatDeadlineLocalTime(deadlineAtMs, timeZone),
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
    planningSpeedKw: resolvePlanningSpeedKw(device, heatingPowerKw),
    currentDrawKw: device === undefined ? null : device.currentDrawKw,
    horizonBucketCount: 0,
  };
};

// Pulls accepted-sample provenance from the profile that sizes the task: the
// rung `selectLearnedRate` picks, or the device's own profile while no rung has a
// rate (it is still learning). Returns zeros / nulls when there is none.
const resolveProfileSnapshot = (
  profiles: ObjectiveProfiles,
  subject: ObjectiveProfileSubject,
  progressDirection: ObjectiveProgressDirectionRead,
): { acceptedSamples: number; lastAcceptedAtMs: number | null } => {
  const profile = (
    progressDirection === 'unknown' ? undefined : selectLearnedRate(profiles, subject, progressDirection)
  )?.candidate.profile ?? profiles.objectiveProfiles?.[subject.deviceId];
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
});

export const resolveBatteryLevelWaitReason = (
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
  priceOptimizationEnabled: boolean,
  nowMs: number,
): 'objective_waiting_for_car' | 'objective_progress_stale' | null => {
  if (!priceOptimizationEnabled || objective.deadlineAtMs <= nowMs) return null;
  // Only a battery-level read answers with these two codes. The progress
  // producer handles unplugged and non-creditable sessions as
  // objective_invalid_session before it looks up a battery level.
  const { reasonCode } = progress;
  return reasonCode === 'objective_waiting_for_car' || reasonCode === 'objective_progress_stale'
    ? reasonCode : null;
};

export const buildBatteryLevelWaitDiagnostic = (
  base: DeferredObjectiveDiagnostic,
  objective: DeferredObjectiveSettingsEntry,
  progress: AssessedTaskProgress,
  reasonCode: 'objective_waiting_for_car' | 'objective_progress_stale',
): DeferredObjectiveDiagnostic => {
  const evaluation: TaskEvaluation = {
    ...buildUnallocatedTaskEvaluation(base.deviceId, objective, progress),
    permissions: NO_TASK_PERMISSIONS,
    targetControl: { kind: 'battery_hold', hold: { kind: 'awaiting_level' } },
  };
  return withUnavailableTrajectory({ ...base, evaluation }, reasonCode);
};

export const applySatisfiedTaskControl = (
  diagnostic: DeferredObjectiveDiagnostic,
  objective: DeferredObjectiveSettingsEntry,
  priceOptimizationEnabled: boolean,
  nowMs: number,
): DeferredObjectiveDiagnostic => {
  if (!priceOptimizationEnabled) {
    const { evaluation } = diagnostic;
    return {
      ...diagnostic,
      evaluation: { ...evaluation, planning: { kind: 'inactive', completedPlan: plannedTaskPlan(evaluation) } },
    };
  }
  if (objective.kind !== 'ev_soc' || objective.deadlineAtMs <= nowMs) return diagnostic;
  return {
    ...diagnostic,
    evaluation: {
      ...diagnostic.evaluation,
      targetControl: {
        kind: 'battery_hold',
        // What stopped the car: its own lower charge limit when it capped the task, else the goal.
        hold: diagnostic.reachableTargetValue < objective.targetPercent
          ? {
            kind: 'car_limit_reached',
            limitPercent: diagnostic.reachableTargetValue, targetPercent: objective.targetPercent,
          }
          : { kind: 'target_reached', targetPercent: objective.targetPercent },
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
  | 'kwhPerUnitLearnedMean' | 'rateConfidence' | 'displayConfidence' | 'kwhPerUnitSource'
  | 'evRateRung'
> => ({
  energyNeededKWh: params.profileEnergy.energyNeededKWh,
  energyExpectedKWh: params.profileEnergy.energyExpectedKWh,
  kWhPerUnitBanded: params.profileEnergy.kWhPerUnit,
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
  progress: AssessedTaskProgress,
  device: Extract<TaskEvaluation['planning'], { kind: 'awaiting_plan' }>['device'],
): DeferredObjectiveDiagnostic => {
  const evaluation = buildUnallocatedTaskEvaluation(base.deviceId, objective, progress);
  return withUnavailableTrajectory({
    ...base,
    currentValue: progress.currentValue,
    evaluation: progress.reasonCode ? evaluation : {
      ...evaluation, permissions: NO_TASK_PERMISSIONS, planning: { kind: 'awaiting_plan', device },
    },
  }, progress.reasonCode ?? 'objective_waiting_for_plan');
};

import type {
  DeferredObjectiveEnergySettingsEntry,
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveUnit,
} from '../../../contracts/src/deferredObjectiveSettings.ts';
import type {
  ObjectiveProfileConfidence,
} from '../../../contracts/src/objectiveProfileTypes.ts';
import type {
  ObservedDeviceState,
  ObservedStateOfChargeProbe,
  TemperatureObservedProbe,
} from '../../../contracts/src/types.ts';
import { resolveCurrentValue } from '../../../shared-domain/src/smartTaskRowFacts.ts';
import type {
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanSpeedMode,
  ResolvedDeferredObjectiveActivePlanV1,
} from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import { resolvePlanKwhPerUnit } from '../../../shared-domain/src/deferredActivePlanResolvedView.ts';
import { resolveLiveRemainingEnergy } from '../../../shared-domain/src/deferredActivePlanLiveRemaining.ts';
import {
  resolveChipConfidence,
  resolveSmartTaskLearning,
} from '../../../shared-domain/src/smartTaskCopy/estimateConfidence.ts';
import { resolveRemainingEnergyKWh } from '../../../shared-domain/src/energyQuantities.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';


export type DeadlineProgress = {
  currentValue: number;
  progressDirection: 'increasing' | 'decreasing';
  remainingUnits: number;
  targetValue: number;
  unit: DeferredObjectiveUnit;
};

const resolveLevelProgress = (
  value: number | null,
  objective: Exclude<DeferredObjectiveSettingsEntry, DeferredObjectiveEnergySettingsEntry>,
  direction: 'increasing' | 'decreasing' | 'unknown',
): DeadlineProgress | null => {
  if (!isFiniteNumber(value)) return null;
  if (objective.kind === 'temperature') {
    return direction === 'unknown' ? null : buildTemperatureProgress(value, objective.targetTemperatureC, direction);
  }
  return {
    currentValue: Math.min(100, Math.max(0, value)),
    progressDirection: 'increasing',
    remainingUnits: Math.max(0, objective.targetPercent - value),
    targetValue: objective.targetPercent,
    unit: '%',
  };
};

/**
 * An energy task's progress: the energy fed since it started, which an energy
 * plan carries (the runtime's delivery count, the same count the runtime plans
 * from). The device has no reading this task is measured by, so a plan still
 * standing from the device's previous task of another kind has no progress to
 * show for this one.
 */
export const resolveEnergyProgress = (
  objective: DeferredObjectiveEnergySettingsEntry,
  activePlan: ResolvedDeferredObjectiveActivePlanV1,
): DeadlineProgress | null => {
  if (activePlan.objectiveKind !== 'energy') return null;
  const delivered = activePlan.deliveredKWh;
  return {
    currentValue: delivered,
    progressDirection: 'increasing',
    remainingUnits: Math.max(0, objective.targetEnergyKWh - delivered),
    targetValue: objective.targetEnergyKWh,
    unit: 'kWh',
  };
};

/**
 * A task's progress for the page: an energy task's rides on its plan (the
 * energy delivered so far); every other kind reads its level off the device.
 */
export const resolveTaskProgress = (
  device: ObservedDeviceState & TemperatureObservedProbe & ObservedStateOfChargeProbe,
  objective: DeferredObjectiveSettingsEntry,
  activePlan: ResolvedDeferredObjectiveActivePlanV1,
): DeadlineProgress | null => (
  objective.kind === 'energy'
    ? resolveEnergyProgress(objective, activePlan)
    : resolveLevelProgress(resolveCurrentValue(device, activePlan), objective, activePlan.progressDirection)
);

function buildTemperatureProgress(
  currentTemperature: number,
  targetTemperature: number,
  progressDirection: 'increasing' | 'decreasing',
): DeadlineProgress {
  const delta = progressDirection === 'increasing'
    ? targetTemperature - currentTemperature
    : currentTemperature - targetTemperature;
  return {
    currentValue: currentTemperature,
    progressDirection,
    remainingUnits: Math.max(0, delta),
    targetValue: targetTemperature,
    unit: '°C',
  };
}

// Reads the producer-resolved display fields off the plan. `rateMean` is the
// rate the plan was built with (`resolvePlanKwhPerUnit`), so the plan-inputs
// row and the chart's planned staircase show one figure; null hides the row.
// `speedMode` is the latest revision's, derived from `kwhPerUnitSource` for a
// revision recorded without it (bootstrap → `learning`, else `auto`).
// `usingBootstrap` (drives the "Estimated — refining…" note) equals
// `speedMode === 'learning'`: bootstrap source is EV-cold-start only.
export const resolveDisplayRateAndSpeedMode = (
  activePlan: ResolvedDeferredObjectiveActivePlanV1 & { latest: DeferredObjectiveActivePlanRevisionV1 },
): { rateMean: number | null; usingBootstrap: boolean; speedMode: DeferredObjectiveActivePlanSpeedMode } => {
  const { latest } = activePlan;
  const speedMode: DeferredObjectiveActivePlanSpeedMode = latest.speedMode
    ?? (latest.kwhPerUnitSource === 'bootstrap' ? 'learning' : 'auto');
  return { rateMean: resolvePlanKwhPerUnit(activePlan), usingBootstrap: speedMode === 'learning', speedMode };
};

// `currentValue` is the task's live reading (`DeadlineProgress.currentValue`): the
// revision's figures are brought forward to it (`resolveLiveRemainingEnergy`), since
// a revision lands about once an hour and its own figures trail delivery until the
// next one. Without a live answer the revision's figures are read as they are.
export const resolveEnergyNeededKWh = (
  activePlan: ResolvedDeferredObjectiveActivePlanV1,
  currentValue: number,
): {
  energyNeededKWh: number;
  // Mean-based estimate paired with the buffered `energyNeededKWh` for the
  // `expected…planned` range. Equals `energyNeededKWh` (range collapses) when
  // the revision carries no separate expected figure (steady device, cold-start,
  // or a plan persisted before the variance buffer shipped).
  energyExpectedKWh: number;
  confidence: ObjectiveProfileConfidence | null;
  // True only during genuine cold-start; gates the "Estimating" chip.
  learning: boolean;
} | null => {
  // The recorder stores `energyNeededKWh` straight from the horizon planner —
  // authoritative even under `cannot_meet` (allocated hours can round to zero
  // for sub-second remaining buckets). The UI never needs its own learned
  // profile to render the timeline.
  const live = resolveLiveRemainingEnergy(activePlan, currentValue);
  const revisionEnergy = live?.neededKWh ?? activePlan.latest?.energyNeededKWh;
  if (!isFiniteNumber(revisionEnergy) || revisionEnergy <= 0) return null;
  // Absence encodes equality with `energyNeededKWh` (steady device, cold-start,
  // or a plan persisted before the variance buffer shipped). Routed through the
  // one shared resolver so this rule has a single home — it was previously
  // spelled out independently here, in the widget payload, and in the
  // attribution producer, and the attribution copy got it wrong.
  //
  // A null answer means "no usable energy figure", which is the same verdict
  // the `revisionEnergy` guard above returns for. Answering it the same way
  // rather than substituting `revisionEnergy` keeps this a read of the
  // resolver's result instead of a kept fallback derivation (root `AGENTS.md`).
  const energyExpectedKWh = resolveRemainingEnergyKWh({
    energyExpectedKWh: live?.expectedKWh ?? activePlan.latest?.energyExpectedKWh,
    energyNeededKWh: revisionEnergy,
  });
  if (energyExpectedKWh === null) return null;
  // Producer-resolved per `feedback_layering_resolution_in_producer.md`: the
  // shared-domain helpers own the preference chain. The UI sees flat values
  // and never branches on provenance / source / kind.
  const confidence = resolveChipConfidence(activePlan.kwhPerUnitProvenance);
  const learning = resolveSmartTaskLearning(activePlan.kwhPerUnitProvenance);
  return { energyNeededKWh: revisionEnergy, energyExpectedKWh, confidence, learning };
};

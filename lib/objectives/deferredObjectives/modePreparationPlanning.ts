import type {
  DeferredObjectiveTemperatureSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import { normalizeTargetCapabilityValue } from '../../../packages/shared-domain/src/targetCapabilities';
import type { ObjectiveDeviceInput } from '../types';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import {
  normalizeHorizonBuckets, resolveBucketStepCapacityKWh, sortBucketsForAllocation,
} from './bucketAllocation';
import { admitUnderPowerLimit, ENERGY_EPSILON_KWH, planDeferredObjectiveHorizon } from './horizonPlanner';
import { resolveObjectiveSteps } from './objectiveSteps';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import {
  buildDeferredObjectivePolicyHorizon, resolveDeferredObjectivePowerLimit, resolveKnownPriceCoverageEnd,
  type DeferredObjectivePolicyHorizonInputs,
} from './policyHorizon';
import { resolveLearnedHeatingEnergy } from './profileEnergyResolution';
import { DEADLINE_RESERVE_MS } from './deadline';
import { getActiveObjectiveSteps, normalizeObjectiveSteps } from './stepSelection';
import {
  buildDeferredObjectiveTaskResults, type TaskEvaluationReaders, type TaskEvaluationSnapshot,
} from './taskEvaluationCoordinator';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import type { DeferredObjectiveHorizonBucket, DeferredObjectiveStep } from './types';

export type ModePreparationMilestone = { deadlineAtMs: number; targetTemperatureC: number };

export type ModePreparationTargetResult =
  | { kind: 'planned'; targetTemperatureC: number; atRisk: boolean }
  | { kind: 'unavailable' };

type Milestones = readonly [ModePreparationMilestone, ...ModePreparationMilestone[]];
type HeatingEnergy = NonNullable<ReturnType<typeof resolveLearnedHeatingEnergy>>;

const UNAVAILABLE = { kind: 'unavailable' } as const;

// Each time slice belongs to one leg. In particular, the later deadline cannot
// turn a slice in the preceding leg's reserve into an ordinary booking.
const allocateMilestones = (
  milestones: Milestones,
  nowMs: number,
  buckets: DeferredObjectiveHorizonBucket[],
  step: DeferredObjectiveStep,
  energyFor: HeatingEnergy,
): { firstLegKWh: number; atRisk: boolean } => {
  const slices = sortBucketsForAllocation(milestones.flatMap((milestone, index) => (
    normalizeHorizonBuckets(
      milestones[index - 1]?.deadlineAtMs ?? nowMs, milestone.deadlineAtMs, DEADLINE_RESERVE_MS, buckets,
    )
  )));
  const remaining = new Map(slices.map((slice) => [slice, resolveBucketStepCapacityKWh(slice, step)]));
  const firstDeadlineAtMs = milestones[0].deadlineAtMs;
  let firstLegKWh = 0;
  let assignedKWh = 0;
  let atRisk = false;
  for (const milestone of milestones) {
    let missingKWh = energyFor(milestone.targetTemperatureC).energyNeededKWh - assignedKWh;
    for (const slice of slices) {
      if (missingKWh <= ENERGY_EPSILON_KWH) break;
      if (slice.endMs > milestone.deadlineAtMs) continue;
      const available = remaining.get(slice) ?? 0;
      const spend = Math.min(missingKWh, available);
      if (spend <= 0) continue;
      remaining.set(slice, available - spend);
      missingKWh -= spend;
      assignedKWh += spend;
      if (slice.endMs <= firstDeadlineAtMs) firstLegKWh += spend;
      atRisk = atRisk || slice.reserve;
    }
    atRisk = atRisk || missingKWh > ENERGY_EPSILON_KWH;
  }
  return { firstLegKWh, atRisk };
};

const targetForEnergy = (
  firstTargetC: number,
  highestTargetC: number,
  neededKWh: number,
  energyFor: HeatingEnergy,
  capability: TargetCapabilitySnapshot | null,
): number => {
  const enough = (celsius: number) => energyFor(celsius).energyNeededKWh + ENERGY_EPSILON_KWH >= neededKWh;
  if (enough(firstTargetC)) return firstTargetC;
  const step = capability?.step;
  const base = capability?.min ?? 0;
  // Use integer capability steps where available. The continuous fallback uses
  // a fixed number of splits, independent of the device's temperature range.
  const quantized = step !== undefined && Number.isFinite(step) && step > 0;
  const toTemperature = (value: number) => quantized
    ? normalizeTargetCapabilityValue({ target: capability, value: base + value * step }) : value;
  let low = quantized ? Math.floor((firstTargetC - base) / step) : firstTargetC;
  let high = quantized ? Math.ceil((highestTargetC - base) / step) : highestTargetC;
  for (let i = 0; i < 32 && high - low > (quantized ? 1 : 1e-6); i += 1) {
    const mid = quantized ? Math.floor((high + low) / 2) : (high + low) / 2;
    if (enough(toTemperature(mid))) high = mid;
    else low = mid;
  }
  return Math.max(firstTargetC, Math.min(highestTargetC, toTemperature(high)));
};

const resolveQuotedTarget = (
  snapshot: TaskEvaluationSnapshot,
  device: ObjectiveDeviceInput,
  milestones: Milestones,
  inputs: DeferredObjectivePolicyHorizonInputs,
  capability: TargetCapabilitySnapshot | null,
): ModePreparationTargetResult => {
  const currentTemperature = device.currentTemperature;
  if (currentTemperature === undefined || !Number.isFinite(currentTemperature)
    || device.thermalDirection !== 'heating') return UNAVAILABLE;
  const first = milestones[0];
  const highestTargetC = Math.max(...milestones.map((milestone) => milestone.targetTemperatureC));
  if (currentTemperature >= highestTargetC) {
    return { kind: 'planned', targetTemperatureC: first.targetTemperatureC, atRisk: false };
  }
  const energyFor = resolveLearnedHeatingEnergy(
    snapshot.powerTracker, resolveObjectiveProfileSubject(device), currentTemperature,
  );
  if (!energyFor) return { kind: 'planned', targetTemperatureC: highestTargetC, atRisk: true };
  // Future prices may arrive later. Unknown coverage is different from a
  // priced window with no room, and must not force extra heat into the first leg.
  if ((resolveKnownPriceCoverageEnd(inputs) ?? 0) < inputs.deadlineAtMs) return UNAVAILABLE;
  const policy = buildDeferredObjectivePolicyHorizon(inputs);
  if (policy.reasonCode !== null) return UNAVAILABLE;
  const steps = resolveObjectiveSteps(
    device, resolveTaskHeatingPowerKw(device, 'temperature', snapshot.powerTracker, snapshot.nowMs),
  );
  if (steps.length === 0) return UNAVAILABLE;
  const powerLimit = resolveDeferredObjectivePowerLimit(inputs.powerLimits, inputs.hasSolarProduction);
  const [floorStep] = admitUnderPowerLimit(getActiveObjectiveSteps(normalizeObjectiveSteps(steps)), powerLimit);
  if (!floorStep) return { kind: 'planned', targetTemperatureC: first.targetTemperatureC, atRisk: true };
  const allocation = allocateMilestones(milestones, inputs.nowMs, policy.buckets, floorStep, energyFor);
  const targetTemperatureC = targetForEnergy(
    first.targetTemperatureC, highestTargetC, allocation.firstLegKWh, energyFor, capability,
  );
  const active = planDeferredObjectiveHorizon({
    nowMs: inputs.nowMs,
    objective: {
      id: `${device.id}:temperature`,
      kind: 'temperature',
      enforcement: 'soft',
      fullyReserved: false,
      lowerRankedReserveKw: 0,
      deadlineAtMs: first.deadlineAtMs,
      deadlineMarginMs: DEADLINE_RESERVE_MS,
      ...energyFor(targetTemperatureC),
    },
    steps,
    buckets: policy.buckets,
    powerLimit,
    commitment: { kind: 'uncommitted' },
    aheadOfHourMilestone: false,
  });
  return { kind: 'planned', targetTemperatureC, atRisk: allocation.atRisk
    || (active.status !== 'on_track' && active.status !== 'satisfied') };
};

/** Size the first leg at its Smart task rank without publishing a task or future claims. */
export const resolveModePreparationTarget = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  deviceId: string,
  initial: DeferredObjectiveTemperatureSettingsEntry,
  later: readonly ModePreparationMilestone[],
  capability: TargetCapabilitySnapshot | null,
  earnedTargetC?: number,
): ModePreparationTargetResult => {
  const device = snapshot.devices.find((candidate) => candidate.id === deviceId);
  if (!device || !snapshot.priceOptimizationEnabled) return UNAVAILABLE;
  const current = snapshot.settings.objectivesByDeviceId[deviceId];
  if (current?.enabled && !current.preparation && current.deadlineAtMs > snapshot.nowMs) return UNAVAILABLE;
  const normalize = (value: number) => normalizeTargetCapabilityValue({ target: capability, value });
  const first = { deadlineAtMs: initial.deadlineAtMs, targetTemperatureC: normalize(initial.targetTemperatureC) };
  if (later.length === 0) return { kind: 'planned', targetTemperatureC: first.targetTemperatureC, atRisk: false };
  const remaining = later.map((milestone) => ({
    ...milestone, targetTemperatureC: normalize(milestone.targetTemperatureC),
  }));
  const ceilingC = Math.max(first.targetTemperatureC, ...remaining.map(({ targetTemperatureC }) => targetTemperatureC));
  // Earlier heat that already arrived remains the request for this leg. In
  // particular, "nothing left to allocate" must not lower its setpoint floor.
  const retainedC = earnedTargetC === undefined ? first.targetTemperatureC : normalize(earnedTargetC);
  const minimumC = Math.max(first.targetTemperatureC, Math.min(ceilingC, retainedC));
  const milestones: Milestones = [{ ...first, targetTemperatureC: minimumC }, ...remaining];
  const lastDeadlineAtMs = milestones.at(-1)?.deadlineAtMs ?? first.deadlineAtMs;
  let result: ModePreparationTargetResult = UNAVAILABLE;
  buildDeferredObjectiveTaskResults({
    ...snapshot,
    settings: { objectivesByDeviceId: { ...snapshot.settings.objectivesByDeviceId, [deviceId]: initial } },
  }, readers, {
    kind: 'preview',
    candidateDeviceId: deviceId,
    observeReservations: (task, reservations) => {
      const prices = readers.buildPriceHorizon(snapshot.nowMs, lastDeadlineAtMs, snapshot.priceBasis);
      const inputs = buildPolicyHorizonInputs(snapshot, task, reservations, lastDeadlineAtMs, prices);
      result = resolveQuotedTarget(snapshot, device, milestones, inputs, capability);
    },
  });
  return result;
};

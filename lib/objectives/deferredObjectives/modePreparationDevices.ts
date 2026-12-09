import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import type {
  DeferredObjectiveSettingsEntry, DeferredObjectiveTemperatureSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeferredObjectiveActivePlanV1, DeferredObjectiveActivePlansV2, DeferredObjectiveActivePlanStatusV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../../packages/shared-domain/src/targetCapabilities';
import { isTemperatureControlDevice } from '../../../packages/shared-domain/src/temperatureDeviceKind';
import type {
  ModePreparationChainLink, ModePreparationDevicePlan, ModePreparationLeg,
  ModePreparationOccurrence, ModePreparationPreviewParticipant,
  ModePreparationReadiness, ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import type { DeviceObjectiveProfile, ObjectiveDeviceInput } from '../types';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import { SCHEDULE_SETTLE_OFFSET_MS } from './settleWindow';
import { isSmartTaskOpen } from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import { samePreparationOrigin } from './activePlanSignature';
import { resolveModePreparationTarget } from './modePreparationPlanning';
import { isUserObjective } from './objectiveStore';
import { budgetHorizonSignature } from './policyHorizon';
import { selectLearnedRate } from './profileEnergyResolution';
import { isMaterialHeatingPowerChange, isMaterialRateChange, resolveTaskHeatingPowerKw } from './objectiveStepPower';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';

const HOUR_MS = 3_600_000;
const UNLEARNED_LEAD_MS = 2 * HOUR_MS;

const preparationRisk = (atRisk: boolean, planStatus?: DeferredObjectiveActivePlanStatusV1): { atRisk?: true } => (
  atRisk || planStatus === 'at_risk' || planStatus === 'cannot_meet' ? { atRisk: true } : {}
);

export const readModePreparationReadiness = (
  targets: readonly ModePreparationReadinessTarget[],
  readTemperature: (deviceId: string) => number | undefined,
): ModePreparationReadiness => ({
  total: targets.length,
  ready: targets.filter(({ deviceId, targetC }) => {
    const current = readTemperature(deviceId);
    return current !== undefined && current >= targetC - 0.5;
  }).length,
});

export const readSmartModePreparationPreview = (
  participants: readonly ModePreparationPreviewParticipant[],
  occurrence: ModePreparationOccurrence,
  plans: DeferredObjectiveActivePlansV2,
  modeTargets: Readonly<Record<string, number>>,
  nowMs: number,
): ModePreparationPlanDevice[] => participants.flatMap<ModePreparationPlanDevice>((participant) => {
  const { deviceId, deviceName, targetC, atRisk } = participant;
  const fromC = modeTargets[deviceId];
  if (fromC === undefined) return [];
  const row = { deviceId, name: deviceName, fromC, targetC };
  const pending = { ...row, ...preparationRisk(atRisk), state: 'awaiting_booking' as const };
  const plan = plans.plansByDeviceId[deviceId];
  if (plan?.preparation?.scheduleId !== occurrence.scheduleId || plan.deadlineAtMs !== occurrence.atMs
    || plan.preparation.mode !== occurrence.mode || plan.pending) return [pending];
  const plannedRow = { ...row, ...preparationRisk(atRisk, plan.latest?.planStatus) };
  const slot = plan.latest?.hours.find((hour) => hour.endsAtMs > nowMs && hour.plannedKWh > 0);
  if (!slot) return [{ ...plannedRow, state: 'awaiting_booking' }];
  return slot.startsAtMs > nowMs
    ? [{ ...plannedRow, state: 'estimated', startAtMs: slot.startsAtMs }]
    : [{ ...plannedRow, state: 'preparing' }];
});

/** Show which temperature policy is in force for each preparation row right now. */
export const applySmartPreparationTemperatureHolds = (
  rows: readonly ModePreparationPlanDevice[],
  readHold: (deviceId: string) => 'override' | 'manual_temperature_hold' | undefined,
): ModePreparationPlanDevice[] => rows.map((row) => {
  const { deviceId, name, fromC, targetC } = row;
  const state = readHold(deviceId);
  return state === undefined ? row : { deviceId, name, fromC, targetC, state };
});

type ModeTemperatureTargets = Readonly<Record<string, Readonly<Record<string, number>>>>;
export type ModePreparationModeReads = {
  currentMode(): string;
  modeTargets(): ModeTemperatureTargets;
};
type TemperatureDeviceTargets = { id: string; targets: TargetCapabilitySnapshot[] };
export type ModePreparationPlanningInput = {
  snapshot: TaskEvaluationSnapshot;
  devices: readonly TemperatureDeviceTargets[];
  links: readonly ModePreparationChainLink[];
  mode: string;
  targets: ModeTemperatureTargets;
  canSetTemperature(id: string): boolean;
};

type EligibleDevice = {
  device: ObjectiveDeviceInput & { currentTemperature: number };
  target: TargetCapabilitySnapshot;
  fromC: number;
  legs: readonly [ModePreparationLeg, ...ModePreparationLeg[]];
  /** The user's own open Smart task comes first; preparation shows it but plans nothing. */
  userTaskOpen: boolean;
};
type Candidate = ModePreparationDevicePlan & {
  target: TargetCapabilitySnapshot; key: string; device: EligibleDevice['device'];
  rate: number | null; heatingPowerKw: number | null;
};
type Allocation = {
  key: string; link: ModePreparationChainLink; targetC: number; atRisk: boolean;
  rate: number | null; heatingPowerKw: number | null; retryAtMs?: number;
};

const sameLegOccurrence = (left: ModePreparationChainLink, right: ModePreparationChainLink): boolean => (
  left.scheduleId === right.scheduleId && left.atMs === right.atMs && left.mode === right.mode
  && left.occurrenceKey === right.occurrenceKey
);

const reservationIdentity = (plan: DeferredObjectiveActivePlanV1): unknown => [
  plan.deviceId, plan.deadlineAtMs, plan.liveCompletion.kind === 'satisfied',
  plan.latest?.reservationSegments?.filter((segment) => segment.plannedKWh > 0).map((segment) => [
    segment.startMs, segment.endMs, segment.plannedKWh, segment.plannedAdmissionPowerKw,
  ]) ?? plan.latest?.hours.filter((hour) => hour.plannedKWh > 0).map((hour) => [
    hour.startsAtMs, hour.endsAtMs, hour.coversFromMs, hour.plannedKWh, hour.plannedAdmissionPowerKw,
  ]),
];

function resolveMilestones(
  deviceId: string,
  target: TargetCapabilitySnapshot,
  links: readonly ModePreparationChainLink[],
  fromC: number,
  targets: ModeTemperatureTargets,
  nowMs: number,
): ModePreparationLeg[] {
  let lowest = fromC;
  const legs: ModePreparationLeg[] = [];
  for (const link of links) {
    const value = targets[link.mode]?.[deviceId];
    if (value === undefined) break;
    const targetC = normalizeTargetCapabilityValue({ target, value });
    if (link.prepare && link.atMs > nowMs && targetC > lowest) {
      // eslint-disable-next-line functional/immutable-data -- The accumulator is owned by this projection.
      legs.push({ link, targetC, milestoneTargetC: targetC });
    }
    lowest = Math.min(lowest, targetC);
  }
  return legs;
}

const supportsPreparation = (
  device: ObjectiveDeviceInput, readers: TaskEvaluationReaders,
): device is ObjectiveDeviceInput & { currentTemperature: number } => (
  isTemperatureControlDevice(device) && device.thermalDirection === 'heating'
  && device.control.managed && device.control.commandAuthority
  && device.currentTemperature !== undefined && readers.resolveDeviceExclusion(device.id) === null
);

const originFor = ({ scheduleId, occurrenceKey, atMs, mode }: ModePreparationChainLink) => ({
  scheduleId, occurrenceKey, atMs, mode,
});

const samePreparationLeg = (
  entry: DeferredObjectiveSettingsEntry | undefined, link: ModePreparationChainLink,
): entry is DeferredObjectiveTemperatureSettingsEntry => (
  entry?.kind === 'temperature' && entry.enabled && samePreparationOrigin(entry.preparation, originFor(link))
);

const makeObjective = (leg: ModePreparationLeg): DeferredObjectiveTemperatureSettingsEntry => ({
  enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: leg.targetC,
  deadlineAtMs: leg.link.atMs,
  preparation: originFor(leg.link),
});

/** Revisit one device per clock turn. The active plan itself remains owned by the task recorder. */
export class ModePreparationDevicePlanner {
  private readonly allocations = new Map<string, Allocation>();
  private readonly fittedRates = new WeakMap<DeviceObjectiveProfile, number | null>();

  constructor(private readonly readers: TaskEvaluationReaders) {}

  /** Show eligible devices the clock has yet to enroll without requesting a quote. */
  preview(
    input: ModePreparationPlanningInput,
    occurrence: ModePreparationOccurrence,
    hidden: ReadonlySet<string>,
  ): readonly ModePreparationPlanDevice[] {
    if (!input.snapshot.priceOptimizationEnabled) return [];
    return this.eligibleDevices(input).flatMap<ModePreparationPlanDevice>((
      { device, fromC, legs: [first], userTaskOpen },
    ) => {
      const { link, milestoneTargetC } = first;
      if ((hidden.has(device.id) && !userTaskOpen) || link.scheduleId !== occurrence.scheduleId
        || link.atMs !== occurrence.atMs || link.mode !== occurrence.mode) return [];
      const state = userTaskOpen ? 'smart_task' : 'awaiting_booking';
      return [{ deviceId: device.id, name: device.name, fromC, targetC: milestoneTargetC, state }];
    });
  }

  plan(
    input: ModePreparationPlanningInput,
    priceRevision: string | undefined,
    acceptedLegs?: ReadonlyMap<string, ModePreparationLeg>,
  ): readonly ModePreparationDevicePlan[] {
    const { snapshot } = input;
    if (!snapshot.priceOptimizationEnabled) return [];
    const lastDeadlineAtMs = input.links.at(-1)?.atMs ?? snapshot.nowMs;
    const pricesAndCapacity = this.horizonKey(snapshot, priceRevision, lastDeadlineAtMs);
    // A saved plan can outlive its device's place in the task roster (a charger
    // PELS no longer controls); it still ranks against the devices it competes with.
    const priorities = this.readers.getPrioritiesForDevices([
      ...snapshot.devices.map(({ id }) => id), ...Object.keys(snapshot.activePlans.plansByDeviceId),
    ]);
    const candidates = this.eligibleDevices(input).flatMap(({ device, target, legs, userTaskOpen }) => {
      if (userTaskOpen) return [];
      const existing = snapshot.settings.objectivesByDeviceId[device.id];
      const rate = this.fittedHeatingRate(snapshot, device);
      if (rate === null && legs[0].link.atMs - snapshot.nowMs > UNLEARNED_LEAD_MS
        && !samePreparationLeg(existing, legs[0].link)) return [];
      const priority = priorities.getPriority(device.id);
      const higherPlans = Object.values(snapshot.activePlans.plansByDeviceId)
        .filter((plan) => priorities.getPriority(plan.deviceId) < priority)
        .map(reservationIdentity);
      return [{
        deviceId: device.id, deviceName: device.name, legs, target, rate, device,
        heatingPowerKw: resolveTaskHeatingPowerKw(device, 'temperature', snapshot.powerTracker, snapshot.nowMs),
        key: JSON.stringify([pricesAndCapacity, priority, higherPlans, legs]),
      }];
    });
    this.planTurn(snapshot, candidates, priorities, acceptedLegs);
    const eligible = new Set(candidates.map(({ deviceId }) => deviceId));
    for (const deviceId of this.allocations.keys()) {
      if (!eligible.has(deviceId)) this.allocations.delete(deviceId);
    }
    return candidates.flatMap(({ deviceId, deviceName, legs }) => {
      const [first, ...remaining] = legs;
      if (!first) return [];
      const allocation = this.allocations.get(deviceId);
      const planned = allocation && sameLegOccurrence(allocation.link, first.link)
        ? allocation : this.retainedLeg(snapshot, deviceId, first, acceptedLegs?.get(deviceId));
      if (!planned) return [];
      const ceilingC = Math.max(...legs.map(({ milestoneTargetC }) => milestoneTargetC));
      return [{
        deviceId, deviceName,
        legs: [{
          ...first, targetC: Math.min(ceilingC, Math.max(first.targetC, planned.targetC)), atRisk: planned.atRisk,
        }, ...remaining],
      }];
    });
  }

  /**
   * Keep a leg already written for this occurrence until the device's own turn
   * plans it again, so a restart or a pending turn never retires a running leg.
   */
  private retainedLeg(
    snapshot: TaskEvaluationSnapshot,
    deviceId: string,
    first: ModePreparationLeg,
    accepted: ModePreparationLeg | undefined,
  ): { targetC: number; atRisk: boolean } | undefined {
    const current = snapshot.settings.objectivesByDeviceId[deviceId];
    if (!samePreparationLeg(current, first.link)) return undefined;
    const atRisk = accepted !== undefined && sameLegOccurrence(accepted.link, first.link) && accepted.atRisk === true;
    return { targetC: current.targetTemperatureC, atRisk };
  }

  private eligibleDevices(input: ModePreparationPlanningInput): EligibleDevice[] {
    const { snapshot, devices, links, mode, targets, canSetTemperature } = input;
    const byId = new Map(devices.map((device) => [device.id, device.targets]));
    return snapshot.devices.flatMap<EligibleDevice>((device) => {
      const existing = snapshot.settings.objectivesByDeviceId[device.id];
      if (!supportsPreparation(device, this.readers) || !canSetTemperature(device.id)) return [];
      const userTaskOpen = isUserObjective(existing) && isSmartTaskOpen(existing, snapshot.nowMs);
      const target = getPrimaryTargetCapability(byId.get(device.id));
      const current = targets[mode]?.[device.id];
      if (target === null || current === undefined) return [];
      const fromC = normalizeTargetCapabilityValue({ target, value: current });
      const [first, ...later] = resolveMilestones(device.id, target, links, fromC, targets, snapshot.nowMs);
      return first ? [{ device, target, fromC, legs: [first, ...later], userTaskOpen }] : [];
    });
  }

  private fittedHeatingRate(snapshot: TaskEvaluationSnapshot, device: ObjectiveDeviceInput): number | null {
    const profile = snapshot.powerTracker.objectiveProfiles?.[device.id];
    if (!profile) return null;
    const cached = this.fittedRates.get(profile);
    if (cached !== undefined) return cached;
    const rate = selectLearnedRate(
      snapshot.powerTracker, resolveObjectiveProfileSubject(device), 'increasing',
    )?.kwhPerUnit.mean ?? null;
    this.fittedRates.set(profile, rate);
    return rate;
  }

  private planTurn(
    snapshot: TaskEvaluationSnapshot,
    candidates: readonly Candidate[],
    order: ModePriorityOrder,
    acceptedLegs: ReadonlyMap<string, ModePreparationLeg> | undefined,
  ): void {
    const waiting = candidates.filter((candidate) => {
      const allocation = this.allocations.get(candidate.deviceId);
      return !allocation || allocation.key !== candidate.key || (allocation.retryAtMs ?? Infinity) <= snapshot.nowMs
        || isMaterialRateChange(allocation.rate, candidate.rate)
        || isMaterialHeatingPowerChange(candidate.device, allocation.heatingPowerKw, candidate.heatingPowerKw);
    });
    if (waiting.length === 0) return;
    let selected = waiting[0]!;
    for (const candidate of waiting.slice(1)) {
      if (order.getPriority(candidate.deviceId) < order.getPriority(selected.deviceId)) selected = candidate;
    }
    const { deviceId, key, target, legs, rate, heatingPowerKw } = selected;
    const [first, ...later] = legs;
    if (!first) return;
    const entry = makeObjective(first);
    const earned = this.earnedTarget(snapshot, selected, first, acceptedLegs?.get(deviceId));
    const result = resolveModePreparationTarget(snapshot, this.readers, deviceId, entry, later.map((leg) => ({
      deadlineAtMs: leg.link.atMs, targetTemperatureC: leg.milestoneTargetC,
    })), target, earned);
    if (result.kind === 'planned') {
      this.allocations.set(deviceId, {
        key, link: first.link, targetC: result.targetTemperatureC, atRisk: result.atRisk, rate, heatingPowerKw,
      });
      return;
    }
    const current = snapshot.settings.objectivesByDeviceId[deviceId];
    const retained = samePreparationLeg(current, first.link) ? current.targetTemperatureC : undefined;
    this.allocations.set(deviceId, {
      key, link: first.link, targetC: retained ?? first.targetC, atRisk: true, rate, heatingPowerKw,
      retryAtMs: snapshot.nowMs + 2 * 60_000,
    });
  }

  private earnedTarget(
    snapshot: TaskEvaluationSnapshot,
    candidate: Candidate,
    first: ModePreparationLeg,
    accepted: ModePreparationLeg | undefined,
  ): number | undefined {
    const current = snapshot.settings.objectivesByDeviceId[candidate.deviceId];
    if (!samePreparationLeg(current, first.link)) return undefined;
    const previous = this.allocations.get(candidate.deviceId);
    const inMemory = previous && sameLegOccurrence(previous.link, first.link)
      && previous.targetC === current.targetTemperatureC;
    const durable = accepted && sameLegOccurrence(accepted.link, first.link)
      && accepted.milestoneTargetC === first.milestoneTargetC
      && accepted.targetC === current.targetTemperatureC;
    if (!inMemory && !durable) return undefined;
    const toleranceC = (candidate.target.step ?? 0) / 2;
    return candidate.device.currentTemperature + toleranceC >= current.targetTemperatureC
      ? current.targetTemperatureC : undefined;
  }

  private horizonKey(
    snapshot: TaskEvaluationSnapshot,
    priceRevision: string | undefined,
    deadlineAtMs: number,
  ): string {
    const settledHour = Math.floor((snapshot.nowMs + HOUR_MS - SCHEDULE_SETTLE_OFFSET_MS) / HOUR_MS);
    const { tariffSchedule, ...powerLimits } = snapshot.powerLimits;
    return JSON.stringify([
      settledHour, priceRevision, powerLimits, tariffSchedule?.fingerprint, snapshot.tariffBackground,
      budgetHorizonSignature(snapshot.dailyBudgetSnapshot, snapshot.nowMs, deadlineAtMs),
    ]);
  }
}

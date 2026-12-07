import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import type {
  DeferredObjectiveTemperatureSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlansV2 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../../packages/shared-domain/src/targetCapabilities';
import type {
  ModePreparationChainLink, ModePreparationDevicePlan, ModePreparationLeg,
  ModePreparationOccurrence, ModePreparationReadiness, ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import type { ObjectiveDeviceInput } from '../types';
import { SCHEDULE_SETTLE_OFFSET_MS } from './settleWindow';
import { isSmartTaskOpen } from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import { resolveModePreparationTarget } from './modePreparationPlanning';
import { isUserObjective } from './objectiveStore';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';

const HOUR_MS = 3_600_000;

export const allowsModePreparationTemperature = (
  operating: { mode: string } | null | undefined,
  priceEnrolled: boolean,
): boolean => operating !== null && (operating?.mode !== 'price_only' || priceEnrolled);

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
  participants: readonly (ModePreparationReadinessTarget & { deviceName: string })[],
  occurrence: ModePreparationOccurrence,
  plans: DeferredObjectiveActivePlansV2,
  modeTargets: Readonly<Record<string, number>>,
  nowMs: number,
): ModePreparationPlanDevice[] => participants.flatMap<ModePreparationPlanDevice>((participant) => {
  const { deviceId, deviceName, targetC } = participant;
  const fromC = modeTargets[deviceId];
  if (fromC === undefined) return [];
  const row = { deviceId, name: deviceName, fromC, targetC };
  const plan = plans.plansByDeviceId[deviceId];
  if (plan?.preparation?.scheduleId !== occurrence.scheduleId || plan.deadlineAtMs !== occurrence.atMs) {
    return [{ ...row, state: 'awaiting_booking' }];
  }
  const slot = plan.latest?.hours.find((hour) => hour.endsAtMs > nowMs && hour.plannedKWh > 0);
  if (!slot) return [{ ...row, state: 'awaiting_booking' }];
  return slot.startsAtMs > nowMs
    ? [{ ...row, state: 'estimated', startAtMs: slot.startsAtMs }]
    : [{ ...row, state: 'preparing' }];
});

type ModeTemperatureTargets = Readonly<Record<string, Readonly<Record<string, number>>>>;
export type ModePreparationModeReads = {
  currentMode(): string;
  modeTargets(): ModeTemperatureTargets;
};
type TemperatureDeviceTargets = { id: string; targets: TargetCapabilitySnapshot[] };
type Candidate = ModePreparationDevicePlan & { target: TargetCapabilitySnapshot; key: string };
type Allocation = {
  key: string; link: ModePreparationChainLink; targetC: number; atRisk: boolean; retryAtMs?: number;
};

function resolveMilestones(
  deviceId: string,
  target: TargetCapabilitySnapshot,
  links: readonly ModePreparationChainLink[],
  mode: string,
  targets: ModeTemperatureTargets,
  nowMs: number,
): ModePreparationLeg[] {
  const current = targets[mode]?.[deviceId];
  if (current === undefined) return [];
  let lowest = normalizeTargetCapabilityValue({ target, value: current });
  const legs: ModePreparationLeg[] = [];
  for (const link of links) {
    const value = targets[link.mode]?.[deviceId];
    if (value === undefined) return [];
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
): boolean => device.deviceType === 'temperature' && device.thermalDirection === 'heating'
  && device.control.managed && device.control.commandAuthority
  && device.currentTemperature !== undefined && readers.resolveDeviceExclusion(device.id) === null;

const makeObjective = (leg: ModePreparationLeg): DeferredObjectiveTemperatureSettingsEntry => ({
  enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: leg.targetC,
  deadlineAtMs: leg.link.atMs,
  preparation: {
    scheduleId: leg.link.scheduleId, occurrenceKey: leg.link.occurrenceKey,
    atMs: leg.link.atMs, mode: leg.link.mode,
  },
});

/** Revisit one device per clock turn. The active plan itself remains owned by the task recorder. */
export class ModePreparationDevicePlanner {
  private readonly allocations = new Map<string, Allocation>();

  constructor(private readonly readers: TaskEvaluationReaders) {}

  plan(
    snapshot: TaskEvaluationSnapshot,
    devices: readonly TemperatureDeviceTargets[],
    links: readonly ModePreparationChainLink[],
    mode: string,
    targets: ModeTemperatureTargets,
    canSetTemperature: (id: string) => boolean,
    priceRevision: string | undefined,
  ): readonly ModePreparationDevicePlan[] {
    if (!snapshot.priceOptimizationEnabled) return [];
    const pricesAndCapacity = this.horizonKey(snapshot, priceRevision);
    const priorities = this.readers.getPrioritiesForDevices(snapshot.devices.map(({ id }) => id));
    const candidates = snapshot.devices.flatMap((device) => {
      const existing = snapshot.settings.objectivesByDeviceId[device.id];
      if ((isUserObjective(existing) && isSmartTaskOpen(existing, snapshot.nowMs))
        || !supportsPreparation(device, this.readers) || !canSetTemperature(device.id)) return [];
      const target = getPrimaryTargetCapability(devices.find(({ id }) => id === device.id)?.targets);
      if (target === null) return [];
      const legs = resolveMilestones(device.id, target, links, mode, targets, snapshot.nowMs);
      if (legs.length === 0) return [];
      const profile = snapshot.powerTracker.objectiveProfiles?.[device.id]?.updatedAtMs;
      const priority = priorities.getPriority(device.id);
      const higherPlans = Object.values(snapshot.activePlans.plansByDeviceId)
        .filter((plan) => priorities.getPriority(plan.deviceId) < priority)
        .map((plan) => [plan.deviceId, plan.latest?.revision, plan.deadlineAtMs]);
      return [{
        deviceId: device.id, deviceName: device.name, legs, target,
        key: JSON.stringify([pricesAndCapacity, profile, higherPlans, legs]),
      }];
    });
    this.planTurn(snapshot, candidates, priorities);
    const eligible = new Set(candidates.map(({ deviceId }) => deviceId));
    for (const deviceId of this.allocations.keys()) {
      if (!eligible.has(deviceId)) this.allocations.delete(deviceId);
    }
    return candidates.flatMap(({ deviceId, deviceName, legs }) => {
      const allocation = this.allocations.get(deviceId);
      const [first, ...remaining] = legs;
      if (!allocation || !first || allocation.link.scheduleId !== first.link.scheduleId
        || allocation.link.occurrenceKey !== first.link.occurrenceKey) return [];
      return [{
        deviceId, deviceName,
        legs: [{
          ...first, targetC: Math.max(first.targetC, allocation.targetC), atRisk: allocation.atRisk,
        }, ...remaining],
      }];
    });
  }

  private planTurn(snapshot: TaskEvaluationSnapshot, candidates: readonly Candidate[], order: ModePriorityOrder): void {
    const waiting = candidates.filter((candidate) => {
      const allocation = this.allocations.get(candidate.deviceId);
      return allocation?.key !== candidate.key || (allocation.retryAtMs ?? Infinity) <= snapshot.nowMs;
    });
    if (waiting.length === 0) return;
    let selected = waiting[0]!;
    for (const candidate of waiting.slice(1)) {
      if (order.getPriority(candidate.deviceId) < order.getPriority(selected.deviceId)) selected = candidate;
    }
    const { deviceId, key, target, legs } = selected;
    const [first, ...later] = legs;
    if (!first) return;
    const entry = makeObjective(first);
    const result = resolveModePreparationTarget(snapshot, this.readers, deviceId, entry, later.map((leg) => ({
      deadlineAtMs: leg.link.atMs, targetTemperatureC: leg.milestoneTargetC,
    })), target);
    if (result.kind === 'planned') {
      this.allocations.set(deviceId, {
        key, link: first.link, targetC: result.targetTemperatureC, atRisk: result.atRisk,
      });
      return;
    }
    const current = snapshot.settings.objectivesByDeviceId[deviceId];
    const retained = current?.kind === 'temperature' && current.preparation?.scheduleId === first.link.scheduleId
      && current.preparation.occurrenceKey === first.link.occurrenceKey ? current.targetTemperatureC : undefined;
    this.allocations.set(deviceId, {
      key, link: first.link, targetC: retained ?? Math.max(...legs.map((leg) => leg.targetC)), atRisk: true,
      retryAtMs: snapshot.nowMs + 2 * 60_000,
    });
  }

  private horizonKey(snapshot: TaskEvaluationSnapshot, priceRevision: string | undefined): string {
    const settledHour = Math.floor((snapshot.nowMs + HOUR_MS - SCHEDULE_SETTLE_OFFSET_MS) / HOUR_MS);
    return JSON.stringify([
      settledHour, priceRevision, snapshot.powerLimits,
    ]);
  }
}

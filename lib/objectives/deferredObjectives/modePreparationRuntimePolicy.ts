import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';
import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import type {
  ModePreparationChainLink, ModePreparationChainRead, ModePreparationLeg, ModePreparationOccurrence,
} from '../../ports/modePreparation';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import { isMeteredObjectiveDevice, type ObjectiveDeviceSource } from '../types';
import {
  ModePreparationDevicePlanner, type ModePreparationModeReads, type ModePreparationPlanningInput,
} from './modePreparationDevices';
import { readDeferredObjectiveRoster, type ObjectiveGoalReadSource } from './objectiveStore';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { captureTaskInputs, readTaskEvaluationSnapshot } from './taskEvaluationSnapshot';
import type { PreparationGoalCandidate, PreparationGoalProducerDeps } from './modePreparationGoalProducer';
import {
  MODE_PREPARATION_FALLBACK_LEAD_MS, readModePreparationHeatingRate, resolveModePreparationLeadMs,
} from './modePreparationLead';
import { resolvePreparationMilestones, supportsPreparation } from './modePreparationMilestones';

type TemperaturePolicyReads = {
  getOperatingMode(): HomeOperatingModeState | null | undefined;
  getPriceOptimizationEnabled(): boolean | undefined;
  getPriceSettings(deviceId: string): { enabled: boolean } | undefined;
};

const usesSmartPreparation = (
  priceOptimizationEnabled: boolean | undefined, device: ObjectiveDeviceSource,
): boolean => (
  priceOptimizationEnabled === true && isMeteredObjectiveDevice(device) && device.currentTemperature !== undefined
);

export const bindFixedStartPreparation = (reads: TemperaturePolicyReads) => (
  device: ObjectiveDeviceSource,
): boolean => (
  allowsOrdinaryTemperature(reads.getOperatingMode(), reads.getPriceSettings(device.id))
  && !usesSmartPreparation(reads.getPriceOptimizationEnabled(), device)
);

const allowsOrdinaryTemperature = (
  operating: HomeOperatingModeState | null | undefined, priceSetting: { enabled: boolean } | undefined,
): boolean => operating !== null && (operating?.mode !== 'price_only' || priceSetting?.enabled === true);

type PreparationPlanningReads = ModePreparationModeReads & {
  settings: ObjectiveGoalReadSource;
  readDevices(): readonly (ObjectiveDeviceSource & { targets: TargetCapabilitySnapshot[] })[];
  readChain(): ModePreparationChainRead;
  readBudget(): DailyBudgetUiPayload | null;
  getPriceSettings: TemperaturePolicyReads['getPriceSettings'];
  allowsLimiting(deviceId: string): boolean;
};

export const bindModePreparationPlanning = (source: TaskEvaluationSource, reads: PreparationPlanningReads) => {
  const planner = new ModePreparationDevicePlanner(source);
  const readInputs = (
    links: readonly ModePreparationChainLink[], nowMs: number,
  ): ModePreparationPlanningInput | null => {
    const roster = readDeferredObjectiveRoster(reads.settings);
    const operating = source.getOperatingMode();
    if (roster.status === 'unavailable' || operating === null) return null;
    const devices = reads.readDevices();
    const budget = operating.mode === 'price_only' ? null : reads.readBudget();
    const inputs = captureTaskInputs(source, nowMs, devices, roster.settings, budget, operating);
    const snapshot = readTaskEvaluationSnapshot(source.allocationRoster, inputs);
    return {
      snapshot, devices, links, mode: reads.currentMode(), targets: reads.modeTargets(),
      canSetTemperature: (id) => (
        reads.allowsLimiting(id) && allowsOrdinaryTemperature(operating, reads.getPriceSettings(id))
      ),
    };
  };
  return {
    plan: (
      links: readonly ModePreparationChainLink[], nowMs: number, acceptedLegs?: ReadonlyMap<string, ModePreparationLeg>,
    ) => {
      const inputs = readInputs(links, nowMs);
      if (!inputs) return 'unavailable' as const;
      const revision = source.getNativeTaskPriceRevision(inputs.snapshot.priceBasis);
      return planner.plan(inputs, revision, acceptedLegs);
    },
    preview: (
      occurrence: ModePreparationOccurrence,
      nowMs: number,
      blocked: ReadonlySet<string> | 'unavailable',
      accepted: readonly ModePreparationPlanDevice[],
    ) => {
      if (blocked === 'unavailable') return [];
      const links = reads.readChain();
      if (links === 'unavailable') return [];
      const inputs = readInputs(links, nowMs);
      const hidden = new Set([...blocked, ...accepted.map(({ deviceId }) => deviceId)]);
      return inputs ? planner.preview(inputs, occurrence, hidden) : [];
    },
  };
};

type PreparationGoalPlanningReads = Pick<
  PreparationPlanningReads, 'currentMode' | 'modeTargets' | 'allowsLimiting' | 'getPriceSettings'
> & {
  readDevices(): readonly (ObjectiveDeviceSource & {
    targets: TargetCapabilitySnapshot[];
    externalOffHoldActive?: boolean;
  })[];
};

type PreparationGoalPlanningSource = Pick<
  TaskEvaluationSource, 'getOperatingMode' | 'getPriceOptimizationEnabled' | 'getThermalDirection'
  | 'getPowerTracker' | 'resolveDeviceExclusion'
>;

/** The schedule supplies windows and the ordinary device policy supplies eligibility. */
export function bindModePreparationGoalCandidates(
  source: PreparationGoalPlanningSource, reads: PreparationGoalPlanningReads,
): PreparationGoalProducerDeps['project'] {
  return (links, nowMs) => {
    const operating = source.getOperatingMode();
    if (operating === null) return 'unavailable';
    const window = { links, nowMs, mode: reads.currentMode(), targets: reads.modeTargets() };
    const tracker = source.getPowerTracker();
    const priceOptimizationEnabled = source.getPriceOptimizationEnabled();
    return reads.readDevices().flatMap<PreparationGoalCandidate>((device) => {
      const deviceId = device.id;
      if (!supportsPreparation(device, source.getThermalDirection(deviceId)) || !reads.allowsLimiting(deviceId)
        || device.externalOffHoldActive || !allowsOrdinaryTemperature(operating, reads.getPriceSettings(deviceId))
        || source.resolveDeviceExclusion(deviceId) !== null) return [];
      const milestones = resolvePreparationMilestones(deviceId, device.targets, window);
      if (!milestones) return [];
      const { fromC, legs } = milestones;
      const strategy = usesSmartPreparation(priceOptimizationEnabled, device) ? 'smart' : 'fixed_start';
      const hasHeatingRate = strategy === 'smart'
        && readModePreparationHeatingRate(tracker, resolveObjectiveProfileSubject(device)) !== null;
      return legs.map((leg) => {
        const leadMs = strategy === 'smart' ? MODE_PREPARATION_FALLBACK_LEAD_MS
          : resolveModePreparationLeadMs(tracker, device, fromC, leg.targetC, nowMs);
        const startsAtMs = hasHeatingRate ? nowMs : Math.max(nowMs, leg.link.atMs - leadMs);
        return { deviceId, deviceName: device.name, fromC, leg, strategy, startsAtMs };
      });
    });
  };
}

type TemperatureRead = { kind: 'absent' } | { kind: 'observed'; value: { currentTemperature: number } };

export const bindPreparationTemperatureRead = (read: (id: string) => TemperatureRead) => (
  id: string,
): number | undefined => {
  const observed = read(id);
  return observed.kind === 'observed' ? observed.value.currentTemperature : undefined;
};

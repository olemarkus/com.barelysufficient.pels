import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';
import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import { isMeteredObjectiveDevice, type ObjectiveDeviceSource } from '../types';
import type { ModePreparationModeReads } from './modePreparationMilestones';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import type { PreparationGoalCandidate, PreparationGoalProducerDeps } from './modePreparationGoalProducer';
import {
  MODE_PREPARATION_FALLBACK_LEAD_MS, readModePreparationHeatingRate, resolveModePreparationLeadMs,
} from './modePreparationLead';
import { resolvePreparationMilestones, supportsPreparation } from './modePreparationMilestones';

const usesSmartPreparation = (
  priceOptimizationEnabled: boolean | undefined, device: ObjectiveDeviceSource,
): boolean => (
  priceOptimizationEnabled === true && isMeteredObjectiveDevice(device) && device.currentTemperature !== undefined
);

const allowsOrdinaryTemperature = (
  operating: HomeOperatingModeState | null | undefined, priceSetting: { enabled: boolean } | undefined,
): boolean => operating !== null && (operating?.mode !== 'price_only' || priceSetting?.enabled === true);

type PreparationGoalPlanningReads = ModePreparationModeReads & {
  allowsLimiting(deviceId: string): boolean;
  getPriceSettings(deviceId: string): { enabled: boolean } | undefined;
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

type PreparationHoldReads = {
  temporaryTemperatureC(deviceId: string): number | null;
  hasManualTemperatureHold(deviceId: string): boolean;
};

/** A temperature override, then an accepted manual hold, keeps the device off its preparation target. */
export const bindPreparationTemperatureHold = (reads: PreparationHoldReads) => (
  deviceId: string,
): 'override' | 'manual_temperature_hold' | undefined => {
  if (reads.temporaryTemperatureC(deviceId) !== null) return 'override';
  return reads.hasManualTemperatureHold(deviceId) ? 'manual_temperature_hold' : undefined;
};

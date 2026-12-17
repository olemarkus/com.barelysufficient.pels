import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';
import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';
import type {
  ModePreparationChainLink, ModePreparationChainRead, ModePreparationLeg, ModePreparationOccurrence,
} from '../../ports/modePreparation';
import { isMeteredObjectiveDevice, type ObjectiveDeviceSource } from '../types';
import {
  ModePreparationDevicePlanner, type ModePreparationModeReads, type ModePreparationPlanningInput,
} from './modePreparationDevices';
import { readDeferredObjectiveRoster, type ObjectiveSettingsStore } from './objectiveStore';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { captureTaskInputs, readTaskEvaluationSnapshot } from './taskEvaluationSnapshot';

type TemperaturePolicyReads = {
  getOperatingMode(): HomeOperatingModeState | null | undefined;
  getPriceOptimizationEnabled(): boolean | undefined;
  getPriceSettings(deviceId: string): { enabled: boolean } | undefined;
};

export const bindFixedStartPreparation = (reads: TemperaturePolicyReads) => (
  device: ObjectiveDeviceSource,
): boolean => (
  allowsOrdinaryTemperature(reads.getOperatingMode(), reads.getPriceSettings(device.id))
  && (!reads.getPriceOptimizationEnabled() || !isMeteredObjectiveDevice(device)
    || device.currentTemperature === undefined)
);

const allowsOrdinaryTemperature = (
  operating: HomeOperatingModeState | null | undefined, priceSetting: { enabled: boolean } | undefined,
): boolean => operating !== null && (operating?.mode !== 'price_only' || priceSetting?.enabled === true);

type PreparationPlanningReads = ModePreparationModeReads & {
  settings: ObjectiveSettingsStore;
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

type TemperatureRead = { kind: 'absent' } | { kind: 'observed'; value: { currentTemperature: number } };

export const bindPreparationTemperatureRead = (read: (id: string) => TemperatureRead) => (
  id: string,
): number | undefined => {
  const observed = read(id);
  return observed.kind === 'observed' ? observed.value.currentTemperature : undefined;
};

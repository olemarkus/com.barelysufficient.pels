import type { TargetCapabilitySnapshot, ThermalDirection } from '../../../packages/contracts/src/types';
import { isTemperatureControlDevice } from '../../../packages/shared-domain/src/temperatureDeviceKind';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../../packages/shared-domain/src/targetCapabilities';
import type { ObjectiveDeviceSource } from '../types';
import type { ModePreparationChainLink, ModePreparationLeg } from '../../ports/modePreparation';

type ModeTemperatureTargets = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type ModePreparationModeReads = {
  currentMode(): string;
  modeTargets(): ModeTemperatureTargets;
};

export type PreparationMilestoneWindow = {
  links: readonly ModePreparationChainLink[];
  mode: string;
  targets: ModeTemperatureTargets;
  nowMs: number;
};

type PreparationDevice = Pick<ObjectiveDeviceSource, 'deviceType' | 'control' | 'currentTemperature'>;

export function supportsPreparation<T extends PreparationDevice>(
  device: T, direction: ThermalDirection,
): device is T & { currentTemperature: number } {
  return isTemperatureControlDevice(device) && direction === 'heating'
    && device.control.managed && device.control.commandAuthority
    && device.currentTemperature !== undefined;
}

/** Project the trusted mode targets through this device's actual capability grid. */
export function resolvePreparationMilestones(
  deviceId: string, capabilities: TargetCapabilitySnapshot[] | undefined, window: PreparationMilestoneWindow,
) {
  const { mode, links, targets, nowMs } = window;
  const target = getPrimaryTargetCapability(capabilities);
  const current = targets[mode]?.[deviceId];
  if (target === null || current === undefined) return undefined;
  const fromC = normalizeTargetCapabilityValue({ target, value: current });
  let lowest = fromC;
  const legs: ModePreparationLeg[] = [];
  for (const link of links) {
    const value = targets[link.mode]?.[deviceId];
    if (value === undefined) break;
    const targetC = normalizeTargetCapabilityValue({ target, value });
    if (link.prepare && link.atMs > nowMs && targetC > lowest) {
      // eslint-disable-next-line functional/immutable-data -- Private projection accumulator.
      legs.push({ link, targetC, milestoneTargetC: targetC });
    }
    lowest = Math.min(lowest, targetC);
  }
  const [first, ...later] = legs;
  if (!first) return undefined;
  return { target, fromC, legs: [first, ...later] as const };
}

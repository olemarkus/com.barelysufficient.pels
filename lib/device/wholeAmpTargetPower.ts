/**
 * What the charger adapters share whose app takes `target_power` in watts and
 * converts it to the charger's whole amps: the step command and the reading in
 * a car's phase watts, and a saved range in those whole amps from 6 A. Each
 * adapter supplies the watts its app converts one amp to.
 */
import type { DeviceAdapter } from './deviceAdapter';
import { readChargerCurrentA } from './switchedChargerReadings';
import type { TargetPowerConfigWithReachability } from './targetPowerReachability';
import type { HomeyDeviceLike } from '../utils/types';
import { resolveTargetPowerPresetPhaseCount } from '../../packages/shared-domain/src/targetPowerStepping';

const MIN_CURRENT_A = 6;
const PHASE_VOLTAGE = 230;

/** The watts the app converts one amp to, or none when the device does not say. */
export type WattsPerAmp = (device: HomeyDeviceLike) => number | undefined;

/**
 * The step command in the charger's watts, and a reading in an EV preset's
 * phase watts. Homey can keep the rounded watt command until the next vendor
 * poll, so that exact encoding of a whole amp reads as the amp it was.
 */
export function wholeAmpTargetPower(
  wattsPerAmp: WattsPerAmp,
): Pick<DeviceAdapter, 'targetPowerReading' | 'stepCommand'> {
  return {
    targetPowerReading: (device, config, value) => {
      const phases = resolveTargetPowerPresetPhaseCount(config.preset);
      const gridW = wattsPerAmp(device);
      if (!phases || gridW === undefined) return value;
      const wholeAmps = readChargerCurrentA(Math.round(value / gridW));
      const amps = wholeAmps !== undefined && value === Math.round(wholeAmps * gridW) ? wholeAmps : value / gridW;
      return Math.round(amps * PHASE_VOLTAGE * phases);
    },
    stepCommand: (device, step, command) => {
      const gridW = wattsPerAmp(device);
      return command.capabilityId === 'target_power' && step.planningCurrentA !== undefined && gridW !== undefined
        ? { ...command, value: Math.round(step.planningCurrentA * gridW) } : command;
    },
  };
}

/** A saved continuous range in whole amps of `gridW` watts, from 6 A up to `max`. */
export function wholeAmpTargetPowerRange(
  config: TargetPowerConfigWithReachability, gridW: number, max: number | undefined,
): TargetPowerConfigWithReachability {
  const minimumA = Math.max(MIN_CURRENT_A, Math.ceil((config.excludeMax ?? 0) / gridW));
  return { ...config, min: 0, max, step: gridW, excludeMin: 0, excludeMax: minimumA * gridW };
}

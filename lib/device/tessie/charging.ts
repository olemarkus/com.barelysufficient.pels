import type { TargetPowerSteppedLoadConfig } from '../../../packages/contracts/src/types';
import { resolveTargetPowerPresetPhaseCount } from '../../../packages/shared-domain/src/targetPowerStepping';
import { ACKNOWLEDGED_CURRENT_CAPABILITY_ID, type DeviceEvOverlay } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import type { TargetPowerConfigWithReachability } from '../targetPowerReachability';
import { wholeAmpTargetPowerRange } from '../wholeAmpTargetPower';
import { resolveEvTargetPowerExactStep } from '../targetPowerReachability';
import { resolveTargetPowerObservationProfile } from '../targetPowerObservationProfile';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../../utils/types';

export const TESSIE_SWITCH = 'charging_control';
export const TESSIE_CURRENT = 'charging_amps';
export const TESSIE_POWER = 'charger_power';
export const TESSIE_STATE = 'charging_status';

/** The plug state a Tesla charging state reports; null where it reports none (NoPower or unknown). */
export const resolveTessiePlugState = (value: unknown): string | null => {
  switch (value) {
    case 'Disconnected': return 'plugged_out';
    case 'Charging': return 'plugged_in_charging';
    case 'Starting': case 'Stopped': return 'plugged_in_paused';
    case 'Complete': return 'plugged_in_finished';
    default: return null;
  }
};

export const isTessieChargingPower = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 400
);

export const tessieChargingRules = {
  [TESSIE_SWITCH]: 'boolean',
  [TESSIE_CURRENT]: (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0,
  [TESSIE_POWER]: isTessieChargingPower,
  [TESSIE_STATE]: (value: unknown) => typeof value === 'string'
    && ['Disconnected', 'Starting', 'Charging', 'Stopped', 'Complete', 'NoPower'].includes(value),
  shift_state: 'string',
  vehicle_state_status: 'string',
} as const;

export function tessieMaximumCurrent(device: HomeyDeviceLike): number | undefined {
  const max = device.capabilitiesObj[TESSIE_CURRENT]?.max;
  return typeof max === 'number' && Number.isInteger(max) && max >= 6 ? Math.min(max, 32) : undefined;
}

export function hasTessieCurrent(device: HomeyDeviceLike): boolean {
  return device.capabilities.includes(TESSIE_CURRENT) && device.capabilitiesObj[TESSIE_CURRENT]?.setable === true;
}

export function hasTessieChargingSurface(device: HomeyDeviceLike): boolean {
  const hasPower = device.capabilitiesObj[TESSIE_POWER] !== undefined || device.capabilities.includes(TESSIE_POWER)
    || device.withheldCapabilityIds?.includes(TESSIE_POWER) === true;
  return hasTessieCurrent(device) && hasPower && device.capabilitiesObj[TESSIE_SWITCH]?.setable === true;
}

export function configureTessieTargetPower(
  device: HomeyDeviceLike, config: TargetPowerConfigWithReachability,
): TargetPowerConfigWithReachability {
  const phases = resolveTargetPowerPresetPhaseCount(config.preset);
  const ceiling = tessieMaximumCurrent(device);
  if (!phases || ceiling === undefined) return { ...config, enabled: false };
  const wattsPerAmp = phases * 230;
  return wholeAmpTargetPowerRange(config, wattsPerAmp, Math.min(config.max ?? Infinity, ceiling * wattsPerAmp));
}

/**
 * Tessie reports requested amps and measured power, with no measured amps.
 * At a verified stop, a reported limit can prepare a start. While charging,
 * the requested amps alone never settle a change in draw.
 */
export function tessieCurrentObservations(values: HomeyDeviceLike['capabilitiesObj']): DeviceCapabilityMap {
  const current = values[TESSIE_CURRENT];
  const power = values[TESSIE_POWER];
  const state = values[TESSIE_STATE];
  if (typeof current?.value !== 'number' || toCapabilityTimestampMs(current.lastUpdated) === undefined) return {};
  const stopped = state?.value === 'Stopped' && values[TESSIE_SWITCH]?.value === false && power?.value === 0;
  return {
    [ACKNOWLEDGED_CURRENT_CAPABILITY_ID]: { ...current, setable: false },
    ...(stopped ? { available_installation_current: { ...current, setable: false } } : {}),
  };
}

function readDatedNumber(entry: DeviceCapabilityMap[string] | undefined) {
  const atMs = toCapabilityTimestampMs(entry?.lastUpdated);
  return typeof entry?.value === 'number' && atMs !== undefined && atMs <= Date.now()
    ? { value: entry.value, atMs } : undefined;
}

/**
 * The vehicle reports its limit independently of power. Only a fresh draw
 * within that limit lets the running limit count as a reported step.
 */
export function tessieRunningCurrent(
  values: HomeyDeviceLike['capabilitiesObj'], config: TargetPowerSteppedLoadConfig | undefined,
): { amps: number; watts: number; observedAtMs: number } | undefined {
  const phaseCount = resolveTargetPowerPresetPhaseCount(config?.preset);
  const current = readDatedNumber(values[TESSIE_CURRENT]);
  const power = readDatedNumber(values[TESSIE_POWER]);
  if (!phaseCount || !current || !power || power.atMs < current.atMs || power.value <= 0
    || values[TESSIE_STATE]?.value !== 'Charging' || values[TESSIE_SWITCH]?.value !== true) return undefined;
  const watts = current.value * phaseCount * 230;
  return power.value * 1000 <= watts ? { amps: current.value, watts, observedAtMs: power.atMs } : undefined;
}

export function projectTessieRunningStep(
  snapshot: TransportDeviceSnapshot, device: HomeyDeviceLike,
): TransportDeviceSnapshot {
  const { steppedLoadProfile, targetPowerConfig } = snapshot;
  const observed = tessieRunningCurrent(device.capabilitiesObj, targetPowerConfig);
  if (!observed || !targetPowerConfig || !steppedLoadProfile) return snapshot;
  const step = resolveEvTargetPowerExactStep(targetPowerConfig, observed.watts);
  if (!step) return snapshot;
  return {
    ...snapshot,
    steppedLoadProfile: resolveTargetPowerObservationProfile(targetPowerConfig, steppedLoadProfile, step),
    reportedStepId: step.id, reportedStepPowerW: observed.watts, reportedStepObservedAtMs: observed.observedAtMs,
  };
}

export function tessieChargingObservations(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const power = values[TESSIE_POWER];
  const binary = values[TESSIE_SWITCH];
  const plug = values.ev_charging_state;
  return {
    ...values,
    ...tessieCurrentObservations(values),
    ...(typeof power?.value === 'number' ? { measure_power: { ...power, value: power.value * 1000 } } : {}),
    ...(typeof binary?.value === 'boolean' && binary.setable === true ? { evcharger_charging: binary } : {}),
    ...(plug ? { evcharger_charging_state: plug } : {}),
  };
}

export function tessieChargingOverlay(
  device: HomeyDeviceLike, capabilities: string[], capabilityObj: DeviceCapabilityMap,
): DeviceEvOverlay {
  if (!hasTessieChargingSurface(device)) return { kind: 'standard', capabilities, capabilityObj };
  const values = tessieChargingObservations(capabilityObj);
  const derived = ['evcharger_charging', 'evcharger_charging_state', 'measure_power']
    .filter((id) => values[id] !== undefined);
  return {
    kind: 'adapted',
    capabilities: [...new Set([...capabilities, ...derived])],
    capabilityObj: values,
    controlAdapter: { activationEnabled: true, activationOrder: 'current_before_start',
      binaryAxis: 'charging_activity', activityOffEvidence: 'other' },
    binaryTarget: { kind: 'capability', writeCapabilityId: TESSIE_SWITCH,
      observationCapabilityId: 'evcharger_charging' },
  };
}

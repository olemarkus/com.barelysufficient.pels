/**
 * The official Peblar app (`com.peblar`, `business`, `home` and `home_plus`
 * drivers) at the SDK seam. See `notes/native-wiring/peblar.md`.
 *
 * `evcharger_limit_current` is the charger's stored charge limit, in whole
 * amps from 6 A up to the maximum the app declares on the capability, and the
 * app's poll reads it back. PELS steps the charging current through it.
 * `evcharger_charging = false` pauses the charger and `true` resumes it at its
 * last charge limit, and the app reads the switch from that live limit, so the
 * switch is the canonical one. The stored limit survives a pause, so the
 * planned current goes out before the switch.
 */
import type { DeviceAdapter, DeviceEvOverlay, DeviceReadRules } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import type { DeviceCapabilityMap } from '../managerControl';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import {
  readChargerCurrentA, withInstallationCurrentReading, withInstallationCurrentReport,
} from '../switchedChargerReadings';
import type { TargetPowerConfigWithReachability } from '../targetPowerReachability';
import { resolveTargetPowerPresetPhaseCount } from '../../../packages/shared-domain/src/targetPowerStepping';

const DRIVER_PREFIXES = ['homey:app:com.peblar:', 'com.peblar:'];
const CURRENT_CAPABILITY = 'evcharger_limit_current';
const CURRENT_FLOW_CARD_ID = 'set_evcharger_limit_current';
const MIN_CURRENT_A = 6;
const PHASE_VOLTAGE = 230;

function isOfficialPeblarCharger(device: HomeyDeviceLike): boolean {
  const driverId = device.driverId.trim().toLowerCase();
  return DRIVER_PREFIXES.some((prefix) => driverId.startsWith(prefix));
}

/** The stored limit as the charger's current reading, dated by the limit. */
function withCurrentReading(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const current = values[CURRENT_CAPABILITY];
  const currentA = readChargerCurrentA(current?.value);
  return withInstallationCurrentReading(values,
    currentA === undefined ? undefined : { currentA, lastUpdated: current?.lastUpdated });
}

function overlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!isOfficialPeblarCharger(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  return {
    kind: 'adapted', capabilities, capabilityObj: withCurrentReading(values),
    controlAdapter: { kind: 'capability_adapter', activationRequired: false, activationEnabled: true,
      activationOrder: 'current_before_start' },
    binaryTarget: { kind: 'canonical' },
  };
}

/** The EV preset's range, no higher than the maximum the app declares on the charge limit. */
function configureTargetPower(
  device: HomeyDeviceLike, config: TargetPowerConfigWithReachability,
): TargetPowerConfigWithReachability {
  const phases = resolveTargetPowerPresetPhaseCount(config.preset);
  const declared = device.capabilitiesObj[CURRENT_CAPABILITY]?.max;
  if (config.enabled === false || !phases || typeof declared !== 'number' || !Number.isFinite(declared)
    || declared < MIN_CURRENT_A) return config;
  const declaredMaxW = Math.floor(declared) * phases * PHASE_VOLTAGE;
  return { ...config, max: Math.min(config.max ?? declaredMaxW, declaredMaxW) };
}

export const peblarOfficialAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isOfficialPeblarCharger,
  matchesCapabilities: (capabilities) => capabilities.includes('evcharger_charging')
    && capabilities.includes(CURRENT_CAPABILITY) && capabilities.includes('evcharger_limit_current_source'),
  overlay,
  configureTargetPower: (device, config) => (
    isOfficialPeblarCharger(device) ? configureTargetPower(device, config) : config),
  observation: (device) => {
    const values = standardDeviceAdapter.observation(device);
    return isOfficialPeblarCharger(device) ? withCurrentReading(values) : values;
  },
  normalize: whileBuiltInControlEnabled((_snapshot, capabilityId, value) => withInstallationCurrentReport(
    { capabilityId, value }, capabilityId === CURRENT_CAPABILITY ? readChargerCurrentA(value) : undefined)),
  readRules: (device): DeviceReadRules => (isOfficialPeblarCharger(device)
    ? { [CURRENT_CAPABILITY]: (value) => readChargerCurrentA(value) !== undefined } : {}),
  currentBindings: (device) => isOfficialPeblarCharger(device) && device.capabilities.includes(CURRENT_CAPABILITY)
    ? [{
      deviceId: device.id,
      current: { kind: 'capability', capabilityId: CURRENT_CAPABILITY,
        writable: device.capabilitiesObj[CURRENT_CAPABILITY]?.setable === true },
      appUri: 'homey:app:com.peblar',
      actionId: CURRENT_FLOW_CARD_ID,
      scope: { kind: 'charger' },
      sharesInstallation: () => false,
      supportsAppAction: false,
      currentArguments: (currentA) => ({ limit: currentA }),
    }] : [],
};

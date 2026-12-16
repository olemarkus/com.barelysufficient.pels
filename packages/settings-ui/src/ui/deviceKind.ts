import { isEvTargetPowerPreset } from '../../../shared-domain/src/evTargetPowerConfig.ts';
import {
  getEffectiveControlModel,
  getEffectiveTargetPowerConfig,
  getStoredDeviceControlProfile,
  hasEvTargetPowerPreset,
  isAutomaticPowerControlActive,
} from './deviceControlProfiles.ts';
import {
  supportsTemperatureDevice,
  type SettingsUiDeviceDetailItem,
} from './deviceUtils.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';

// The device-detail surface composes per-kind: which sections exist and in what
// order is decided once, here, instead of each section module re-deriving its
// own flavour of "is this an EV charger". Row-level gating (can this row show
// for this device) stays with the capability predicates in deviceUtils.ts and
// deviceControlProfiles.ts — the kind decides the page, not every row.
export type DeviceDetailKind = 'battery' | 'ev_charger' | 'temperature' | 'stepped' | 'binary';

export type DeviceDetailControlMode =
  | 'default'
  | 'stepped_load'
  | 'continuous'
  | 'ev_charger_1_phase'
  | 'ev_charger_3_phase';

export const isEvChargerDevice = (device: SettingsUiDeviceDetailItem | null | undefined): boolean => (
  device?.isEvCharger === true
);

export const hasEvChargingControl = (device: SettingsUiDeviceDetailItem | null | undefined): boolean => (
  device?.isEvCharger === true && device.binaryControllable
);

export const isNativeEvWiringActive = (device: SettingsUiDeviceDetailItem | null | undefined): boolean => (
  (!device?.automaticPowerControl || isAutomaticPowerControlActive(device))
  && device?.controlAdapter?.kind === 'capability_adapter'
  && device.controlAdapter.activationEnabled === true
  && device.isEvCharger
);

export { hasEvTargetPowerPreset };

export const canUseEvTargetPowerPreset = (device: SettingsUiDeviceDetailItem | null | undefined): boolean => (
  !isAutomaticPowerControlActive(device)
  && (isEvChargerDevice(device) || hasEvTargetPowerPreset(device))
);

export function resolveDeviceDetailControlMode(device: SettingsUiDeviceDetailItem): DeviceDetailControlMode {
  if (isAutomaticPowerControlActive(device)) return 'stepped_load';
  const targetPowerConfig = getEffectiveTargetPowerConfig(device);
  if (targetPowerConfig?.enabled !== false) {
    if (isEvTargetPowerPreset(targetPowerConfig?.preset)) return targetPowerConfig.preset;
    if (targetPowerConfig) return isNativeEvWiringActive(device) ? 'default' : 'continuous';
  }
  if (getEffectiveControlModel(device) === 'stepped_load') return 'stepped_load';
  return 'default';
}

export function resolveSelectedDeviceDetailControlMode(device: SettingsUiDeviceDetailItem): DeviceDetailControlMode {
  const effective = resolveDeviceDetailControlMode(device);
  if (effective !== 'default') return effective;
  return device.pendingSteppedLoad || getStoredDeviceControlProfile(device.id) ? 'stepped_load' : 'default';
}

export const isSteppedLoadControlModel = (device: SettingsUiDeviceDetailItem | null): boolean => (
  Boolean(device && resolveDeviceDetailControlMode(device) === 'stepped_load')
);

/** Whether the charger's effective control model can lower its charging level. */
export const evLowersChargingLevelFirst = (device: SettingsUiDeviceDetailItem): boolean => (
  hasEvTargetPowerPreset(device) || isSteppedLoadControlModel(device)
);

// Kind precedence: a home battery is its own page (no load sections at all).
// An EV charger stays an EV charger even when its preset is
// cleared (`isEvCharger`), or when only its preset marks it as one.
// Temperature beats stepped: a thermostat given a stepped control model still
// composes as a temperature page that happens to show the step editor.
export const resolveDeviceDetailKind = (
  device: SettingsUiDeviceDetailItem | null | undefined,
): DeviceDetailKind => {
  if (!device) return 'binary';
  if (isHomeBatteryClassKey(device.deviceClass)) return 'battery';
  if (isEvChargerDevice(device) || hasEvTargetPowerPreset(device)) return 'ev_charger';
  if (supportsTemperatureDevice(device)) return 'temperature';
  if (isSteppedLoadControlModel(device)) return 'stepped';
  return 'binary';
};

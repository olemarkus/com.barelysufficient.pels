import { ignoredDeviceJournal } from './deviceJournalStub';
import { DeviceControlSettings } from '../../lib/device/deviceControlSettings';
import type { DeviceTargetPowerConfigsWithReachability } from '../../lib/device/targetPowerReachability';
import type { DeviceStartPolicy } from '../../packages/shared-domain/src/settings/deviceStartPolicy';
import type { DevicePhaseConnection } from '../../packages/shared-domain/src/settings/devicePhaseConnections';
import type { DevicePowerControlModes, EvChargeTargetSettings } from '../../packages/contracts/src/types';
import {
  CONTROLLABLE_DEVICES,
  DEVICE_PHASE_CONNECTIONS,
  DEVICE_START_POLICIES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_POWER_CONTROL_MODES,
  DEVICE_TARGET_POWER_REACHABILITY,
  EV_CHARGE_TARGET_SETTINGS,
  MANAGED_DEVICES,
  LAST_RESORT_DEVICES,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { TimerRegistry } from '../../lib/utils/timerRegistry';

type DeviceControlSettingsFixture = {
  controllableDevices?: Record<string, boolean>;
  managedDevices?: Record<string, boolean>;
  lastResortDevices?: Record<string, number>;
  deviceStartPolicies?: Record<string, DeviceStartPolicy>;
  phaseConnections?: Record<string, DevicePhaseConnection>;
  deviceTargetPowerConfigs?: DeviceTargetPowerConfigsWithReachability;
  devicePowerControlModes?: DevicePowerControlModes;
  evChargeTargets?: EvChargeTargetSettings;
};

/**
 * A {@link DeviceControlSettings} that has read these maps through its real
 * settings reader, over an in-memory store of its own. The temperature-command
 * policy resolves to "nothing disabled", the state a running app reaches.
 */
export const deviceControlSettingsFixture = (maps: DeviceControlSettingsFixture = {}): DeviceControlSettings => {
  const values = new Map<string, unknown>([[TEMPERATURE_CONTROL_DISABLED_DEVICES, {}]]);
  if (maps.controllableDevices) values.set(CONTROLLABLE_DEVICES, maps.controllableDevices);
  if (maps.managedDevices) values.set(MANAGED_DEVICES, maps.managedDevices);
  if (maps.lastResortDevices) values.set(LAST_RESORT_DEVICES, maps.lastResortDevices);
  if (maps.deviceStartPolicies) values.set(DEVICE_START_POLICIES, maps.deviceStartPolicies);
  if (maps.phaseConnections) values.set(DEVICE_PHASE_CONNECTIONS, maps.phaseConnections);
  if (maps.devicePowerControlModes) values.set(DEVICE_POWER_CONTROL_MODES, maps.devicePowerControlModes);
  if (maps.evChargeTargets) values.set(EV_CHARGE_TARGET_SETTINGS, maps.evChargeTargets);
  if (maps.deviceTargetPowerConfigs) {
    // Stored as the settings UI and the probe store them: the candidate configs
    // and the runtime-owned reachability under their own keys.
    const entries = Object.entries(maps.deviceTargetPowerConfigs);
    values.set(DEVICE_TARGET_POWER_CONFIGS, Object.fromEntries(
      entries.map(([deviceId, { reachability: _reachability, ...config }]) => [deviceId, config]),
    ));
    values.set(DEVICE_TARGET_POWER_REACHABILITY, Object.fromEntries(
      entries.flatMap(([deviceId, { reachability }]) => (reachability ? [[deviceId, reachability]] : [])),
    ));
  }
  const settings = new DeviceControlSettings({
    get: (key) => values.get(key) ?? null,
    getKeys: () => [...values.keys()],
  }, ignoredDeviceJournal, new TimerRegistry(), () => false);
  settings.reload();
  return settings;
};

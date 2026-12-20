import type { HomeyDeviceLike } from '../../utils/types';
import { withCurrentActionHold } from '../chargingCurrentProjection';
import type { DeviceAdapter, DeviceAdapterSession } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';

const DRIVERS = new Set(['halo', 'luna', 'dawn', 'aura'].map((id) => `homey:app:com.chargeamps.halo:${id}`));
const AURA = 'homey:app:com.chargeamps.halo:aura';
const MAX_PHASE_VOLTAGE_V = 253;

/** The app shares a target across the accessible outlets and offers at least
 * 6 A on each charging phase. The number of phases and cars can change during
 * a session, so use the floor for all accessible outlets on three phases. */
function minimumPowerW(device: HomeyDeviceLike): number {
  const port = device.settings.portAccess;
  const outlets = device.driverId === AURA && port !== 'port1' && port !== 'port2' ? 2 : 1;
  return outlets * 6 * 3 * MAX_PHASE_VOLTAGE_V;
}

function wattRange(device: HomeyDeviceLike) {
  const target = device.capabilitiesObj.target_power;
  const max = target?.max;
  const step = target?.step;
  if (target?.setable !== true || (target.min !== undefined && target.min !== 0)
      || typeof max !== 'number' || !Number.isFinite(max) || max <= 0
      || typeof step !== 'number' || !Number.isFinite(step) || step <= 0) return undefined;
  const declaredFloor = typeof target.excludeMax === 'number' && Number.isFinite(target.excludeMax)
    ? target.excludeMax : 0;
  return { min: 0, max, step, excludeMax: Math.max(declaredFloor, minimumPowerW(device)) };
}

function hasNativeWattProfile(snapshot: TransportDeviceSnapshot): boolean {
  return snapshot.automaticPowerControl !== undefined && snapshot.steppedLoadProfile !== undefined
    && snapshot.manualFlowSteppedLoad !== true;
}

const switchWrite: DeviceAdapter['switchWrite'] = (snapshot, request) => {
  if (request.value === true && !hasNativeWattProfile(snapshot)) {
    throw new Error('Charge Amps needs a usable charging power range before it can start.');
  }
  return standardDeviceAdapter.switchWrite(snapshot, request);
};

const matches = (device: HomeyDeviceLike): boolean => DRIVERS.has(device.driverId);

function createSession(home: Parameters<DeviceAdapter['createSession']>[0]): DeviceAdapterSession {
  const chargers = new Set<string>();
  return {
    ...standardDeviceAdapter.createSession(home),
    observeDevice: (device) => { if (matches(device)) chargers.add(device.id); },
    retainDevices: (devices, inventory) => {
      if (inventory !== 'complete') return;
      const present = new Set(devices.filter(matches).map((device) => device.id));
      for (const id of chargers) if (!present.has(id)) chargers.delete(id);
    },
    controls: (snapshot) => chargers.has(snapshot.id),
    project: (snapshot) => {
      if (!snapshot.controlAdapter) return snapshot;
      const { unavailableStatus: _previous, ...controlAdapter } = snapshot.controlAdapter;
      return withCurrentActionHold(
        { ...snapshot, controlAdapter },
        hasNativeWattProfile(snapshot) ? undefined : 'Waiting for the Charge Amps power range',
      );
    },
  };
}

export const chargeAmpsAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches,
  projectRead: (device) => {
    const { onoff: _onoff, ...capabilitiesObj } = device.capabilitiesObj;
    return [{ ...device, selectedBinarySwitch: undefined,
      capabilities: device.capabilities.filter((id) => id !== 'onoff'), capabilitiesObj }];
  },
  overlay: (device, capabilities, values) => {
    const range = wattRange(device);
    return {
      kind: 'adapted',
      capabilities,
      capabilityObj: values.target_power ? {
        ...values, target_power: { ...values.target_power, ...range, step: range?.step },
      } : values,
      controlAdapter: { activationEnabled: true, activationAvailable: false, activationOrder: 'current_before_start' },
      binaryTarget: { kind: 'canonical' },
    };
  },
  // These devices take watts directly, including when a manual setup was saved.
  configureTargetPower: (device, config) => {
    const range = wattRange(device);
    if (!range) return { enabled: false };
    return {
      ...range,
      enabled: config.enabled,
      max: Math.min(config.max ?? range.max, range.max),
      excludeMax: Math.max(config.excludeMax ?? 0, range.excludeMax),
    };
  },
  switchWrite,
  recoverSwitchWrite: (snapshot, _raw, request) => switchWrite(snapshot, request),
  createSession,
};

import type {
  DevicePowerSetupEntry, DevicePowerSetupRead, DevicePowerSetupSocket, DeviceWaitingForValue, MissingControlValue,
} from '../../../packages/contracts/src/settingsUi/devices';
import type { HomeyDeviceLike } from '../../utils/types';
import { hasObservedMeasuredPower, normalizeMeasuredPowerKw }
  from '../../../packages/shared-domain/src/measuredPowerObservedState';
import type { DeviceControlSettings } from '../deviceControlSettings';
import { readMeasurePowerCapability } from '../measuredPowerReader';
import { toCapabilityTimestampMs } from '../managerControl';
import { isHomeBatteryDevice, isSolarPanelDevice, readHomeyEnergyDeviceWatts } from '../managerEnergy';
import { getHomeyEnergyEstimateWatts } from '../devicePowerEstimate';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import { isControllableDeviceClass, resolveDeviceClassKey, resolveZoneId } from './managerHelpers';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import {
  availableBinarySwitches, hasAcceptedBinarySwitch, hasOrdinaryLoadSwitch, type BinarySwitchBindings,
} from './binarySwitchBinding';

type PowerSourceRead = { kind: 'device' }
  | {
    kind: 'external';
    socket: NonNullable<TransportDeviceSnapshot['externalPowerSocket']>;
    capability?: HomeyDeviceLike['capabilitiesObj']['measure_power'];
  };

export type PowerSourceHome = (deviceId: string, zoneId: string | null) => string | undefined;

/**
 * The device inventory the association reads: the last accepted raw devices,
 * their snapshots and switch bindings, kept by `TransportSnapshotStore`.
 */
type PowerSourceInventory = {
  readonly binarySwitches: BinarySwitchBindings;
  readonly getLastAcceptedRawDevice: (deviceId: string) => HomeyDeviceLike | undefined;
  getLastAcceptedRawDevicesById(): ReadonlyMap<string, HomeyDeviceLike>;
  getSnapshotByDeviceId(deviceId: string): TransportDeviceSnapshot | undefined;
};

const supportsSocketPower = (device: HomeyDeviceLike): boolean => (
  device.class === 'socket' && !isHomeBatteryDevice(device) && !isSolarPanelDevice(device)
  && device.capabilities.includes('measure_power')
);

export const hasGenericSetupControls = (device: HomeyDeviceLike): boolean => {
  if (isHomeBatteryDevice(device) || isSolarPanelDevice(device)) return false;
  const integration = getDeviceAdapter(device);
  if (integration.identity(device).class === 'evcharger' || integration.nativeCurrentControls.length > 0) return false;
  // An appliance's switch is its machine power, never a load switch: its program is the appliance owner's.
  if (integration.applianceBinding(device).kind === 'appliance') return false;
  // Apply only to generic controls, keeping special devices under their owners.
  const caps = device.capabilities;
  return caps.includes('onoff') || (caps.includes('target_temperature') && caps.includes('measure_temperature'))
    || availableBinarySwitches(device).length > 0
    || device.selectedBinarySwitch !== undefined;
};

function readSocketPowerCapability(source: HomeyDeviceLike): HomeyDeviceLike['capabilitiesObj']['measure_power'] {
  return source.available ? source.capabilitiesObj.measure_power : undefined;
}

function readSocketPowerW(source: HomeyDeviceLike): number | undefined {
  const watts = readSocketPowerCapability(source)?.value;
  return typeof watts === 'number' && normalizeMeasuredPowerKw(watts / 1000) !== null ? Math.round(watts) : undefined;
}

const isPowerCapability = (id: string): boolean => id === 'measure_power' || id === 'meter_power';

/** Give the normal device parser a single, selected power capability. */
export function withExternalPowerCapability(
  device: HomeyDeviceLike,
  power: PowerSourceRead | undefined,
): HomeyDeviceLike {
  if (power?.kind !== 'external') return device;
  const capabilities = device.capabilities.filter((id) => !isPowerCapability(id));
  const { measure_power: _measurePower, meter_power: _meterPower, ...capabilitiesObj } = device.capabilitiesObj;
  return {
    ...device,
    capabilities: power.capability ? [...capabilities, 'measure_power'] : capabilities,
    capabilitiesObj: power.capability ? { ...capabilitiesObj, measure_power: power.capability } : capabilitiesObj,
  };
}

/** Setup can inspect accepted inventory even for a device outside the runtime roster. */
function hasUsableDevicePower(
  device: HomeyDeviceLike, snapshot: TransportDeviceSnapshot | undefined, usesExternalPower: boolean,
): boolean {
  if (snapshot) return hasObservedMeasuredPower(snapshot);
  const reading = readMeasurePowerCapability(device.capabilities, device.capabilitiesObj);
  const watts = reading?.watts ?? (usesExternalPower ? null : readHomeyEnergyDeviceWatts(device));
  return watts !== null && normalizeMeasuredPowerKw(watts / 1000) !== null;
}

/** The device's own reading, before any socket replaces it, or else what Homey Energy says it draws. */
function ownPowerReading(device: HomeyDeviceLike): Pick<DevicePowerSetupEntry, 'ownPowerW' | 'homeyEnergyW'> {
  const reading = readMeasurePowerCapability(device.capabilities, device.capabilitiesObj);
  if (reading !== undefined && normalizeMeasuredPowerKw(reading.watts / 1000) !== null) {
    return { ownPowerW: Math.round(reading.watts) };
  }
  const homeyEnergyW = getHomeyEnergyEstimateWatts(device);
  return homeyEnergyW === null ? {} : { homeyEnergyW: Math.round(homeyEnergyW) };
}

const hasOwnSourceIdentity = (device: HomeyDeviceLike): boolean => (
  getDeviceAdapter(device).sourceDeviceId(device) === device.id
);

const TEMPERATURE_CONTROL_VALUES: readonly (readonly [string, MissingControlValue])[] = [
  ['target_temperature', 'target_temperature'], ['measure_temperature', 'temperature'],
  ['thermostat_mode', 'thermostat_mode'],
];

/** The control readings the device-read contract withheld from a device of this class. */
function missingControlValues(device: HomeyDeviceLike, deviceClass: string): MissingControlValue[] {
  const withheld = device.withheldCapabilityIds ?? [];
  if (deviceClass === 'evcharger') return withheld.includes('evcharger_charging') ? ['charging'] : [];
  const switchId = device.selectedBinarySwitch?.id ?? 'onoff';
  return [
    ...(withheld.includes(switchId) ? ['on_off' as const] : []),
    ...TEMPERATURE_CONTROL_VALUES.flatMap(([id, value]) => (withheld.includes(id) ? [value] : [])),
  ];
}

const METER_SOCKET_CAPABILITIES = ['measure_power', 'onoff'] as const;

/** Owns the association between an admitted device and its metering-only socket. */
export class ExternalDevicePower {
  private readonly realtimeSocketUpdates = new Map<string, number>();

  constructor(
    private readonly settings: Pick<
      DeviceControlSettings, 'devicePowerSources' | 'managedDevices' | 'isMainFusePhaseMeter'
    > & Partial<Pick<DeviceControlSettings, 'isMeteringSocketReserved' | 'lastResortDevices'>>,
    private readonly inventory: PowerSourceInventory,
    private readonly resolveHome: PowerSourceHome,
  ) {}

  targetForSocket(sourceId: string): string | undefined {
    return Object.entries(this.settings.devicePowerSources).find(([, id]) => id === sourceId)?.[0];
  }

  sourcesForTargets(deviceIds: Iterable<string>): string[] {
    return Array.from(deviceIds).flatMap((id) => {
      const socket = this.sourceForDevice(id);
      return socket ? [socket] : [];
    });
  }

  noteRealtimeSocketUpdate(socketId: string, receivedAtMs: number): void {
    if (this.targetForSocket(socketId)) this.realtimeSocketUpdates.set(socketId, receivedAtMs);
  }

  mergeSocketRefreshRead(source: HomeyDeviceLike, fetchStartedAtMs: number): HomeyDeviceLike {
    if (!this.targetForSocket(source.id)) return source;
    const accepted = this.inventory.getLastAcceptedRawDevice(source.id);
    if (!accepted) return source;
    if ((this.realtimeSocketUpdates.get(source.id) ?? 0) > fetchStartedAtMs) return accepted;
    const newer = METER_SOCKET_CAPABILITIES.flatMap((id) => {
      if (!source.capabilities.includes(id)) return [];
      const existing = accepted.capabilitiesObj[id];
      const existingAt = toCapabilityTimestampMs(existing?.lastUpdated);
      const incomingAt = toCapabilityTimestampMs(source.capabilitiesObj[id]?.lastUpdated);
      return existing && existingAt !== undefined && incomingAt !== undefined && existingAt > incomingAt
        ? [[id, existing] as const] : [];
    });
    if (newer.length === 0) return source;
    return { ...source, capabilitiesObj: { ...source.capabilitiesObj, ...Object.fromEntries(newer) } };
  }

  setupSelected(deviceId: string): boolean {
    return Object.hasOwn(this.settings.devicePowerSources, deviceId);
  }

  sourceForDevice(deviceId: string): string | undefined {
    return this.setupSelected(deviceId) ? this.settings.devicePowerSources[deviceId] ?? undefined : undefined;
  }

  private readonly resolveEligibleHome: PowerSourceHome = (id, zone) => (
    this.settings.isMainFusePhaseMeter(id) ? undefined : this.resolveHome(id, zone)
  );

  classifySource(
    target: HomeyDeviceLike,
    source: HomeyDeviceLike,
    resolveHome = this.resolveEligibleHome,
  ): boolean {
    return this.settings.managedDevices[source.id] !== true && this.matchesSource(target, source, resolveHome);
  }

  private matchesSource(target: HomeyDeviceLike, source: HomeyDeviceLike, resolveHome: PowerSourceHome): boolean {
    if (source.id === target.id || !hasGenericSetupControls(target) || !supportsSocketPower(source)) return false;
    if (!hasOwnSourceIdentity(target) || !hasOwnSourceIdentity(source)) return false;
    const home = resolveHome(target.id, resolveZoneId(target) ?? null);
    return home !== undefined && resolveHome(source.id, resolveZoneId(source) ?? null) === home;
  }

  read(
    target: HomeyDeviceLike,
    lookup = this.inventory.getLastAcceptedRawDevice,
  ): PowerSourceRead {
    const sourceId = this.sourceForDevice(target.id);
    if (!sourceId) return { kind: 'device' };
    const source = lookup(sourceId);
    const eligible = source && this.classifySource(target, source) ? source : undefined;
    return {
      kind: 'external',
      socket: eligible
        ? { kind: 'eligible', id: sourceId, name: eligible.name }
        : { kind: 'unavailable', id: sourceId },
      capability: eligible ? readSocketPowerCapability(eligible) : undefined,
    };
  }

  allowsWrite(deviceId: string): boolean {
    return !this.targetForSocket(deviceId) && this.settings.isMeteringSocketReserved?.(deviceId) !== true;
  }

  assertAllowsWrite(deviceId: string): void {
    if (this.allowsWrite(deviceId)) return;
    throw new Error('Device control is unavailable for the configured power source.');
  }

  readSetup(): Pick<DevicePowerSetupRead, 'devices' | 'meteringSockets' | 'waitingForValue'> {
    const inventory = [...this.inventory.getLastAcceptedRawDevicesById().values()];
    const homes = new Map(inventory.map((device) => [
      device.id, this.resolveEligibleHome(device.id, resolveZoneId(device) ?? null),
    ]));
    // Keep the same first assignment as targetForSocket for duplicate saved sources.
    const socketTargets = new Map<string, string>();
    for (const [targetId, socketId] of Object.entries(this.settings.devicePowerSources)) {
      if (socketId !== null && !socketTargets.has(socketId)) socketTargets.set(socketId, targetId);
    }
    const meteringSockets = inventory.filter(supportsSocketPower).map((socket): DevicePowerSetupSocket => {
      const homeId = homes.get(socket.id) ?? null;
      const eligible = homeId !== null && hasOwnSourceIdentity(socket) && !this.sourceForDevice(socket.id);
      const availableState = this.settings.managedDevices[socket.id] === true ? 'managed' : 'selectable';
      const state = eligible ? availableState : 'unavailable';
      const measuredPowerW = state === 'selectable' ? readSocketPowerW(socket) : undefined;
      return {
        id: socket.id, name: socket.name, homeId, usedBy: socketTargets.get(socket.id) ?? null, state,
        ...(measuredPowerW === undefined ? {} : { measuredPowerW }),
      };
    });
    const configuredSwitch = (id: string) => this.inventory.binarySwitches.settings?.getBinarySwitchSelection(id);
    const eligible = inventory.filter((device) => this.isSetupListed(device));
    const devices: DevicePowerSetupEntry[] = eligible.map((device) => ({
      id: device.id, name: device.name, homeId: homes.get(device.id) ?? null, configured: this.setupSelected(device.id),
      sourceId: this.sourceForDevice(device.id) ?? null,
      lastResortMaximumW: this.settings.lastResortDevices?.[device.id],
      lastResortAvailable: this.canSetUpLastResort(device),
      defaultBinarySwitchAvailable: hasAcceptedBinarySwitch(device, 'onoff'),
      binarySwitchId: configuredSwitch(device.id) ?? null,
      binarySwitches: this.inventory.binarySwitches.settings?.getDeviceControlProfile(device.id)
        ? [] : availableBinarySwitches(device),
      usedBy: socketTargets.get(device.id) ?? null,
      ...ownPowerReading(device),
      acceptsMeteringSocket: homes.get(device.id) !== undefined
        && hasGenericSetupControls(device) && hasOwnSourceIdentity(device),
      sourceReady: this.isSourceReady(device),
    }));
    const waitingForValue = inventory.flatMap((device): DeviceWaitingForValue[] => {
      const homeId = homes.get(device.id);
      const deviceClass = resolveDeviceClassKey(device);
      if (homeId === undefined || deviceClass === null || !isControllableDeviceClass(deviceClass)
        || socketTargets.has(device.id)) return [];
      const missing = missingControlValues(device, deviceClass);
      if (missing.length === 0) return [];
      return [{ id: device.id, name: device.name, homeId, deviceClass, available: device.available, missing }];
    });
    return { devices, meteringSockets, waitingForValue };
  }

  /**
   * Whether the device's setup offers last resort, the same answer its setup
   * entry gives (`lastResortAvailable`), so a device card and the settings
   * pages agree on when last resort is the way to limit an unmetered device.
   */
  isLastResortAvailable(deviceId: string): boolean {
    const device = this.inventory.getLastAcceptedRawDevice(deviceId);
    return device !== undefined && this.isSetupListed(device) && this.canSetUpLastResort(device);
  }

  private isSetupListed(device: HomeyDeviceLike): boolean {
    return hasGenericSetupControls(device)
      || Boolean(this.inventory.binarySwitches.settings?.getBinarySwitchSelection(device.id))
      || this.settings.lastResortDevices?.[device.id] !== undefined;
  }

  private canSetUpLastResort(device: HomeyDeviceLike): boolean {
    return hasOrdinaryLoadSwitch(device)
      && !this.inventory.binarySwitches.settings?.getDeviceControlProfile(device.id)
      && (availableBinarySwitches(device).length > 0 || hasAcceptedBinarySwitch(device, 'onoff'))
      && !hasUsableDevicePower(
        device, this.inventory.getSnapshotByDeviceId(device.id), this.sourceForDevice(device.id) !== undefined,
      );
  }

  private isSourceReady(device: HomeyDeviceLike): boolean {
    const power = this.read(device);
    if (power.kind === 'device') return true;
    const watts = power.capability?.value;
    return typeof watts === 'number' && normalizeMeasuredPowerKw(watts / 1000) !== null;
  }
}

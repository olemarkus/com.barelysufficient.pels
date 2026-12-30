import { SupportReportInputError } from './supportReportInput';
import type { BatteryPlanReport } from './batteryPlanReport';
import type {
  SupportReportSection, SupportReportSubject, SupportReportValue,
} from '../../packages/contracts/src/supportReport';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { HomeyDeviceLike } from '../utils/types';
import type { DeviceDiagnosticConfigurationRead } from './deviceDiagnosticConfiguration';
import { chargingInstallationGroups, resolveChargingCurrentAdapter } from '../device/chargingCurrentAdapter';
import { getDeviceAdapter, readDeviceIntegrationReportSettings } from '../device/deviceAdapterRegistry';
import { readHomeyEnergyReportSettings } from '../device/deviceReportSettings';
import { toCapabilityTimestampMs } from '../device/managerControl';
import { resolveDeviceClassKey } from '../device/transport/managerHelpers';
import { isEvCarDeviceClass } from '../device/evCarDeviceClass';

const readCapabilityIds = (device: HomeyDeviceLike): string[] => (
  Array.isArray(device.capabilities)
    ? device.capabilities.filter((capability): capability is string => typeof capability === 'string')
    : []
);

const MAX_TEXT_LENGTH = 200;
const MAX_DEPTH = 4;
const MAX_ENTRIES = 50;

/**
 * An untrusted Homey value as a report can carry it: finite numbers, strings
 * cut to a readable length, and nesting and collections bounded, so one
 * vendor's large payload cannot crowd the rest of the report out.
 */
const toReportValue = (value: unknown, depth = 0): SupportReportValue => {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.length > MAX_TEXT_LENGTH ? `${value.slice(0, MAX_TEXT_LENGTH)}…` : value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.slice(0, MAX_ENTRIES).map((entry) => toReportValue(entry, depth + 1));
  if (!isUnknownRecord(value)) return null;
  return Object.fromEntries(Object.entries(value).slice(0, MAX_ENTRIES)
    .map(([key, entry]) => [key, toReportValue(entry, depth + 1)]));
};

// What a capability's entry says about how PELS could read and drive it.
const CAPABILITY_FIELDS = ['value', 'units', 'setable', 'getable', 'min', 'max', 'step', 'values'] as const;
const TEMPERATURE_FIELDS = ['value', 'min', 'max', 'step'] as const;

const describeTemperatureTarget = (entry: Record<string, unknown>): SupportReportValue => {
  const lastUpdatedMs = toCapabilityTimestampMs(entry.lastUpdated);
  return {
    ...Object.fromEntries(TEMPERATURE_FIELDS.flatMap((field) => (
      typeof entry[field] === 'number' && Number.isFinite(entry[field]) ? [[field, entry[field]]] : []
    ))),
    ...(entry.units === '°C' || entry.units === '°F' ? { units: entry.units } : {}),
    ...(typeof entry.setable === 'boolean' ? { setable: entry.setable } : {}),
    ...(typeof entry.getable === 'boolean' ? { getable: entry.getable } : {}),
    ...(lastUpdatedMs === undefined ? {} : { lastUpdatedMs }),
  };
};

const describeCapability = (entry: unknown, id: string): SupportReportValue => {
  if (!isUnknownRecord(entry)) return null;
  if (id === 'target_temperature') return describeTemperatureTarget(entry);
  return Object.fromEntries(CAPABILITY_FIELDS.filter((field) => entry[field] !== undefined)
    .map((field) => [field, toReportValue(entry[field], 1)]));
};

const describeCapabilities = (device: HomeyDeviceLike): { [id: string]: SupportReportValue } => {
  const entries = isUnknownRecord(device.capabilitiesObj) ? device.capabilitiesObj : {};
  return Object.fromEntries(readCapabilityIds(device).map((id) => [id, describeCapability(entries[id], id)]));
};

const describeSettings = (device: HomeyDeviceLike): SupportReportValue => {
  if (device.settingsUnavailable) return { state: 'unavailable' };
  if (Object.keys(device.settings).length === 0) return { state: 'none' };
  return {
    state: 'available',
    values: {
      ...readHomeyEnergyReportSettings(device.settings),
      ...readDeviceIntegrationReportSettings(device),
    },
  };
};

const optionalText = (value: unknown): SupportReportValue => (typeof value === 'string' ? toReportValue(value) : null);

export type DeviceSupportSubject = { name: string; section: SupportReportSection };

type HomeyDeviceReportIdentity = Pick<HomeyDeviceLike, 'name' | 'ownerUri'> & {
  isCharger: boolean;
  isCar: boolean;
};

type ProjectedHomeyInventory = {
  roster: readonly ReturnType<typeof describeRosterDevice>[];
  identities: ReadonlyMap<string, HomeyDeviceReportIdentity>;
  installations: ReturnType<typeof chargingInstallationGroups>;
  supportSubject: DeviceSupportSubject | null;
  leftOut: number;
};

export type HomeyDeviceInventoryRead =
  | ({ state: 'available' } & ProjectedHomeyInventory)
  | { state: 'unavailable' };

export type CollectHomeyDeviceInventory = <T>(
  collect: (devices: AsyncIterable<HomeyDeviceLike>) => Promise<T>,
) => Promise<T>;

export const readHomeyDeviceInventory = async (
  read: CollectHomeyDeviceInventory,
  subject: SupportReportSubject,
): Promise<HomeyDeviceInventoryRead> => {
  try {
    const projected = await read((devices) => projectHomeyDeviceInventory(devices, subject));
    return { state: 'available', ...projected };
  } catch {
    return { state: 'unavailable' };
  }
};

/**
 * A device support request is about a device PELS may not list, so it reads
 * the device from Homey instead of PELS's snapshot. Without that read there is
 * nothing to request support for: a failed read asks for another try, and a
 * device Homey no longer has is an invalid subject.
 */
export const resolveDeviceSupportSubject = (
  inventory: HomeyDeviceInventoryRead,
): DeviceSupportSubject => {
  if (inventory.state === 'unavailable') throw new SupportReportInputError('capture_failed');
  if (!inventory.supportSubject) throw new SupportReportInputError('invalid_subject');
  return inventory.supportSubject;
};

/** Only the identifying fields needed to associate a configured meter with its integration. */
export const describeSupportReportMeter = (inventory: HomeyDeviceInventoryRead, deviceId: string) => {
  const device = inventory.state === 'available' ? inventory.identities.get(deviceId) : undefined;
  return {
    deviceId,
    ...(device ? { name: toReportValue(device.name), ownerUri: toReportValue(device.ownerUri) } : {}),
  };
};

const describeFirmware = (device: HomeyDeviceLike): SupportReportSection['values'] => {
  const firmwareVersions = getDeviceAdapter(device).firmwareVersions(device);
  return Object.keys(firmwareVersions).length === 0 ? {} : { firmwareVersions };
};

/** The selected Homey device's identity, capabilities and diagnostic settings. */
export const describeHomeyDeviceForSupport = (device: HomeyDeviceLike): SupportReportSection => ({
  title: 'Homey device',
  values: {
    id: device.id,
    class: optionalText(device.class),
    virtualClass: optionalText(device.virtualClass),
    ownerUri: device.ownerUri,
    driverId: device.driverId,
    available: device.available,
    capabilities: describeCapabilities(device),
    ...describeFirmware(device),
    deviceSettings: describeSettings(device),
    energy: toReportValue(device.energyObj ?? device.energy ?? null, 1),
  },
});

/** The most devices one report lists, far more than a home has; it says how many it left out. */
export const SUPPORT_REPORT_MAX_HOMEY_DEVICES = 500;

const isReportedCar = (device: HomeyDeviceLike): boolean => (
  isEvCarDeviceClass(getDeviceAdapter(device).identity(device))
);

// Car apps name these readings differently, so they are picked by what the id says.
const CAR_CHARGING_READING = /charg|plug|connect|^measure_battery$/i;

/** What a car's app itself says about its cable, charging and battery level, before PELS reads any of it. */
const describeCarReadings = (device: HomeyDeviceLike): { [id: string]: SupportReportValue } => {
  const entries = isUnknownRecord(device.capabilitiesObj) ? device.capabilitiesObj : {};
  return Object.fromEntries(readCapabilityIds(device).filter((id) => CAR_CHARGING_READING.test(id))
    .slice(0, MAX_ENTRIES).map((id) => {
      const entry = entries[id];
      if (!isUnknownRecord(entry)) return [id, null];
      const lastUpdatedMs = toCapabilityTimestampMs(entry.lastUpdated);
      return [id, {
        value: toReportValue(entry.value),
        ...(lastUpdatedMs === undefined ? {} : { lastUpdatedMs }),
      }];
    }));
};

const describeRosterDevice = (device: HomeyDeviceLike) => ({
  id: device.id,
  name: toReportValue(device.name),
  class: device.class,
  ownerUri: device.ownerUri,
  driverId: device.driverId,
  available: device.available,
  deviceSettings: describeSettings(device),
  ...(device.capabilities.includes('target_temperature') ? {
    targetTemperature: describeCapability(device.capabilitiesObj.target_temperature, 'target_temperature'),
  } : {}),
  ...(isReportedCar(device) ? { carReadings: describeCarReadings(device) } : {}),
  ...describeFirmware(device),
});

/**
 * Retain report fields as each device arrives. Meter and subject lookups and
 * installation counts include devices beyond the visible roster.
 */
async function projectHomeyDeviceInventory(
  devices: AsyncIterable<HomeyDeviceLike>, subject: SupportReportSubject,
): Promise<ProjectedHomeyInventory> {
  const roster: ReturnType<typeof describeRosterDevice>[] = [];
  const identities = new Map<string, HomeyDeviceReportIdentity>();
  const installationByDeviceId = new Map<string, string>();
  let count = 0;
  let supportSubject: DeviceSupportSubject | null = null;
  for await (const device of devices) {
    count += 1;
    if (!identities.has(device.id)) identities.set(device.id, {
      name: device.name, ownerUri: device.ownerUri,
      isCharger: resolveDeviceClassKey(device) === 'evcharger',
      isCar: isReportedCar(device),
    });
    const scope = resolveChargingCurrentAdapter(device)?.scope;
    if (scope?.kind === 'installation') installationByDeviceId.set(device.id, scope.installationId);
    if (subject.kind === 'device_support' && device.id === subject.deviceId && !supportSubject) {
      supportSubject = { name: device.name, section: describeHomeyDeviceForSupport(device) };
    }
    if (roster.length < SUPPORT_REPORT_MAX_HOMEY_DEVICES) {
      // eslint-disable-next-line functional/immutable-data -- the roster is local to this scan
      roster.push(describeRosterDevice(device));
    }
  }
  return {
    roster,
    identities,
    installations: chargingInstallationGroups(installationByDeviceId),
    supportSubject,
    leftOut: count - roster.length,
  };
}

/** Add PELS configuration to the projected Homey roster when capturing the report. */
export const reportHomeyDevices = (
  inventory: ProjectedHomeyInventory,
  isManaged: (deviceId: string) => boolean | undefined,
  readConfiguration: (deviceId: string) => DeviceDiagnosticConfigurationRead | undefined,
  readBatteryPlan: (deviceId: string) => BatteryPlanReport | undefined,
): SupportReportSection => ({
  title: 'Current Homey devices',
  values: {
    devices: inventory.roster.map((row) => {
      const managed = isManaged(row.id);
      const configuration = readConfiguration(row.id);
      const chargingInstallation = inventory.installations.get(row.id);
      // A battery's plan, for the same rows as its configuration: managed in this home.
      const batteryPlan = row.class === 'battery' && configuration !== undefined ? readBatteryPlan(row.id) : undefined;
      return {
        ...row,
        ...(managed === undefined ? {} : { managed }),
        ...(configuration === undefined ? {} : { configuration }),
        ...(batteryPlan === undefined ? {} : { batteryPlan }),
        ...(chargingInstallation === undefined ? {} : { chargingInstallation }),
      };
    }),
    leftOut: inventory.leftOut,
  },
});

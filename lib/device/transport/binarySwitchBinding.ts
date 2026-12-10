import { isBinarySwitchCapability } from '../../../packages/shared-domain/src/settings/deviceBinarySwitches';
import type { DeviceControlSettings } from '../deviceControlSettings';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import { toCapabilityTimestampMs } from '../managerControl';
import { plainDeviceAdapter } from '../standardDeviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';

export type BinarySwitchSettings = Pick<DeviceControlSettings,
  'getBinarySwitchSelection' | 'getBinarySwitchRevision' | 'isBinarySwitchWriteCurrent' | 'getDeviceControlProfile'>
  & Partial<Pick<DeviceControlSettings, 'lastResortDevices' | 'isManaged'>>;

const NON_LOAD_SWITCH_CLASSES: ReadonlySet<string> = new Set(['evcharger', 'battery', 'solarpanel', 'car', 'vehicle']);

/**
 * Whether the device's own `onoff` switches an ordinary load, so last resort
 * may use it. Chargers, batteries, solar, cars and watt-controlled devices
 * switch under their own control rules; an integration's switch (its adapter
 * routes the write) counts like any other.
 */
export function hasOrdinaryLoadSwitch(device: HomeyDeviceLike): boolean {
  const integration = getDeviceAdapter(device);
  return !NON_LOAD_SWITCH_CLASSES.has(integration.identity(device).class.trim().toLowerCase())
    && integration.nativeCurrentControls.length === 0
    && !device.capabilities.includes('target_power');
}

/** Whether the user may choose another switch for the device: only where no integration owns its control. */
export function supportsBinarySwitchSetup(device: HomeyDeviceLike): boolean {
  return getDeviceAdapter(device) === plainDeviceAdapter && hasOrdinaryLoadSwitch(device);
}

function declaresReadableSwitch(device: HomeyDeviceLike, id: string): boolean {
  if (!isBinarySwitchCapability(id)) return false;
  const entry = device.capabilitiesObj[id];
  return device.capabilities.includes(id) && entry?.setable === true && entry.getable !== false;
}

export function hasAcceptedBinarySwitch(device: HomeyDeviceLike, id: string, expected?: boolean): boolean {
  const entry = device.capabilitiesObj[id];
  const readable = id === 'onoff'
    ? device.capabilities.includes(id) && entry?.getable !== false && entry?.setable !== false
    : declaresReadableSwitch(device, id);
  return readable && typeof entry?.value === 'boolean' && toCapabilityTimestampMs(entry.lastUpdated) !== undefined
    && (expected === undefined || entry.value === expected);
}

export function availableBinarySwitches(device: HomeyDeviceLike): { id: string; name: string }[] {
  if (!supportsBinarySwitchSetup(device)) return [];
  return device.capabilities.flatMap((id) => {
    const entry = device.capabilitiesObj[id];
    if (id === 'onoff' || !hasAcceptedBinarySwitch(device, id)) return [];
    const title = typeof entry?.title === 'string' && entry.title.trim() ? entry.title.trim() : undefined;
    const suffix = id.slice('onoff.'.length);
    const name = title ?? suffix.charAt(0).toUpperCase() + suffix.slice(1);
    return [{ id, name }];
  });
}

export function selectedBinarySwitch(
  device: HomeyDeviceLike, settings: BinarySwitchSettings | undefined,
): HomeyDeviceLike['selectedBinarySwitch'] {
  if (!settings) return undefined;
  const id = settings.getBinarySwitchSelection(device.id);
  if (id === undefined) return undefined;
  const previous = device.selectedBinarySwitch;
  const eligible = supportsBinarySwitchSetup(device) && !settings.getDeviceControlProfile(device.id);
  const priorMetadata = previous?.id === id && previous.declaredReadableSwitch
    && !device.capabilities.includes(id) && device.capabilitiesObj[id] === undefined;
  return {
    id,
    revision: settings.getBinarySwitchRevision(device.id),
    declaredReadableSwitch: eligible && (declaresReadableSwitch(device, id) || priorMetadata),
  };
}

/** Copies and compares observations only within the same selected physical switch. */
export function sameBinarySwitchBinding(previous: TransportDeviceSnapshot, next: TransportDeviceSnapshot): boolean {
  return previous.binaryCapabilityId === next.binaryCapabilityId
    && previous.binarySwitchSelectionRevision === next.binarySwitchSelectionRevision;
}

type Binding = { revision: number; capabilityId: string | undefined; generation: number };

/** The authority to execute a plan's switch intent follows a particular accepted binding. */
export class BinarySwitchBindings {
  private readonly accepted = new Map<string, Binding>();
  private nextGeneration = 0;

  constructor(readonly settings: BinarySwitchSettings | undefined) {}

  selection(device: HomeyDeviceLike) { return selectedBinarySwitch(device, this.settings); }

  commit(deviceId: string, capabilityId: string | undefined): number | undefined {
    const revision = this.settings?.getBinarySwitchRevision(deviceId) ?? 0;
    const previous = this.accepted.get(deviceId);
    if (revision === 0 && previous === undefined) return undefined;
    if (previous?.revision === revision && previous.capabilityId === capabilityId) return previous.generation;
    this.nextGeneration += 1;
    this.accepted.set(deviceId, { revision, capabilityId, generation: this.nextGeneration });
    return this.nextGeneration;
  }

  allowsLastResortWrite(deviceId: string, maximumW: number | undefined): boolean {
    const configuredMaximumW = this.settings?.lastResortDevices?.[deviceId];
    return maximumW === configuredMaximumW && (maximumW === undefined || this.settings?.isManaged?.(deviceId) === true);
  }

  allows(deviceId: string, generation: number | undefined): boolean {
    const current = this.accepted.get(deviceId);
    return generation === current?.generation
      && (current?.revision ?? 0) === (this.settings?.getBinarySwitchRevision(deviceId) ?? 0)
      && this.settings?.isBinarySwitchWriteCurrent(deviceId) !== false;
  }
}

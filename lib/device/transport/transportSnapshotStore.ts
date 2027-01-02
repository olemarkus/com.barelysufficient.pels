/**
 * Transport-owned parsed snapshot and raw-device indexes. Refresh, realtime
 * ingest, and writes share this device truth; refresh lifecycle bookkeeping is
 * owned separately by `SnapshotRefreshState`.
 */
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../../utils/types';
import type { HomeyDeviceList } from '../../ports/homeyDeviceList';
import { isHomeBatteryDevice } from '../managerEnergy';
import { isPelsInsightsDevice } from '../pelsInsightsDevice';
import { getDeviceId } from './managerHelpers';
import { NativeSteppedLoadCommandAdapters } from '../managerNativeSteppedCommand';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import { PolledMeterReads } from './polledMeterReads';
import { ExternalDevicePower } from './externalDevicePower';
import type { DeviceTransportOptions } from './transportTypes';
import type { DeviceFetchResult } from './managerFetch';
import { BinarySwitchBindings, type BinarySwitchSettings } from './binarySwitchBinding';
import type { ChargeSessionEvidence } from '../../../packages/contracts/src/evCarLink';
import { StateOfChargeSessionHighs } from './stateOfChargeSessionHigh';

/** The accepted raw devices kept from Homey's reads: how many, and their JSON size in bytes. */
export type RetainedRawDevices = { devices: number; bytes: number };

export class TransportSnapshotStore {
  readonly externalPower: ExternalDevicePower | undefined;
  readonly binarySwitches: BinarySwitchBindings;

  constructor(externalPower?: DeviceTransportOptions['externalPower'], settings?: DeviceTransportOptions['settings']) {
    const bindings: BinarySwitchSettings | undefined = settings?.getBinarySwitchSelection
        && settings.getBinarySwitchRevision && settings.isBinarySwitchWriteCurrent
      ? {
        getBinarySwitchSelection: settings.getBinarySwitchSelection.bind(settings),
        getBinarySwitchRevision: settings.getBinarySwitchRevision.bind(settings),
        isBinarySwitchWriteCurrent: settings.isBinarySwitchWriteCurrent.bind(settings),
        getDeviceControlProfile: settings.getDeviceControlProfile.bind(settings),
        get lastResortDevices() { return settings.lastResortDevices; },
        isManaged: settings.isManaged?.bind(settings),
      } : undefined;
    this.binarySwitches = new BinarySwitchBindings(bindings);
    this.externalPower = externalPower && new ExternalDevicePower(
      externalPower.settings, this, externalPower.resolveHome,
    );
  }

  /** The Homey Energy poll's meter reads, reused by the same sample's phase read. */
  readonly polledMeters = new PolledMeterReads();

  private snapshot: TransportDeviceSnapshot[] = [];
  private snapshotByDeviceId = new Map<string, TransportDeviceSnapshot>();
  private readonly trackedRawDeviceById = new Map<string, HomeyDeviceLike>();
  private readonly realtimeSwitchReads = new Map<string, number>();
  private latestRawDevices: HomeyDeviceLike[] = [];
  private latestRawDevicePositions = new Map<string, number>();
  private homeyDeviceIds: Set<string> | undefined;
  /** The tracked devices' native step channels, built from the raw devices above. */
  readonly nativeSteppedAdapters = new NativeSteppedLoadCommandAdapters();

  getSnapshot(): TransportDeviceSnapshot[] {
    return this.snapshot;
  }

  getSnapshotByDeviceId(deviceId: string): TransportDeviceSnapshot | undefined {
    return this.snapshotByDeviceId.get(deviceId);
  }

  getSnapshotIndex(): ReadonlyMap<string, TransportDeviceSnapshot> {
    return this.snapshotByDeviceId;
  }

  private readonly sessionHighs = new StateOfChargeSessionHighs();

  /**
   * What this charger's car has shown this plug session, folded over this
   * store's own snapshot (`StateOfChargeSessionHighs`).
   */
  readChargeSession(deviceId: string): ChargeSessionEvidence | undefined {
    return this.sessionHighs.read(deviceId, this.snapshotByDeviceId.get(deviceId));
  }

  private stampBinaryBinding(snapshot: TransportDeviceSnapshot): void {
    const generation = this.binarySwitches.commit(snapshot.id, snapshot.binaryCapabilityId);
    if (generation !== undefined) Object.assign(snapshot, { binarySwitchGeneration: generation });
  }

  replaceSnapshotEntry(deviceId: string, snapshot: TransportDeviceSnapshot): void {
    this.stampBinaryBinding(snapshot);
    const index = this.snapshot.findIndex((entry) => entry.id === deviceId);
    if (index === -1) this.snapshot.push(snapshot);
    else this.snapshot[index] = snapshot;
    this.snapshotByDeviceId.set(deviceId, snapshot);
  }

  removeSnapshotEntry(deviceId: string): void {
    this.binarySwitches.commit(deviceId, undefined);
    const index = this.snapshot.findIndex((entry) => entry.id === deviceId);
    if (index !== -1) this.snapshot.splice(index, 1);
    this.snapshotByDeviceId.delete(deviceId);
  }

  replaceSnapshot(snapshot: TransportDeviceSnapshot[]): void {
    const present = new Set(snapshot.map(({ id }) => id));
    for (const id of this.snapshotByDeviceId.keys()) {
      if (!present.has(id)) this.binarySwitches.commit(id, undefined);
    }
    for (const device of snapshot) this.stampBinaryBinding(device);
    this.snapshot = snapshot;
    this.snapshotByDeviceId = new Map(snapshot.map((device) => [device.id, device]));
  }

  getTrackedRawDevice(deviceId: string): HomeyDeviceLike | undefined {
    return this.trackedRawDeviceById.get(deviceId);
  }

  getTrackedRawDevicesById(): ReadonlyMap<string, HomeyDeviceLike> {
    return this.trackedRawDeviceById;
  }

  clearTrackedRawDevices(): void {
    this.trackedRawDeviceById.clear();
  }

  replaceTrackedRawDevices(devices: readonly HomeyDeviceLike[]): void {
    this.trackedRawDeviceById.clear();
    for (const device of devices) {
      const deviceId = getDeviceId(device);
      if (deviceId !== undefined) this.trackedRawDeviceById.set(deviceId, device);
    }
  }

  trackRawDevice(deviceId: string, device: HomeyDeviceLike): void {
    this.trackedRawDeviceById.set(deviceId, device);
  }

  untrackRawDevice(deviceId: string): void {
    this.trackedRawDeviceById.delete(deviceId);
  }

  /**
   * Every device's last accepted raw read: the realtime tracking map's (it
   * holds the newest accepted read of a tracked device, a `device.update`
   * included), else the last full raw list's (every device, managed or not).
   */
  getLastAcceptedRawDevicesById(): ReadonlyMap<string, HomeyDeviceLike> {
    return new Map([
      ...this.latestRawDevices.map((device) => [getDeviceId(device), device] as const),
      ...this.trackedRawDeviceById,
    ]);
  }

  /** One device's last accepted raw read, by the same precedence. */
  readonly getLastAcceptedRawDevice = (deviceId: string): HomeyDeviceLike | undefined => {
    const tracked = this.trackedRawDeviceById.get(deviceId);
    if (tracked) return tracked;
    const position = this.latestRawDevicePositions.get(deviceId);
    return position === undefined ? undefined : this.latestRawDevices[position];
  };

  /**
   * The Homey device a PELS device is read from and written to
   * (`DeviceAdapter.sourceDeviceId`); a device with no accepted read is its
   * own Homey device.
   */
  sourceDeviceId(deviceId: string): string {
    const raw = this.getLastAcceptedRawDevice(deviceId);
    return raw ? getDeviceAdapter(raw).sourceDeviceId(raw) : deviceId;
  }

  noteRealtimeSwitchRead(deviceId: string, receivedAtMs: number): void {
    this.realtimeSwitchReads.set(deviceId, receivedAtMs);
  }

  keepNewerSwitchRead(device: HomeyDeviceLike, startedAtMs: number): HomeyDeviceLike {
    const selected = device.selectedBinarySwitch;
    if (!selected || (this.realtimeSwitchReads.get(device.id) ?? 0) <= startedAtMs) return device;
    const newer = this.getLastAcceptedRawDevice(device.id);
    if (newer?.selectedBinarySwitch?.id !== selected.id
        || newer.selectedBinarySwitch.revision !== selected.revision) return device;
    const entry = newer.capabilitiesObj[selected.id];
    const capabilities = device.capabilities.filter((id) => id !== selected.id);
    const capabilitiesObj = Object.fromEntries(
      Object.entries(device.capabilitiesObj).filter(([id]) => id !== selected.id),
    );
    return {
      ...device,
      selectedBinarySwitch: newer.selectedBinarySwitch,
      capabilities: entry ? [...capabilities, selected.id] : capabilities,
      capabilitiesObj: entry ? { ...capabilitiesObj, [selected.id]: entry } : capabilitiesObj,
    };
  }

  /** Replace an existing accepted raw read after an independent capability report. */
  updateAcceptedRawDevice(device: HomeyDeviceLike): void {
    if (this.trackedRawDeviceById.has(device.id)) this.trackedRawDeviceById.set(device.id, device);
    const index = this.latestRawDevicePositions.get(device.id);
    if (index !== undefined) this.latestRawDevices[index] = device;
  }

  /** A scoped discovery succeeded for a device outside the last full read. */
  rememberNewRawDevice(device: HomeyDeviceLike): void {
    if (this.getLastAcceptedRawDevice(device.id)) return;
    this.latestRawDevicePositions.set(device.id, this.latestRawDevices.length);
    this.latestRawDevices.push(device);
    this.homeyDeviceIds?.add(device.id);
  }

  /**
   * Every device in Homey's last full device list, readable or not, and every
   * view read from one, plus successful scoped discoveries. Empty before
   * the first full list.
   */
  getHomeyDeviceIds(): ReadonlySet<string> {
    return this.homeyDeviceIds ?? new Set();
  }

  /** Whether Homey's last full list holds nothing but PELS Insights. */
  listsNoDevices(): boolean {
    return this.latestRawDevices.every(isPelsInsightsDevice);
  }

  /**
   * Homey's last full list, for a caller that judges which devices are gone;
   * undefined when it proves nothing. A list with an entry that names no
   * device may lack any of them, and one without a device of the home's own is
   * what Homey answers while it starts. A device whose payload was rejected is
   * listed, and so is a view while the device it is read from is, also when
   * that device reports nothing for it: a view's id extends its device's id
   * after a `~`.
   */
  describeHomeyDeviceList(
    fetch: Pick<DeviceFetchResult, 'rejectedPayloads' | 'rejectedIds'>,
  ): HomeyDeviceList | undefined {
    if (fetch.rejectedIds.length < fetch.rejectedPayloads || this.listsNoDevices()) return undefined;
    const names = new Map(this.latestRawDevices.map((device) => [device.id, device.name]));
    const listed = new Set([...this.getHomeyDeviceIds(), ...fetch.rejectedIds]);
    return {
      names,
      batteryIds: new Set(this.latestRawDevices.filter(isHomeBatteryDevice).map(({ id }) => id)),
      everyDeviceRead: fetch.rejectedPayloads === 0,
      has: (deviceId) => listed.has(deviceId) || listed.has(deviceId.split('~', 1)[0] ?? deviceId),
    };
  }

  getDeviceMembership(deviceId: string): 'unknown' | 'present' | 'removed' {
    if (!this.homeyDeviceIds) return 'unknown';
    return this.homeyDeviceIds.has(deviceId) ? 'present' : 'removed';
  }

  getLatestRawDevices(): readonly HomeyDeviceLike[] {
    return this.latestRawDevices;
  }

  /**
   * How many accepted raw devices the store keeps and their size as JSON, for
   * diagnostics. Each device is measured on its own, so the read never holds
   * the whole list as one string.
   */
  describeLatestRawDevices(): RetainedRawDevices {
    let bytes = 0;
    for (const device of this.latestRawDevices) bytes += Buffer.byteLength(JSON.stringify(device) ?? '');
    return { devices: this.latestRawDevices.length, bytes };
  }

  /**
   * A full read's accepted raw devices, and Homey's list as fetched for it.
   */
  /**
   * `devices` are the accepted views (`resolveDeviceViews`), `fetchedList` the
   * Homey devices as fetched. A view read from a present Homey device is
   * present in the inventory too.
   */
  replaceLatestRawDevices(devices: HomeyDeviceLike[], fetchedList: readonly HomeyDeviceLike[]): void {
    this.latestRawDevices = devices;
    this.latestRawDevicePositions = new Map();
    const ids = new Set<string>();
    for (const device of fetchedList) ids.add(getDeviceId(device));
    for (const [index, device] of devices.entries()) {
      this.latestRawDevicePositions.set(device.id, index);
      ids.add(getDeviceId(device));
    }
    this.homeyDeviceIds = ids;
  }

}

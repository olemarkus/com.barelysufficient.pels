import { resolveDeviceViews } from './deviceReadContract';
import { hasGenericSetupControls } from './externalDevicePower';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { ChargingCurrentControl, ChargingCurrentParseRead } from '../chargingCurrentControl';
import type { ChargingPhaseTransport } from '../chargingPhaseTransport';
import type { HomeBatteryAppActions } from '../homeBatteryAppActions';
import type { InverterAppActions } from '../inverterAppActions';
import type { ApplianceAppActions } from '../applianceAppActions';
import type { HomeyDeviceLike, Logger } from '../../utils/types';
import type { LiveDevicePowerWatts } from '../managerEnergy';
import type { RetainedPowerPersistence } from '../retainedPowerPersistence';
import {
  applyDeviceDriverOverride,
  isDevicePowerCapable,
  parseDevice,
} from './managerParseDevice';
import type { DeviceParseSources, ParseDevicePurpose } from './managerParseTypes';
import type { ResolvedTransportPowerState } from './transportTypes';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import { getDeviceId } from './managerHelpers';
import { isHomeBatteryDevice } from '../managerEnergy';
import { isRuntimeTrackedDevice, resolveManagedFilterDecision, shouldDropEarly } from './managerManagedFilter';
import { isHomeBatterySnapshot, toBatteryControlRead } from './homeBatteryObservation';
import type { BatteryControlRead } from '../../ports/batteryControlOwner';
import { DeviceManagement, type DeviceRoleMembership } from '../deviceRoleReads';
import type { DeviceTransportOptions } from './transportTypes';
import type { MainFusePhaseCapabilities } from '../../../packages/shared-domain/src/settings/mainFusePhaseSource';
import type { MeterMonthlyPeakRead, MeterPhasesRead } from '../../ports/homeMeterReadings';
import { readMeterMonthlyPeak } from './meterMonthlyPeakRead';
import { readMeterPhases } from './meterPhasesRead';
import { KeptCapabilityValues } from './keptCapabilityValues';
import type { DeviceWriteService } from './deviceWrites';


/**
 * The owners every parse reads, from the ones the transport was handed and its
 * own detected roles.
 */
export function createDeviceParseSources(
  owners: Pick<DeviceTransportOptions, 'settings' | 'nativeWiring' | 'flowBattery' | 'batteryManaged'>,
  roles: DeviceRoleMembership,
  chargingCurrent: ChargingCurrentParseRead,
  chargingPhases: Pick<ChargingPhaseTransport, 'profile'>,
): DeviceParseSources {
  return {
    settings: owners.settings,
    nativeWiring: owners.nativeWiring,
    chargingCurrent,
    chargingPhases,
    flowBattery: owners.flowBattery,
    management: new DeviceManagement(roles, owners.batteryManaged, owners.settings),
  };
}

/** Parses Homey device reads and maintains the raw-device tracking indexes. */
export class DeviceSnapshotReader {
  /** The values integrations keep on their devices, seen in every whole-device read. */
  readonly keptValues: KeptCapabilityValues;

  // eslint-disable-next-line max-params -- Direct transport owners, not a parameter bundle.
  constructor(
    readonly snapshotStore: TransportSnapshotStore,
    readonly sources: DeviceParseSources,
    readonly powerState: ResolvedTransportPowerState,
    readonly retainedPower: RetainedPowerPersistence,
    readonly logger: Logger,
    readonly chargingCurrentControl: ChargingCurrentControl,
    /** The host of every battery driven through its app's Flow actions (`homeBatteryAppActions.ts`). */
    readonly batteryAppActions: HomeBatteryAppActions,
    private readonly inverterAppActions: Pick<InverterAppActions, 'observeDevices'>,
    writes: Pick<DeviceWriteService, 'keepCapabilityValue'>,
    /** The host of every appliance whose app runs its program (`applianceAppActions.ts`). */
    readonly applianceAppActions: Pick<ApplianceAppActions, 'observeDevices' | 'deviceIds'>,
  ) {
    this.keptValues = new KeptCapabilityValues(
      (deviceId) => sources.management.isManaged(deviceId),
      (deviceId, write) => writes.keepCapabilityValue(deviceId, write),
    );
  }

  get externalPower() { return this.snapshotStore.externalPower; }

  /**
   * The device as the battery control owner reads it (`toBatteryControlRead`);
   * a battery driven through its app's actions as their host reads it now.
   */
  readBatteryControl(deviceId: string): BatteryControlRead {
    return toBatteryControlRead(
      this.snapshotStore.getSnapshotByDeviceId(deviceId),
      (id) => this.batteryAppActions.readControl(id),
    );
  }

  /** The whole-home meter's per-phase capabilities; a failed read is `unavailable`, never no phases. */
  async readMeterPhases(
    meterDeviceId: string,
    ownerChoice: MainFusePhaseCapabilities | null,
  ): Promise<MeterPhasesRead> {
    const polledRead = this.snapshotStore.polledMeters.take('phases', meterDeviceId, Date.now());
    return readMeterPhases(
      meterDeviceId, ownerChoice, (device) => this.applyDeviceDriverOverride(device), polledRead,
    );
  }

  /** The month peak a home's meter reports itself (`readMeterMonthlyPeak`). */
  async readMeterMonthlyPeak(meterDeviceId: string): Promise<MeterMonthlyPeakRead> {
    return readMeterMonthlyPeak(
      meterDeviceId, (device) => this.applyDeviceDriverOverride(device), this.snapshotStore.polledMeters,
    );
  }

  parseDevice(
    read: HomeyDeviceLike,
    now: number,
    livePowerWByDeviceId: LiveDevicePowerWatts,
  ): TransportDeviceSnapshot | null {
    if (getDeviceAdapter(read).retainsPlugObservation(read)) {
      return this.retainBlockedDevice(read, 'runtime') ?? null;
    }
    const device = this.chargingCurrentControl.sessions.withholdCapabilities(read);
    const parsed = parseDevice(
      device,
      now,
      livePowerWByDeviceId,
      this.snapshotStore.getSnapshotIndex().get(getDeviceId(device)),
      { ...this.parseDependencies(), externalPower: this.externalPower?.read(device) },
      'runtime',
    );
    return parsed && this.snapshotStore.nativeSteppedAdapters.projectObservation(
      this.chargingCurrentControl.projectControl(parsed), device,
    );
  }

  /**
   * A fresh read: the integration sessions observe it as of when it started (a
   * device update that arrived while it was fetched is newer than anything in
   * it), then it is parsed.
   */
  parseFetchedDeviceList(
    list: HomeyDeviceLike[],
    readAtMs: number,
    livePowerWByDeviceId: LiveDevicePowerWatts,
    fullRead = false,
  ): TransportDeviceSnapshot[] {
    this.chargingCurrentControl.observeDevices(list, readAtMs);
    this.batteryAppActions.observeDevices(list, readAtMs);
    this.inverterAppActions.observeDevices(list, readAtMs);
    this.applianceAppActions.observeDevices(list, readAtMs);
    return this.parseDeviceList(list, livePowerWByDeviceId, 'runtime', fullRead);
  }

  parseDeviceList(
    list: readonly HomeyDeviceLike[],
    livePowerWByDeviceId: LiveDevicePowerWatts = {},
    purpose: ParseDevicePurpose = 'runtime',
    fullRead = false,
  ): TransportDeviceSnapshot[] {
    const now = Date.now();
    const deps = this.parseDependencies();
    const previous = this.snapshotStore.getSnapshotIndex();
    const batch = new Map(list.map((entry) => [entry.id, entry]));
    const lookup = (id: string) => batch.get(id) ?? (fullRead
      ? undefined : this.snapshotStore.getLastAcceptedRawDevice(id));
    const parsed = list.flatMap((read) => {
      if (getDeviceAdapter(read).retainsPlugObservation(read)) return [];
      const device = this.chargingCurrentControl.sessions.withholdCapabilities(read);
      const snapshot = parseDevice(
        device, now, livePowerWByDeviceId, previous.get(getDeviceId(device)),
        { ...deps, externalPower: this.externalPower?.read(device, lookup) }, purpose,
      );
      return snapshot ? [this.snapshotStore.nativeSteppedAdapters.projectObservation(
        this.chargingCurrentControl.projectControl(snapshot), device,
      )] : [];
    });
    for (const device of list) {
      if (!getDeviceAdapter(device).retainsPlugObservation(device)) continue;
      const retained = this.retainBlockedDevice(device, purpose);
      if (retained) parsed.push(retained);
    }
    return parsed;
  }

  private retainBlockedDevice(
    device: HomeyDeviceLike, purpose: ParseDevicePurpose,
  ): TransportDeviceSnapshot | undefined {
    const decision = resolveManagedFilterDecision(this.sources.management, device.id);
    if (shouldDropEarly(purpose, decision, false) || (purpose === 'ui_picker' && decision.isManaged)) return undefined;
    const previous = this.snapshotStore.getSnapshotByDeviceId(device.id);
    if (!previous) return undefined;
    // Keep the last real plug observation and its source timestamp. Unknown,
    // NoPower and Calibrating must never fabricate an unplug or a new session.
    return this.chargingCurrentControl.projectControl({
      ...previous, managed: decision.isManaged, available: false, measuredPowerKw: 0,
    });
  }

  getUiPickerDevices(): TransportDeviceSnapshot[] {
    const rawDevices = this.snapshotStore.getLatestRawDevices();
    return rawDevices.length === 0
      ? []
      : this.parseDeviceList(rawDevices, {}, 'ui_picker');
  }

  resolveAcceptedReads(devices: readonly HomeyDeviceLike[], start: number): HomeyDeviceLike[] {
    return devices.flatMap((device) => resolveDeviceViews(
        this.snapshotStore,
        this.observeKeptValues(this.applyDeviceDriverOverride(device)),
        'device_fetch',
        this.logger.structuredLog,
        this.snapshotStore.getLastAcceptedRawDevice,
    ).map((source) => this.mergeRefreshedBindingReads(source, start)));
  }

  /** The Homey device as read, after its kept values have seen it. */
  observeKeptValues(device: HomeyDeviceLike): HomeyDeviceLike {
    this.keptValues.observeDevice(device);
    return device;
  }

  mergeRefreshedBindingReads(device: HomeyDeviceLike, startedAtMs: number): HomeyDeviceLike {
    const source = this.externalPower?.mergeSocketRefreshRead(device, startedAtMs) ?? device;
    return this.snapshotStore.keepNewerSwitchRead(source, startedAtMs);
  }

  selectedSwitchDeviceIds(): string[] {
    return Array.from(this.snapshotStore.getTrackedRawDevicesById().values()).flatMap((device) => (
      device.selectedBinarySwitch?.declaredReadableSwitch ? [this.snapshotStore.sourceDeviceId(device.id)] : []
    ));
  }

  applyDeviceDriverOverride(device: HomeyDeviceLike): HomeyDeviceLike {
    const effective = applyDeviceDriverOverride(device, this.sources.settings);
    const selected = this.externalPower?.setupSelected(device.id) === true && hasGenericSetupControls(effective);
    const binarySwitch = this.snapshotStore.binarySwitches.selection(effective);
    return selected || effective.genericSetupEnabled || binarySwitch || effective.selectedBinarySwitch
      ? {
        ...effective, genericSetupEnabled: selected || binarySwitch !== undefined, selectedBinarySwitch: binarySwitch,
      }
      : effective;
  }

  /**
   * Whether realtime events for this device update the snapshot: the same
   * "tracked" answer the snapshot filter gives (`isRuntimeTrackedDevice`). A
   * device is known as a home battery here by id, from the snapshot or the raw
   * device tracking already holds; a caller with the device read in hand uses
   * {@link shouldTrackRealtimeDeviceRead}.
   */
  shouldTrackRealtimeDevice(deviceId: string): boolean {
    return this.chargingCurrentControl.sessions.observes(deviceId)
      || this.isTracked(deviceId, this.isKnownHomeBattery(deviceId));
  }

  /** {@link shouldTrackRealtimeDevice} for a device read in hand, which names its own class. */
  shouldTrackRealtimeDeviceRead(deviceId: string, device: HomeyDeviceLike): boolean {
    return this.chargingCurrentControl.sessions.observes(deviceId)
      || this.isTracked(deviceId, isHomeBatteryDevice(device) || this.isKnownHomeBattery(deviceId));
  }

  syncTrackedDevices(devices: HomeyDeviceLike[], keepUnreadSockets = false): void {
    const candidates = keepUnreadSockets ? this.withUnreadSockets(devices) : devices;
    const tracked = candidates.filter((device) => {
      const deviceId = getDeviceId(device);
      return deviceId !== undefined && (this.chargingCurrentControl.sessions.observes(deviceId)
        || this.isTracked(deviceId, isHomeBatteryDevice(device)));
    });
    this.snapshotStore.replaceTrackedRawDevices(tracked);
    this.syncNativeSteppedLoadCommandAdapters();
  }

  private withUnreadSockets(devices: HomeyDeviceLike[]): HomeyDeviceLike[] {
    const seen = new Set(devices.map(({ id }) => id));
    const unread = [...this.snapshotStore.getTrackedRawDevicesById().values()]
      .filter(({ id }) => !seen.has(id) && this.externalPower?.targetForSocket(id) !== undefined);
    return [...devices, ...unread];
  }

  syncNativeSteppedLoadCommandAdapters(): void {
    this.snapshotStore.nativeSteppedAdapters.sync(
      [...this.snapshotStore.getTrackedRawDevicesById().values()],
      (deviceId) => this.shouldTrackRealtimeDevice(deviceId),
    );
  }

  private isTracked(deviceId: string, isHomeBattery: boolean): boolean {
    return Boolean(this.externalPower?.targetForSocket(deviceId)) || isRuntimeTrackedDevice(
      resolveManagedFilterDecision(this.sources.management, deviceId),
      isHomeBattery,
    );
  }

  private isKnownHomeBattery(deviceId: string): boolean {
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    if (snapshot !== undefined) return isHomeBatterySnapshot(snapshot);
    const raw = this.snapshotStore.getTrackedRawDevice(deviceId);
    return raw !== undefined && isHomeBatteryDevice(raw);
  }

  private parseDependencies() {
    return {
      logger: this.logger,
      ...this.sources,
      powerState: this.powerState,
      measuredPowerResolver: this.retainedPower.resolver,
      getCapabilityObj: getCapabilityObj,
      isPowerCapable: isDevicePowerCapable,
      getRestoredPowerReading: (deviceId: string) => this.retainedPower.restoredReading(deviceId),
    };
  }
}

function getCapabilityObj(device: HomeyDeviceLike) {
  return device.capabilitiesObj as import('../managerControl').DeviceCapabilityMap;
}

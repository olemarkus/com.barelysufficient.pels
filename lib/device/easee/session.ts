import type { AdapterControlTarget, DeviceAdapterSession, InventoryCompleteness } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { toCapabilityTimestampMs } from '../managerControl';
import { isEaseeChargerDevice } from './current';
import { easeeCircuitId, easeeCircuitMembershipSettings, readEaseeCircuits } from './circuit';
import { EASEE_CHARGER_STATUS, easeeChargingState, isEaseeChargingStatus } from './chargingState';

type StatusAuthority =
  | { kind: 'observed'; atMs: number; readAtMs: number }
  | { kind: 'retired'; readAtMs: number };

/** Which chargers report a trusted mode, owned by this transport rather than a global adapter. */
export class EaseeChargingSession implements DeviceAdapterSession {
  private readonly statuses = new Map<string, StatusAuthority>();

  private circuits = readEaseeCircuits([]);
  private completeInventory = false;
  private topologyChangedAtMs = Number.NEGATIVE_INFINITY;

  chargingInstallationOf(device: HomeyDeviceLike) {
    const id = easeeCircuitId(device);
    const circuit = this.completeInventory && id ? this.circuits.installations.get(id) : undefined;
    return circuit?.memberIds.includes(device.id) ? circuit : undefined;
  }

  sharedChargingMemberIds(device: HomeyDeviceLike): readonly string[] | undefined {
    const id = easeeCircuitId(device);
    return id ? this.circuits.shared.get(id) : undefined;
  }

  observeDevice(device: HomeyDeviceLike, readAtMs: number): void {
    this.observeCircuitSettings(device, readAtMs);
    const previous = this.statuses.get(device.id);
    if (previous?.kind === 'retired' && readAtMs < previous.readAtMs) return;
    if (!isEaseeChargerDevice(device) || !device.capabilities.includes(EASEE_CHARGER_STATUS)) {
      if (previous && readAtMs < previous.readAtMs) return;
      // Rejected observations retain their accepted status at the read boundary.
      // A status actually removed from the inventory relinquishes its authority.
      // Keep the accepted descriptor's ordering fence until inventory removal,
      // so an older delayed read cannot reclaim the capability it just retired.
      if (previous) this.statuses.set(device.id, { kind: 'retired', readAtMs });
      return;
    }
    this.observeStatus(device, readAtMs);
  }

  private observeCircuitSettings(device: HomeyDeviceLike, readAtMs: number): void {
    const id = easeeCircuitId(device);
    const latest = id === undefined ? undefined : easeeCircuitMembershipSettings(device, id);
    // A targeted observation can invalidate the complete inventory, but only
    // another complete inventory can prove who currently shares the circuit.
    if (latest !== this.circuits.membershipSettings.get(device.id)) {
      this.completeInventory = false;
      this.topologyChangedAtMs = Math.max(this.topologyChangedAtMs, readAtMs);
    }
  }

  private observeStatus(device: HomeyDeviceLike, readAtMs: number): void {
    const previous = this.statuses.get(device.id);
    const status = device.capabilitiesObj[EASEE_CHARGER_STATUS];
    const atMs = toCapabilityTimestampMs(status?.lastUpdated);
    if (!isEaseeChargingStatus(status?.value) || atMs === undefined) return;
    if (previous?.kind === 'observed' && atMs < previous.atMs) return;
    this.statuses.set(device.id, { kind: 'observed', atMs,
      readAtMs: Math.max(readAtMs, previous?.readAtMs ?? readAtMs) });
  }

  observeCapability(deviceId: string, capabilityId: string, value: unknown): void {
    if (this.statuses.get(deviceId)?.kind !== 'observed'
      || capabilityId !== EASEE_CHARGER_STATUS || !isEaseeChargingStatus(value)) return;
    const atMs = Date.now();
    this.statuses.set(deviceId, { kind: 'observed', atMs, readAtMs: atMs });
  }

  retainDevices(devices: readonly HomeyDeviceLike[], inventory: InventoryCompleteness, readAtMs: number): void {
    this.completeInventory = inventory === 'complete' && readAtMs >= this.topologyChangedAtMs;
    if (!this.completeInventory) return;
    this.circuits = readEaseeCircuits(devices);
    const ids = new Set(devices.map(device => device.id));
    for (const id of this.statuses.keys()) if (!ids.has(id)) this.statuses.delete(id);
  }

  withheldCapabilities(): readonly string[] { return []; }
  setTrustEpoch(): void {}
  observedIds(): string[] { return []; }
  observes(): boolean { return false; }
  controls(snapshot: AdapterControlTarget): boolean { return this.statuses.get(snapshot.id)?.kind === 'observed'; }
  project(snapshot: TransportDeviceSnapshot): TransportDeviceSnapshot { return snapshot; }
  assertAllowed(): void {}
  missingCompanion(): 'none' { return 'none'; }
  carPresence(): undefined { return undefined; }
  observeRefusedWrite(): boolean { return false; }
  recordCurrentAction(): boolean { return false; }
  readCurrentAction(): boolean { return false; }
  reconcileCurrentAction(): boolean { return false; }
  observeAcceptedWrite(): boolean { return false; }

  controlEvents(_deviceId: string, capabilityId: string, value: unknown) {
    // The app publishes charger_status, charging, then its lossy standard state.
    // Only the dated status is authoritative, so its duplicate must not undo it.
    if (capabilityId === 'evcharger_charging_state') return [];
    if (capabilityId === EASEE_CHARGER_STATUS) {
      return isEaseeChargingStatus(value)
        ? [{ capabilityId: 'evcharger_charging_state', value: easeeChargingState(value) }]
        : [];
    }
    return [{ capabilityId, value }];
  }
}

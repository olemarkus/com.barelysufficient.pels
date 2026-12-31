import type { TargetDeviceSnapshot } from '../../../packages/contracts/src/types';
import { getLogger } from '../../logging/logger';
import type { HomeyDeviceList } from '../../ports/homeyDeviceList';
import { normalizeError } from '../../utils/errorUtils';

/** Publishes transport changes and owns the wiring subscriptions for them. */
export class TransportNotifications {
  private zoneTreeCommitted?: () => void;
  private deviceZoneChanged?: () => void;

  constructor(
    private readonly snapshotMutated: (snapshot: TargetDeviceSnapshot, nowMs: number) => void,
    /**
     * The transport's own zone-tree catch-up: a device that moved into a zone
     * the cached tree does not contain gets the tree refetched at once, rather
     * than waiting for the next refresh's tail fetch.
     */
    private readonly zoneEntered: (zoneId: string) => void,
    readonly inventoryRefreshed: () => void,
    /**
     * The transport's own full inventory read, as Homey's `device.delete` asks
     * for: a device update that no longer produces a view the transport holds
     * (`DeviceAdapter.projectRead`) leaves that view to the full read's removal.
     */
    private readonly inventoryChanged: () => void,
    /** A full list that proves which devices Homey has (`TransportSnapshotStore.describeHomeyDeviceList`). */
    private readonly deviceListAccepted: (list: HomeyDeviceList) => void,
  ) {}

  notifyInventoryChanged(): void { this.inventoryChanged(); }

  /** Contained: what the listener makes of the list never costs the refresh that read it. */
  notifyDeviceList(list: HomeyDeviceList | undefined): void {
    if (list === undefined) return;
    try {
      this.deviceListAccepted(list);
    } catch (error) {
      getLogger('device/transport').error({ event: 'device_list_listener_failed', err: normalizeError(error) });
    }
  }

  snapshotChanged(snapshot: TargetDeviceSnapshot, nowMs: number): void {
    this.snapshotMutated(snapshot, nowMs);
  }

  setZoneTreeCommitted(listener: (() => void) | undefined): void {
    this.zoneTreeCommitted = listener;
  }

  setDeviceZoneChanged(listener: (() => void) | undefined): void {
    this.deviceZoneChanged = listener;
  }

  notifyZoneTreeCommitted(): void { this.zoneTreeCommitted?.(); }
  /**
   * A device's zone changed to `zoneId` (null: it reports none). Membership
   * recomputes first: that recompute is what holds a device in a zone the tree
   * lacks out of every home, so a tree refetch that throws must not skip it.
   * The refetch is detached, so starting it second cannot change what the
   * recompute reads.
   */
  notifyDeviceZoneChanged(zoneId: string | null): void {
    this.deviceZoneChanged?.();
    if (zoneId !== null) this.zoneEntered(zoneId);
  }
}

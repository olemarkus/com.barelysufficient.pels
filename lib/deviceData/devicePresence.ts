/**
 * Which devices PELS holds data for Homey no longer has, and since when.
 *
 * Judged on each full device list from Homey and on nothing else. Names are
 * recorded while Homey lists the device, so one removed while PELS was not
 * running is still named. This run's own last list says who is missing; the
 * stored record says since when, across restarts.
 */
import type { StoredDevice, StoredDevicePresence } from '../../packages/contracts/src/storedDeviceData';
import { getLogger } from '../logging/logger';
import type { HomeyDeviceList } from '../ports/homeyDeviceList';
import { normalizeError } from '../utils/errorUtils';
import type { DeviceDataRegistry } from './deviceDataRegistry';
import type { DevicePresenceStore, PresenceRecord } from './devicePresenceStore';

/** How long PELS keeps everything for a device Homey no longer has. */
export const MISSING_DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A clock before this has not been set since Homey started, and dates nothing. */
const CLOCK_SET_FROM_MS = Date.UTC(2026, 0, 1);

type Records = ReadonlyMap<string, PresenceRecord>;

export class DevicePresence {
  private lastList: HomeyDeviceList | undefined;
  private records: Records | null = null;
  private storeFailed = false;

  constructor(
    private readonly registry: Pick<DeviceDataRegistry, 'read'>,
    private readonly getStore: () => DevicePresenceStore,
  ) {}

  /** Whether this run's last full list lacks the device; no list yet says no device is missing. */
  readonly isMissing = (deviceId: string): boolean => this.lastList !== undefined && !this.lastList.has(deviceId);

  observe(list: HomeyDeviceList, nowMs: number): void {
    this.lastList = list;
    if (nowMs < CLOCK_SET_FROM_MS) return;
    const records = this.loadRecords();
    if (records === null) return;
    const held = this.registry.read();
    const known = new Set([...held.ids, ...(held.complete ? [] : records.keys())]);
    this.save(new Map([...known].map((deviceId) => [
      deviceId, this.nextRecord(deviceId, records.get(deviceId) ?? {}, list, nowMs),
    ])));
  }

  /** The devices that have been missing for the whole retention, by this run's own list. */
  dueForClearing(nowMs: number): ReadonlySet<string> {
    if (nowMs < CLOCK_SET_FROM_MS) return new Set();
    return new Set([...this.records ?? []].filter(([deviceId, { missingSinceMs }]) => (
      missingSinceMs !== undefined && nowMs - missingSinceMs >= MISSING_DEVICE_RETENTION_MS && this.isMissing(deviceId)
    )).map(([deviceId]) => deviceId));
  }

  /** Nothing is held for these devices any more. */
  forget(ids: ReadonlySet<string>): void {
    const records = this.loadRecords();
    if (records !== null) this.save(new Map([...records].filter(([deviceId]) => !ids.has(deviceId))));
  }

  readStoredDevices(): StoredDevice[] {
    const records = this.loadRecords();
    return [...this.registry.read().ids].map((deviceId) => {
      const { name, missingSinceMs } = records?.get(deviceId) ?? {};
      return {
        deviceId, ...(name === undefined ? {} : { name }), presence: this.presenceOf(deviceId, missingSinceMs),
      };
    });
  }

  private presenceOf(deviceId: string, sinceMs: number | undefined): StoredDevicePresence {
    if (!this.isMissing(deviceId)) return { state: 'listed' };
    return { state: 'missing', ...(sinceMs === undefined ? {} : { sinceMs }) };
  }

  private nextRecord(
    deviceId: string, previous: PresenceRecord, list: HomeyDeviceList, nowMs: number,
  ): PresenceRecord {
    const { missingSinceMs } = previous;
    const name = list.names.get(deviceId) ?? previous.name;
    const named = name === undefined ? {} : { name };
    if (list.has(deviceId)) {
      if (missingSinceMs !== undefined) {
        getLogger('device-data').info({ event: 'device_with_data_returned', deviceId, missingSinceMs });
      }
      return named;
    }
    if (missingSinceMs === undefined) {
      getLogger('device-data').info({ event: 'device_with_data_missing', deviceId, ...named });
    }
    // A date ahead of the clock was taken on a wrong one: the 30 days start again.
    const stands = missingSinceMs !== undefined && missingSinceMs <= nowMs;
    return { ...named, missingSinceMs: stands ? missingSinceMs : nowMs };
  }

  /** The records, read once; a store that cannot be read is read again at the next list. */
  private loadRecords(): Records | null {
    if (this.records !== null) return this.records;
    try {
      this.records = this.getStore().read();
      this.storeFailed = false;
    } catch (error) {
      this.logStoreFailure('device_presence_read_failed', error);
    }
    return this.records;
  }

  /** The records held stand on a failed write, and the next list writes them again. */
  private save(next: Records): void {
    this.records = next;
    try {
      this.getStore().write(next);
      this.storeFailed = false;
    } catch (error) {
      this.logStoreFailure('device_presence_write_failed', error);
    }
  }

  private logStoreFailure(event: string, error: unknown): void {
    if (this.storeFailed) return;
    this.storeFailed = true;
    getLogger('device-data').error({ event, err: normalizeError(error) });
  }
}

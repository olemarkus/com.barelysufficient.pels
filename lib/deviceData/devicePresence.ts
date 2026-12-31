/**
 * Which devices PELS holds data for Homey no longer has, and for how long.
 *
 * Judged on each full device list from Homey and on nothing else. Names are
 * recorded while Homey lists the device, so one removed while PELS was not
 * running is still named. This run's own last list says who is missing; the
 * stored record says for how long, across restarts.
 *
 * That time is counted on the process's own clock, never taken from two dates:
 * a Homey can start with its clock weeks behind and have it corrected minutes
 * later (`lib/power/clockStep.ts`), and a date from before the correction would
 * make the 30 days pass at once. Time PELS is not running is not counted, so a
 * device is cleared late rather than early.
 */
import type { StoredDevice, StoredDevicePresence } from '../../packages/contracts/src/storedDeviceData';
import { getLogger } from '../logging/logger';
import type { HomeyDeviceList } from '../ports/homeyDeviceList';
import { sameJson } from '../store/jsonRowTable';
import { normalizeError } from '../utils/errorUtils';
import type { DeviceDataRegistry } from './deviceDataRegistry';
import type { DevicePresenceStore, PresenceRecord, PresenceRecords } from './devicePresenceStore';

/** How long PELS keeps everything for a device Homey no longer has. */
export const MISSING_DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class DevicePresence {
  private lastList: HomeyDeviceList | undefined;
  private records: PresenceRecords | null = null;
  /** What the store last answered or took. */
  private saved: PresenceRecords | null = null;
  /** When the missing devices' time was last counted, on the process's clock. */
  private countedAtMs = 0;
  private storeFailed = false;

  constructor(
    private readonly registry: Pick<DeviceDataRegistry, 'read'>,
    private readonly getStore: () => DevicePresenceStore,
  ) {}

  /** Whether this run's last full list lacks the device; no list yet says no device is missing. */
  readonly isMissing = (deviceId: string): boolean => this.lastList !== undefined && !this.lastList.has(deviceId);

  observe(list: HomeyDeviceList): void {
    // Up to now the previous list stood.
    const records = this.count();
    this.lastList = list;
    if (records === null) return;
    const held = this.registry.read();
    const known = new Set([...held.ids, ...(held.complete ? [] : records.keys())]);
    this.save(new Map([...known].map((deviceId) => [
      deviceId, this.nextRecord(deviceId, records.get(deviceId) ?? {}, list),
    ])));
  }

  /** Save how long the missing devices have been missing, so a restart loses little of it. */
  saveCount(): void {
    const records = this.count();
    if (records !== null) this.save(records);
  }

  /** The devices that have been missing for the whole retention, by this run's own list. */
  dueForClearing(): ReadonlySet<string> {
    return new Set([...this.count() ?? []].filter(([deviceId, { missingForMs }]) => (
      missingForMs !== undefined && missingForMs >= MISSING_DEVICE_RETENTION_MS && this.isMissing(deviceId)
    )).map(([deviceId]) => deviceId));
  }

  /** Nothing is held for these devices any more. */
  forget(ids: ReadonlySet<string>): void {
    const records = this.count();
    if (records !== null) this.save(new Map([...records].filter(([deviceId]) => !ids.has(deviceId))));
  }

  readStoredDevices(nowMs: number): StoredDevice[] {
    const records = this.count();
    return [...this.registry.read().ids].map((deviceId) => {
      const { name, missingForMs } = records?.get(deviceId) ?? {};
      return {
        deviceId,
        ...(name === undefined ? {} : { name }),
        presence: this.presenceOf(deviceId, missingForMs === undefined ? undefined : Math.round(nowMs - missingForMs)),
      };
    });
  }

  private presenceOf(deviceId: string, sinceMs: number | undefined): StoredDevicePresence {
    if (!this.isMissing(deviceId)) return { state: 'listed' };
    return { state: 'missing', ...(sinceMs === undefined ? {} : { sinceMs }) };
  }

  private nextRecord(deviceId: string, previous: PresenceRecord, list: HomeyDeviceList): PresenceRecord {
    const { missingForMs } = previous;
    const name = list.names.get(deviceId) ?? previous.name;
    const named = name === undefined ? {} : { name };
    if (list.has(deviceId)) {
      if (missingForMs !== undefined) {
        getLogger('device-data').info({ event: 'device_with_data_returned', deviceId, missingForMs });
      }
      return named;
    }
    if (missingForMs !== undefined) return { ...named, missingForMs };
    getLogger('device-data').info({ event: 'device_with_data_missing', deviceId, ...named });
    return { ...named, missingForMs: 0 };
  }

  /**
   * The records as this run's last list has them: the time since the last count
   * added to each device it lacks, and no time left on one it has. The latter
   * matters when the store could not be read as that list was observed.
   */
  private count(): PresenceRecords | null {
    const nowMs = performance.now();
    const elapsedMs = nowMs - this.countedAtMs;
    this.countedAtMs = nowMs;
    const records = this.loadRecords();
    if (records === null) return null;
    if (this.lastList === undefined) return records;
    this.records = new Map([...records].map(([deviceId, record]) => {
      const { missingForMs, ...named } = record;
      if (missingForMs === undefined) return [deviceId, record];
      return [deviceId, this.isMissing(deviceId) ? { ...named, missingForMs: missingForMs + elapsedMs } : named];
    }));
    return this.records;
  }

  /** Read once; a store that cannot be read is read again at the next count. */
  private loadRecords(): PresenceRecords | null {
    if (this.records !== null) return this.records;
    try {
      this.records = this.getStore().read();
      this.saved = this.records;
      this.storeFailed = false;
    } catch (error) {
      this.logStoreFailure('device_presence_read_failed', error);
    }
    return this.records;
  }

  /** The records held stand on a failed write, and the next save writes them again. */
  private save(next: PresenceRecords): void {
    this.records = next;
    if (this.saved !== null && sameJson([...this.saved], [...next])) return;
    try {
      this.getStore().write(next);
      this.saved = next;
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

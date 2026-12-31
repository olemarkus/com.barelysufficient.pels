/**
 * Which devices PELS holds data for Homey no longer has, and since when.
 *
 * Judged on each full device list from Homey and on nothing else. Names are
 * recorded while Homey lists the device, so one removed while PELS was not
 * running is still named. This run's own last list says who is missing; the
 * stored record says since when, across restarts.
 *
 * A Homey can start with its clock weeks behind and have it corrected minutes
 * later (`lib/power/clockStep.ts`). A date taken from such a clock would make
 * the 30 days pass at the correction, so while the clock is behind what PELS
 * has already seen, nothing is dated, no date changes and nothing is due.
 */
import type { StoredDevice, StoredDevicePresence } from '../../packages/contracts/src/storedDeviceData';
import { getLogger } from '../logging/logger';
import type { HomeyDeviceList } from '../ports/homeyDeviceList';
import { sameJson } from '../store/jsonRowTable';
import { normalizeError } from '../utils/errorUtils';
import type { DeviceDataRegistry } from './deviceDataRegistry';
import type { DevicePresenceStore, PresenceRecord, PresenceState } from './devicePresenceStore';

/** How long PELS keeps everything for a device Homey no longer has. */
export const MISSING_DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A clock before this has not been set since Homey started. */
const CLOCK_SET_FROM_MS = Date.UTC(2026, 0, 1);

/** How often the time of the latest list is saved, and so how far behind it the clock may read. */
const LIST_TIME_INTERVAL_MS = 60 * 60 * 1000;

/** Whether the clock reads earlier than something PELS has already seen by it. */
const isClockBehind = ({ records, latestListMs }: PresenceState, nowMs: number): boolean => (
  nowMs < CLOCK_SET_FROM_MS
  || (latestListMs !== undefined && nowMs < latestListMs - LIST_TIME_INTERVAL_MS)
  || [...records.values()].some(({ missingSinceMs }) => missingSinceMs !== undefined && missingSinceMs > nowMs)
);

export class DevicePresence {
  private lastList: HomeyDeviceList | undefined;
  private state: PresenceState | null = null;
  /** What the store last answered or took. */
  private saved: PresenceState | null = null;
  private storeFailed = false;

  constructor(
    private readonly registry: Pick<DeviceDataRegistry, 'read'>,
    private readonly getStore: () => DevicePresenceStore,
  ) {}

  /** Whether this run's last full list lacks the device; no list yet says no device is missing. */
  readonly isMissing = (deviceId: string): boolean => this.lastList !== undefined && !this.lastList.has(deviceId);

  observe(list: HomeyDeviceList, nowMs: number): void {
    this.lastList = list;
    const state = this.loadState();
    if (state === null) return;
    const { records, latestListMs = nowMs } = state;
    const datedMs = isClockBehind(state, nowMs) ? undefined : nowMs;
    const held = this.registry.read();
    const known = new Set([...held.ids, ...(held.complete ? [] : records.keys())]);
    this.save({
      ...state,
      records: new Map([...known].map((deviceId) => [
        deviceId, this.nextRecord(deviceId, records.get(deviceId) ?? {}, list, datedMs),
      ])),
      ...(datedMs === undefined ? {} : { latestListMs: Math.max(latestListMs, datedMs) }),
    });
  }

  /** The devices that have been missing for the whole retention, by this run's own list. */
  dueForClearing(nowMs: number): ReadonlySet<string> {
    if (this.state === null || isClockBehind(this.state, nowMs)) return new Set();
    return new Set([...this.state.records].filter(([deviceId, { missingSinceMs }]) => (
      missingSinceMs !== undefined && nowMs - missingSinceMs >= MISSING_DEVICE_RETENTION_MS && this.isMissing(deviceId)
    )).map(([deviceId]) => deviceId));
  }

  /** Nothing is held for these devices any more. */
  forget(ids: ReadonlySet<string>): void {
    const state = this.loadState();
    if (state === null) return;
    this.save({ ...state, records: new Map([...state.records].filter(([deviceId]) => !ids.has(deviceId))) });
  }

  readStoredDevices(): StoredDevice[] {
    const records = this.loadState()?.records;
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

  /** `datedMs` is the time a newly missing device is dated by, absent while the clock is behind. */
  private nextRecord(
    deviceId: string, previous: PresenceRecord, list: HomeyDeviceList, datedMs: number | undefined,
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
    if (missingSinceMs !== undefined) return { ...named, missingSinceMs };
    if (datedMs === undefined) return named;
    getLogger('device-data').info({ event: 'device_with_data_missing', deviceId, ...named });
    return { ...named, missingSinceMs: datedMs };
  }

  /** The state, read once; a store that cannot be read is read again at the next list. */
  private loadState(): PresenceState | null {
    if (this.state !== null) return this.state;
    try {
      this.state = this.getStore().read();
      this.saved = this.state;
      this.storeFailed = false;
    } catch (error) {
      this.logStoreFailure('device_presence_read_failed', error);
    }
    return this.state;
  }

  /**
   * The state held stands on a failed write, and the next list writes it
   * again. The time of the latest list alone is written once an hour.
   */
  private save(next: PresenceState): void {
    this.state = next;
    if (this.saved !== null && sameJson([...this.saved.records], [...next.records])
      && (next.latestListMs ?? 0) - (this.saved.latestListMs ?? 0) < LIST_TIME_INTERVAL_MS) return;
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

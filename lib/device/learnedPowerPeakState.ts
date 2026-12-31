import {
  adoptPersistedLearnedPeaks,
  learnedPeakForSource,
  nextLearnedPeak,
  pruneExpiredLearnedPeaks,
  resolveWitnessedPeakKw,
  resolveLearnedPeakKw,
  type LearnedPeak,
  type LearnedPeaksByDeviceId,
} from './devicePowerPeak';
import { normalizeError } from '../utils/errorUtils';
import { withoutEntries } from '../utils/settingsHolder';
import type { Logger as PinoLogger } from '../logging/logger';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { LearnedPowerPeakRepository } from './learnedPowerPeakStore';
import type { DeviceControlSettings } from './deviceControlSettings';
import type { SoleSwitchOffFall } from '../ports/soleSwitchOffFalls';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';

/** Registry name for the minute retry of a read that failed. */
const READ_RETRY_TIMER = 'learnedPeakReadRetry';
const READ_RETRY_MS = 60_000;

export type MeterHistoryPeak = LearnedPeak & { sourceDeviceId: string };
export type SaveHistoryPeakOutcome = 'imported' | 'already_learned' | 'save_failed';

export type LearnedPowerPeakState = {
  /** Restore the learned peaks at boot. */
  load: () => void;
  /** Write the learned peaks through to the store. */
  persist: () => void;
  saveFromHistory: (deviceId: string, peak: MeterHistoryPeak) => SaveHistoryPeakOutcome;
  /**
   * Learn the device's reading at a lone switch-off the home meter's fall agrees
   * with (`resolveWitnessedPeakKw`); true when the peak moved.
   */
  learnFromWitnessedSwitchOff: (fall: SoleSwitchOffFall, sourceDeviceId: string) => boolean;
  /** The peaks as clearable per-device data. */
  dataHolder: DeviceDataHolder;
};

const createPeakDataHolder = (
  catchUp: () => boolean, getPeaks: () => LearnedPeaksByDeviceId, getStore: () => LearnedPowerPeakRepository,
): DeviceDataHolder => ({
  name: 'device_power_peaks',
  deviceIds: () => (catchUp() ? Object.keys(getPeaks()) : null),
  clear: (ids) => {
    if (!catchUp()) return false;
    const peaks = getPeaks();
    const kept = withoutEntries(peaks, (deviceId) => ids.has(deviceId));
    if (kept === peaks) return true;
    // The store first: a failed write keeps the peaks held, so the clear is tried again.
    getStore().write(pruneExpiredLearnedPeaks({ ...kept }, Date.now()));
    // eslint-disable-next-line functional/immutable-data -- The transport shares this record by reference.
    for (const deviceId of ids) delete peaks[deviceId];
    return true;
  },
});

/**
 * Boot-load and write-through for the learned measured peaks.
 *
 * The store itself is a plain record owned by `PelsApp` and shared with
 * `DeviceTransport`, which mutates it on the ingest path; this owns only when it
 * is read from and written to the userdata store. The max/expiry policy lives in
 * `lib/device/devicePowerPeak.ts`.
 *
 * Every change is written as it happens: the store diffs one row per device, so
 * a write costs what changed and nothing is buffered for a restart to lose.
 *
 * A read that failed is retried on every write and once a minute: a home whose
 * running devices sit steady at their peaks learns nothing new for hours, and
 * until the read lands the peaks of the devices that are off are missing from
 * the expected-power ladder.
 */
export function createLearnedPowerPeakState(params: {
  getStore: () => LearnedPowerPeakRepository;
  getPeaks: () => LearnedPeaksByDeviceId;
  deviceControl: Pick<DeviceControlSettings, 'savedDevicePowerSources'>;
  timers: TimerRegistry;
  getStructuredLogger: () => PinoLogger;
}): LearnedPowerPeakState {
  const { getStore, getPeaks, deviceControl, timers, getStructuredLogger } = params;
  /**
   * False until a read has told us what is stored. A write before it would make
   * the store hold exactly the in-memory record, deleting every row this run has
   * not seen draw power yet — on a cold boot, all of them.
   */
  let read = false;
  /** A change has not reached the store, because no read had yet told us what it holds. */
  let writeOwed = false;
  /** One error line per run: an unopened store fails every read the same way. */
  let loadFailureLogged = false;

  /* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
  const readIntoStore = (): boolean => {
    let persisted: LearnedPeaksByDeviceId;
    try {
      persisted = getStore().read();
    } catch (error) {
      if (!loadFailureLogged) {
        loadFailureLogged = true;
        getStructuredLogger().error({ event: 'learned_peaks_load_failed', err: normalizeError(error) });
      }
      return false;
    }
    const peaks = getPeaks();
    // Merged rather than replaced: a failed read is retried from the next write
    // and each minute until it lands, by which point the ingest path holds
    // peaks of its own.
    // As saved: a missing device's peak still belongs to the socket it returns to.
    const { savedDevicePowerSources } = deviceControl;
    // An old row has no proof of which meter supplied it. Retire it on a
    // known external assignment.
    for (const [deviceId, socketId] of Object.entries(savedDevicePowerSources)) {
      if (socketId === null) continue;
      const stored = persisted[deviceId];
      if (stored && stored.sourceDeviceId === undefined) {
        delete persisted[deviceId];
        writeOwed = true;
      }
      const held = peaks[deviceId];
      if (held && held.sourceDeviceId === undefined) delete peaks[deviceId];
    }
    const adopted = adoptPersistedLearnedPeaks(persisted, peaks, savedDevicePowerSources);
    // In-place: the record is shared by reference with `DeviceTransport`, which
    // took it at construction. Replacing it would leave the transport writing
    // into the old object and this one reading an orphan.
    for (const key of Object.keys(peaks)) delete peaks[key];
    Object.assign(peaks, adopted);
    read = true;
    return true;
  };
  /* eslint-enable functional/immutable-data */

  /**
   * Whether the store is open. Not before the boot step that opens it, nor
   * after teardown closed it, and then no retry is arranged: the next write
   * tries again.
   */
  const storeOpen = (): boolean => {
    try {
      getStore();
      return true;
    } catch {
      return false;
    }
  };

  const write = (): void => {
    try {
      getStore().write(pruneExpiredLearnedPeaks(getPeaks(), Date.now()));
    } catch (error) {
      // The record stays in memory, and the next write carries it too: the diff
      // base is what the database last committed.
      getStructuredLogger().error({ event: 'learned_peaks_write_failed', err: normalizeError(error) });
    }
  };

  /**
   * Read in what the store holds, write a change that waited for that read,
   * and come back in a minute while the read has not landed.
   */
  const catchUp = (): void => {
    const reachable = storeOpen();
    if (!read) readIntoStore();
    if (read && writeOwed) {
      writeOwed = false;
      write();
    }
    if (reachable && !read) scheduleReadRetry();
  };

  /** A retry a minute from now, unless one is due. Teardown clears it before it closes the store. */
  const scheduleReadRetry = (): void => {
    if (timers.has(READ_RETRY_TIMER)) return;
    const handle = setTimeout(() => {
      timers.clear(READ_RETRY_TIMER);
      catchUp();
    }, READ_RETRY_MS);
    (handle as { unref?: () => void }).unref?.();
    timers.registerTimeout(READ_RETRY_TIMER, handle);
  };

  const saveFromHistory = (deviceId: string, peak: MeterHistoryPeak): SaveHistoryPeakOutcome => {
    catchUp();
    if (!read) return 'save_failed';
    const peaks = getPeaks();
    const held = learnedPeakForSource(peaks[deviceId], deviceId, peak.sourceDeviceId);
    const now = Date.now();
    if (resolveLearnedPeakKw(held, now) !== null) return 'already_learned';
    try {
      getStore().write(pruneExpiredLearnedPeaks({ ...peaks, [deviceId]: peak }, now));
      // eslint-disable-next-line functional/immutable-data -- The transport shares this record by reference.
      peaks[deviceId] = peak;
      return 'imported';
    } catch (error) {
      getStructuredLogger().error({ event: 'learned_peaks_write_failed', err: normalizeError(error) });
      return 'save_failed';
    }
  };

  const learnFromWitnessedSwitchOff = (fall: SoleSwitchOffFall, sourceDeviceId: string): boolean => {
    const witnessedKw = resolveWitnessedPeakKw(fall.deviceDrawBeforeKw, fall.fallKw);
    if (witnessedKw === null) return false;
    const peaks = getPeaks();
    const held = learnedPeakForSource(peaks[fall.deviceId], fall.deviceId, sourceDeviceId);
    const next = nextLearnedPeak(held, witnessedKw, Date.now());
    if (!next) return false;
    // eslint-disable-next-line functional/immutable-data -- The transport shares this record by reference.
    peaks[fall.deviceId] = { ...next, sourceDeviceId };
    getStructuredLogger().info({
      event: 'power_estimate_peak_witnessed', deviceId: fall.deviceId, peakKw: witnessedKw, fallKw: fall.fallKw,
      previousPeakKw: held?.kw ?? 0,
    });
    writeOwed = true;
    catchUp();
    return true;
  };

  return {
    dataHolder: createPeakDataHolder(() => { catchUp(); return read; }, getPeaks, getStore),
    saveFromHistory,
    learnFromWitnessedSwitchOff,
    load: catchUp,

    /**
     * Prunes entries whose window has closed on the way out, so the store does
     * not accumulate devices that left the home years ago.
     */
    persist: () => {
      writeOwed = true;
      catchUp();
    },
  };
}

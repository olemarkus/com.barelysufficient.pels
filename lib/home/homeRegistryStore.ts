import type { SettingsPort } from '../ports/homeyRuntime';
import {
  HomeStoreWriteRefusedError,
  isPlausibleDeviceHomeAssignmentsBlob,
  isPlausibleHomesConfigBlob,
  normalizeDeviceHomeAssignments,
  normalizeHomesConfig,
  type DeviceHomeAssignments,
  type DeviceHomeAssignmentsStore,
  type HomeConfig,
  type HomeStoreReadResult,
  type HomesStore,
} from './homeConfig';
import {
  DEVICE_HOME_ASSIGNMENTS,
  HOMES_CONFIG,
  HOMES_CONFIG_INITIALIZED,
  MAIN_HOME_ID,
} from '../utils/settingsKeys';
import { isAbsentSetting, readSettingsKeyList } from '../utils/settingsKeyList';

type SettingsReadResult = { value: unknown; threw: false } | { value: undefined; threw: true };

// Homey SDK reads can transiently fail; a throw must classify the read
// 'suspect' (persisted truth unknown), never 'unwritten' (write permission).
const readKey = (settings: SettingsPort, key: string): SettingsReadResult => {
  try {
    return { value: settings.get(key), threw: false };
  } catch {
    return { value: undefined, threw: true };
  }
};

// Marker classification is conservative: only a CLEAN absent (undefined/null)
// means never-written. A malformed marker value (present but not exactly
// `true`) or a thrown read counts as marker-PRESENT — junk in the marker key
// must never grant write permission via 'unwritten'.
const readMarker = (settings: SettingsPort, markerKey: string): boolean => {
  try {
    const value = settings.get(markerKey);
    return value !== undefined && value !== null;
  } catch {
    return true;
  }
};

// Best-effort, READ-path only (the marker backfill below): a failed backfill
// self-heals on the next plausible read. The WRITE path never uses this —
// write() must establish the marker durably or surface the failure.
const writeMarkerBestEffort = (settings: SettingsPort, markerKey: string): void => {
  try {
    settings.set(markerKey, true);
  } catch {
    // Swallowed — see above.
  }
};

// Read classification for a key with a written-before marker, which only the
// homes config keeps because the settings UI reads it (the wipe-hazard guard):
//   read threw         → suspect (cannot tell; never grants a write)
//   plausible blob     → present (+ backfill a missing marker, so a pre-marker
//                        or manually-PUT blob re-arms transient-miss detection)
//   absent, no marker  → unwritten (true fresh install)
//   absent, marker set → suspect (transient SDK miss, not fresh)
//   junk (implausible) → suspect regardless of marker (malformed is always
//                        cautious)
// The whole classification is insured: a throwing accessor on the blob (a
// hostile getter/Proxy) or a future normalizer bug must never escape the
// discriminated contract — any throw classifies 'suspect'.
const classifyRead = <T>(
  settings: SettingsPort,
  key: string,
  markerKey: string,
  isPlausible: (raw: unknown) => boolean,
  normalize: (raw: unknown) => T,
): HomeStoreReadResult<T> => {
  try {
    const raw = readKey(settings, key);
    if (raw.threw) return { state: 'suspect' };
    if (isPlausible(raw.value)) {
      if (!readMarker(settings, markerKey)) writeMarkerBestEffort(settings, markerKey);
      return { state: 'present', value: normalize(raw.value) };
    }
    const absent = raw.value === undefined || raw.value === null;
    if (absent && !readMarker(settings, markerKey)) {
      // A cleanly absent key is genuinely unwritten. If the live key list says
      // the key exists, `get()` returning undefined is a transient miss — this
      // also closes the narrow window where a pre-marker blob's best-effort
      // marker backfill failed. A failed key-list read is equally suspect.
      const keyList = readSettingsKeyList(settings);
      return keyList.status === 'resolved' && !keyList.keys.includes(key)
        ? { state: 'unwritten' }
        : { state: 'suspect' };
    }
    return { state: 'suspect' };
  } catch {
    return { state: 'suspect' };
  }
};

/**
 * Read classification for a key with no written-before marker: the key list
 * alone decides absence (`notes/persisted-settings-state.md`, addendum
 * 2026-09-01). A plausible value is present; a key the resolved list does not
 * name is unwritten; a thrown read, a listed key that reads empty or junk, and
 * an unavailable key list are all suspect. Any throw while classifying is
 * suspect too.
 */
export const classifyListedRead = <T>(
  settings: SettingsPort,
  key: string,
  isPlausible: (raw: unknown) => boolean,
  normalize: (raw: unknown) => T,
): HomeStoreReadResult<T> => {
  try {
    const raw = readKey(settings, key);
    if (raw.threw) return { state: 'suspect' };
    if (isPlausible(raw.value)) return { state: 'present', value: normalize(raw.value) };
    return isAbsentSetting(settings, key, raw.value) ? { state: 'unwritten' } : { state: 'suspect' };
  } catch {
    return { state: 'suspect' };
  }
};

// Marker-keeping write path: refuse an implausible payload (persisting it would only
// self-classify 'suspect' on the next read — the caller gets the typed
// refusal instead, and nothing is persisted), then persist MARKER-FIRST, then
// the value. Both sets propagate failures. Ordering is load-bearing:
// value-first would let a failed marker write leave a persisted value with no
// marker — a later transient value miss then reads 'unwritten' and re-opens
// exactly the wipe window the marker exists to close (the read-path backfill
// only heals after a successful read). Marker-first fails conservative: a
// failed value write leaves marker-present + old/absent value, which reads
// 'suspect' (or present-with-the-old-value) — never 'unwritten'.
const writeClassified = (
  settings: SettingsPort,
  key: string,
  markerKey: string,
  isPlausible: (raw: unknown) => boolean,
  value: unknown,
): void => {
  if (!isPlausible(value)) throw new HomeStoreWriteRefusedError(key);
  settings.set(markerKey, true);
  settings.set(key, value);
};

/**
 * Builds the {@link HomesStore}: the sole owner of the `homey.settings`
 * read/write for the `homes_config` key and its written-before marker
 * (`homes_config_initialized`). Reads classify at the boundary
 * (unwritten / present / suspect — see {@link HomeStoreReadResult}); writes
 * refuse implausible payloads ({@link HomeStoreWriteRefusedError}), then
 * replace the whole value and establish the marker before reporting success.
 * Used by membership, settings, and the per-home runtime registry.
 */
export const createHomesStore = (settings: SettingsPort): HomesStore => ({
  read(): HomeStoreReadResult<HomeConfig> {
    return classifyRead(
      settings, HOMES_CONFIG, HOMES_CONFIG_INITIALIZED, isPlausibleHomesConfigBlob, normalizeHomesConfig,
    );
  },
  write(config: HomeConfig): void {
    writeClassified(settings, HOMES_CONFIG, HOMES_CONFIG_INITIALIZED, isPlausibleHomesConfigBlob, config);
  },
});

/**
 * Builds the {@link DeviceHomeAssignmentsStore}: the sole owner of the
 * `homey.settings` read/write for the `device_home_assignments` key. Reads
 * classify at the boundary through the key list (unwritten / present /
 * suspect — see {@link classifyListedRead}); writes refuse implausible
 * payloads ({@link HomeStoreWriteRefusedError}), then replace the whole value.
 * Used by membership to load explicit device pins for runtime ownership.
 */
export const createDeviceHomeAssignmentsStore = (
  settings: SettingsPort,
): DeviceHomeAssignmentsStore => ({
  read(): HomeStoreReadResult<DeviceHomeAssignments> {
    return classifyListedRead(
      settings, DEVICE_HOME_ASSIGNMENTS, isPlausibleDeviceHomeAssignmentsBlob, normalizeDeviceHomeAssignments,
    );
  },
  write(assignments: DeviceHomeAssignments): void {
    if (!isPlausibleDeviceHomeAssignmentsBlob(assignments)) {
      throw new HomeStoreWriteRefusedError(DEVICE_HOME_ASSIGNMENTS);
    }
    settings.set(DEVICE_HOME_ASSIGNMENTS, assignments);
  },
});

/** Meter-area assignments are excluded from automatic selection for Main. */
export const readAssignedAreaMeters = (settings: SettingsPort): ReadonlySet<string> | null => {
  const read = createHomesStore(settings).read();
  if (read.state === 'suspect') return null;
  return new Set(read.state === 'present'
    ? read.value.subHomes.flatMap(({ meterDeviceId }) => meterDeviceId === null ? [] : [meterDeviceId])
    : []);
};

/**
 * Whether an alert from `homeId` names its home, as the web push and the
 * Alerts page both word it: always for a meter area, and for Main when the
 * Homey has meter areas. A homes record that cannot be read names it too:
 * naming the home is never wrong.
 */
export const alertNamesHome = (settings: SettingsPort, homeId: string): boolean => {
  if (homeId !== MAIN_HOME_ID) return true;
  const homes = createHomesStore(settings).read();
  if (homes.state === 'unwritten') return false;
  return homes.state === 'suspect' || homes.value.subHomes.length > 0;
};

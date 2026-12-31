import type { DeviceControlAdapterSnapshot } from '../../packages/contracts/src/types';
import { supportsExternalOffHold } from '../../packages/shared-domain/src/binaryControlState';
import {
  createExternalOffHoldPolicy as createPolicy,
  type ExternalOffHoldOptInRead,
  type ExternalOffHoldPolicy,
  type ExternalOffHoldSettingsStore,
} from './externalOffHold';
import {
  LAST_RESORT_EXTERNAL_OFF_MIGRATED,
  PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX,
  RESPECT_EXTERNAL_OFF_DEVICES,
} from '../utils/settingsKeys';
import type { ConfiguredLastResortDevices } from '../ports/configuredLastResortDevices';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { isBooleanMap } from '../utils/appTypeGuards';
import { createSettingsHolder, perDeviceMap, type SettingsHolderPort } from '../utils/settingsHolder';

/** The opt-ins as clearable per-device data; the policy reads the map afresh on every use. */
export const createExternalOffDataHolder = (settings: SettingsHolderPort): DeviceDataHolder => (
  createSettingsHolder(settings, RESPECT_EXTERNAL_OFF_DEVICES, perDeviceMap(isBooleanMap))
);

/**
 * Reads the opt-in map, classifying every outcome here so the domain never has
 * to (the boundary rule in `AGENTS.md`):
 *  - absent (`undefined`/`null`, including after `unset`) ⇒ a genuine "nobody
 *    opted in", or clearing the setting could never disable the feature;
 *  - throwing or malformed ⇒ the last good map when we have one, since that is
 *    the shape a transient corrupt read takes and silently disabling the feature
 *    would resume everything the user turned off;
 *  - throwing or malformed with no last good map ⇒ `unavailable`, NOT `{}`. At
 *    startup that difference is a wipe: `{}` makes every stored hold look
 *    de-opted, and the policy's constructor would clear them all.
 */
const readOptInMap = (
  store: ExternalOffHoldSettingsStore,
  lastGood: Record<string, boolean> | null,
): ExternalOffHoldOptInRead => {
  const fallback = (): ExternalOffHoldOptInRead => (
    lastGood === null ? { status: 'unavailable' } : { status: 'resolved', optIn: lastGood }
  );
  let raw: unknown;
  try {
    raw = store.get(RESPECT_EXTERNAL_OFF_DEVICES);
  } catch {
    return fallback();
  }
  if (raw === undefined || raw === null) return { status: 'resolved', optIn: {} };
  return isBooleanMap(raw) ? { status: 'resolved', optIn: raw } : fallback();
};

// Existing last-resort setups could only undo PELS's own OFF. Seed the
// standard hold for each one before allowing auto-start. The next accepted ON
// clears that hold in the ordinary observation sweep, including at startup.
// The relays come from the device-control owner, which keeps its last accepted
// map through a malformed write; the migration waits while it has no answer.
function migrateLastResortExternalOff(
  store: ExternalOffHoldSettingsStore, lastResort: ConfiguredLastResortDevices, observedOn: ReadonlySet<string>,
): boolean {
  try {
    if (store.get(LAST_RESORT_EXTERNAL_OFF_MIGRATED) === true) return true;
    const list = readSettingsKeyList(store);
    if (list.status !== 'resolved') return false;
    const keys = new Set(list.keys);
    if (keys.has(LAST_RESORT_EXTERNAL_OFF_MIGRATED)) return false;
    const configured = lastResort.read();
    if (configured.status !== 'resolved') return false;
    const ids = configured.deviceIds;
    if (ids.length > 0 && !preserveLastResortHolds(store, ids, keys, observedOn)) return false;
    store.set(LAST_RESORT_EXTERNAL_OFF_MIGRATED, true);
    return true;
  } catch {
    return false;
  }
}

function preserveLastResortHolds(
  store: ExternalOffHoldSettingsStore, ids: readonly string[], keys: ReadonlySet<string>,
  observedOn: ReadonlySet<string>,
): boolean {
  const optIn = keys.has(RESPECT_EXTERNAL_OFF_DEVICES) ? store.get(RESPECT_EXTERNAL_OFF_DEVICES) : {};
  if (!isBooleanMap(optIn)) return false;
  if (ids.some((id) => optIn[id] !== true)) {
    store.set(RESPECT_EXTERNAL_OFF_DEVICES, { ...optIn, ...Object.fromEntries(ids.map((id) => [id, true])) });
  }
  for (const id of ids) {
    const key = `${PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX}${id}`;
    if (!observedOn.has(id) && !keys.has(key)) store.set(key, true);
  }
  return true;
}

/** Build the external-off hold policy over Homey settings. */
export function createExternalOffHoldPolicy(
  store: ExternalOffHoldSettingsStore,
  lastResort: ConfiguredLastResortDevices,
  readControlAdapter: (deviceId: string) => DeviceControlAdapterSnapshot | undefined = () => undefined,
): ExternalOffHoldPolicy {
  // `null` until a read succeeds — an unresolved map must not masquerade as empty.
  let lastGoodOptIn: Record<string, boolean> | null = null;
  // A missing adapter carries no evidence of an unsupported activity axis.
  const supportsHold = (id: string): boolean => supportsExternalOffHold(readControlAdapter(id));
  const observedOnDuringMigration = new Set<string>();
  let migrated = migrateLastResortExternalOff(store, lastResort, observedOnDuringMigration);
  const policy = createPolicy({
    store,
    readOptIn: () => {
      const read = readOptInMap(store, lastGoodOptIn);
      if (read.status === 'resolved') lastGoodOptIn = read.optIn;
      return read;
    },
  });
  const retryMigration = (): void => {
    if (migrated) return;
    // The retry may change persisted opt-ins before the next read succeeds.
    lastGoodOptIn = null;
    migrated = migrateLastResortExternalOff(store, lastResort, observedOnDuringMigration);
    if (migrated) observedOnDuringMigration.clear();
  };

  const rememberObservedOn = (id: string): void => {
    // A retry must respect ON even if PELS switches the relay off in between.
    if (!migrated && lastResort.isConfigured(id)) observedOnDuringMigration.add(id);
  };

  return {
    ...policy,
    readOptInForDevice: (id) => supportsHold(id)
      ? policy.readOptInForDevice(id) : { status: 'resolved', enabled: false },
    isEnabledForDevice: (id) => supportsHold(id) && policy.isEnabledForDevice(id),
    isHeld: (id) => supportsHold(id) && ((!migrated && lastResort.isConfigured(id)) || policy.isHeld(id)),
    holdOnRelease: (id) => supportsHold(id) ? policy.holdOnRelease(id) : 'released',
    clearHold: (id) => {
      rememberObservedOn(id);
      return policy.clearHold(id);
    },
    heldDeviceIds: () => {
      retryMigration();
      return policy.heldDeviceIds();
    },
    releaseObservedOnHolds: (selectObservedOn) => {
      retryMigration();
      return policy.releaseObservedOnHolds((held) => {
        const observedOn = selectObservedOn(held);
        if (!migrated) observedOn.forEach(rememberObservedOn);
        return observedOn;
      });
    },
  };
}

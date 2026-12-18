import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../utils/settingsKeys';
import { readSettingsKeyList } from '../../utils/settingsKeyList';
import { sameJson } from '../../store/jsonRowTable';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { readGoalIdentity, smartTaskEditRevision, type StoredObjectiveEntry } from './goalIdentity';
import {
  isSmartTaskInProgress,
  isSmartTaskOpen,
  normalizeDeferredObjectiveSettingsEntry,
  type SmartTaskInProgressRead,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';

/** Legacy settings are a forward import source. A pending first import can bind its legacy writer. */
export type ObjectiveSettingsStore = {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  unset(key: string): void;
  getKeys(): string[];
};

export type UserObjectiveReader = {
  readGoal(deviceId: string): ObjectiveForDeviceRead;
  readRoster(): DeferredObjectiveRosterRead;
};

export type TrustedObjectiveSlot = Exclude<ObjectiveForDeviceRead, { state: 'unavailable' }>;

export type PreparedObjectiveTakeover = {
  rescue?: DeferredObjectiveSettingsEntry['rescue'];
  commit(): void;
  rememberUncertain(): void;
};

type OtherGoalClear = 'cleared' | 'none' | 'unavailable';

/** Only the pending-import repository shares device slots with preparation. */
export type LegacyPreparation = {
  prepareUserTakeover(
    deviceId: string, nowMs: number, previous: DeferredObjectiveSettingsEntry | undefined,
  ): PreparedObjectiveTakeover | undefined;
  clearDisplacedUser(deviceId: string, slot: ObjectiveForDeviceRead): OtherGoalClear;
};

export type UserGoalEdit = {
  standing: DeferredObjectiveSettingsEntry['rescue'];
  replace(next: StoredObjectiveEntry): boolean;
  clear(): boolean;
};

/** Commands on the authoritative user roster use the slot that was validated. */
export type UserObjectiveRepository = UserObjectiveReader & {
  editGoal(deviceId: string, slot: TrustedObjectiveSlot, nowMs: number): UserGoalEdit | 'unavailable';
  clearHiddenGoal(deviceId: string, slot: ObjectiveForDeviceRead): OtherGoalClear | 'damaged_key_removed';
  writeGoal(deviceId: string, expected: TrustedObjectiveSlot, entry: StoredObjectiveEntry): boolean;
  removeGoal(deviceId: string, expected: ObjectiveForDeviceRead): boolean;
};

type LegacyObjectiveReader = Pick<ObjectiveSettingsStore, 'get' | 'getKeys'>;
type ObjectiveGoalReadSource = LegacyObjectiveReader | UserObjectiveReader;

export const UNAVAILABLE_USER_OBJECTIVES: UserObjectiveRepository = {
  readGoal: () => ({ state: 'unavailable' }),
  readRoster: () => ({ status: 'unavailable' }),
  editGoal: () => 'unavailable',
  clearHiddenGoal: () => 'unavailable',
  writeGoal: () => false,
  removeGoal: () => false,
};

// Mirror the one-hour abandon window used by the smart-task active-plan,
// history, and priority caches. A transient settings gap keeps the last trusted
// roster, but a persistent outage must eventually stop stale tasks from driving
// lifecycle and control decisions.
const TRUSTED_ROSTER_ABANDON_GRACE_MS = 60 * 60 * 1000;

const perDeviceKey = (deviceId: string): string => `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`;

const deviceIdFromKey = (key: string): string => key.slice(PER_DEVICE_OBJECTIVE_KEY_PREFIX.length);

/**
 * Read one device's persisted objective, or `undefined` when absent or
 * malformed (the normalizer rejects malformed shapes to `null`).
 */
export const readObjectiveForDevice = (
  store: ObjectiveGoalReadSource,
  deviceId: string,
): StoredObjectiveEntry | undefined => {
  const read = readObjectiveForDeviceState(store, deviceId);
  return read.state === 'present' ? read.entry : undefined;
};

export const isUserObjective = (
  entry: DeferredObjectiveSettingsEntry | undefined,
): entry is DeferredObjectiveSettingsEntry & { preparation?: never } => (
  entry !== undefined && entry.preparation === undefined
);

/**
 * Whether the device currently has an OPEN deferred objective (a smart task).
 * Enabled entries always count; disabled future entries also count because the
 * user has paused a still-open task. Disabled past entries do not count — they
 * are completed/abandoned history and must not suppress a fresh held-back
 * rescue forever.
 */
export const hasOpenDeferredObjective = (
  store: ObjectiveGoalReadSource,
  deviceId: string,
  nowMs: number,
): boolean => {
  return readSmartTaskOpen(store, deviceId, nowMs) === 'open';
};

export const normalizeStoredObjectiveEntry = (raw: unknown): StoredObjectiveEntry | undefined => {
  const entry = normalizeDeferredObjectiveSettingsEntry(raw);
  if (!entry || !isUnknownRecord(raw)) return undefined;
  const goalIdentity = entry.preparation === undefined
    ? readGoalIdentity(raw.goalIdentity, entry.deadlineAtMs)
    : undefined;
  return goalIdentity === undefined ? entry : { ...entry, goalIdentity };
};

export type ObjectiveForDeviceRead =
  | { state: 'none' }
  | { state: 'present'; entry: StoredObjectiveEntry }
  | { state: 'unavailable' };

/**
 * One device's objective as a three-state read, for a reader that must not
 * mistake a read gap for "no task": a transient read, or a stored value the
 * normalizer rejects (the store holds something it cannot name), is
 * `unavailable`, never `none`.
 */
export const readObjectiveForDeviceState = (
  store: ObjectiveGoalReadSource,
  deviceId: string,
): ObjectiveForDeviceRead => {
  if ('readGoal' in store) return store.readGoal(deviceId);
  try {
    const raw = store.get(perDeviceKey(deviceId));
    const entry = normalizeStoredObjectiveEntry(raw);
    if (entry) return { state: 'present', entry };
    if (raw !== null && raw !== undefined) return { state: 'unavailable' };
    return objectiveAbsenceIsTrustworthy(store, deviceId) ? { state: 'none' } : { state: 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  }
};

/**
 * Whether the device has a Smart task in progress, as a three-state read: the
 * gate on the device's temperature choice must refuse when it cannot tell, so
 * a transient read is `unavailable`, never `none`.
 */
export const readSmartTaskInProgress = (
  store: ObjectiveGoalReadSource,
  deviceId: string,
  nowMs: number,
): SmartTaskInProgressRead => {
  const read = readObjectiveForDeviceState(store, deviceId);
  const task = resolveUserTaskState(read, nowMs);
  if (task.state === 'unavailable') return 'unavailable';
  return task.state === 'active' ? 'in_progress' : 'none';
};

/**
 * Whether we can TRUST that the device has no objective: the key list resolves
 * and does not contain the device's key. Homey answers a never-written key by
 * leaving it out of `getKeys()`, so an empty list is a trusted absence too. A
 * key list that throws or answers malformed, and a key that is listed but whose
 * value read back `undefined`, return false, so a guarded merge refuses rather
 * than overwrite an objective it could not read.
 */
export const objectiveAbsenceIsTrustworthy = (
  store: Pick<ObjectiveSettingsStore, 'getKeys'>,
  deviceId: string,
): boolean => {
  const keyList = readSettingsKeyList(store);
  return keyList.status === 'resolved' && !keyList.keys.includes(perDeviceKey(deviceId));
};

/** A display roster comes from the same accepted read as the command and planning paths. */
export const readAllObjectives = (store: ObjectiveGoalReadSource): DeferredObjectiveRoster => {
  const read = readDeferredObjectiveRoster(store);
  if (read.status === 'unavailable') throw new Error('Current Smart tasks are unavailable. Try again.');
  return { objectivesByDeviceId: Object.fromEntries(
    Object.entries(read.settings.objectivesByDeviceId)
      .map(([id, { goalIdentity: _private, ...entry }]) => [id, entry]),
  ) };
};

export function projectUserObjectiveRoster(
  read: Extract<DeferredObjectiveRosterRead, { status: 'resolved' }>,
): DeferredObjectiveRoster {
  const userEntries = Object.entries(read.settings.objectivesByDeviceId).filter(([, entry]) => isUserObjective(entry));
  if (userEntries.length === 0) return { objectivesByDeviceId: {} };
  return {
    objectivesByDeviceId: Object.fromEntries(
      userEntries.map(([id, { goalIdentity: _private, ...entry }]) => [id, entry]),
    ),
    goalRevisionsByDeviceId: Object.fromEntries(userEntries.map(([id, entry]) => [id, smartTaskEditRevision(entry)])),
  };
}

export function readUserObjectiveRoster(store: ObjectiveGoalReadSource): DeferredObjectiveRoster | null {
  const read = readDeferredObjectiveRoster(store);
  return read.status === 'resolved' ? projectUserObjectiveRoster(read) : null;
}

export function requireUserObjectiveRoster(store: ObjectiveGoalReadSource): DeferredObjectiveRoster {
  const roster = readUserObjectiveRoster(store);
  if (roster === null) throw new Error('Current Smart tasks are unavailable. Try again.');
  return roster;
}

export type DeferredObjectiveRosterRead = {
  status: 'resolved';
  settings: { objectivesByDeviceId: Record<string, StoredObjectiveEntry> };
} | {
  status: 'unavailable';
};

/**
 * Read the whole objective roster for a decision that must not mistake an SDK
 * read gap for an empty home. The key list is sampled exactly once; a thrown or
 * malformed list, or an unreadable listed objective value, becomes an explicit
 * unavailable result instead of an optimistic empty roster. An empty list is a
 * store with no tasks.
 */
export const readDeferredObjectiveRoster = (
  store: ObjectiveGoalReadSource,
): DeferredObjectiveRosterRead => {
  if ('readRoster' in store) return store.readRoster();
  const keyList = readSettingsKeyList(store);
  if (keyList.status !== 'resolved') return { status: 'unavailable' };
  const byDeviceId = new Map<string, StoredObjectiveEntry>();
  try {
    for (const key of keyList.keys) {
      if (!key.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX)) continue;
      const deviceId = deviceIdFromKey(key).trim();
      if (!deviceId || byDeviceId.has(deviceId)) return { status: 'unavailable' };
      const entry = normalizeStoredObjectiveEntry(store.get(key));
      if (!entry) return { status: 'unavailable' };
      byDeviceId.set(deviceId, entry);
    }
  } catch {
    return { status: 'unavailable' };
  }
  return { status: 'resolved', settings: { objectivesByDeviceId: Object.fromEntries(byDeviceId) } };
};

/**
 * Whether the device has an open Smart task (`isSmartTaskOpen`), for the
 * settings UI's create preview, which must not offer a create the write will
 * refuse. Three states like `readSmartTaskInProgress`: an entry the normalizer
 * rejects, or an absence the key list cannot confirm, is `unavailable`, never
 * `none`, so a read gap never reads as a device free for a new task.
 */
export const readSmartTaskOpen = (
  store: ObjectiveGoalReadSource,
  deviceId: string,
  nowMs: number,
): 'open' | 'none' | 'unavailable' => {
  const read = readObjectiveForDeviceState(store, deviceId);
  const task = resolveUserTaskState(read, nowMs);
  return task.state === 'active' ? 'open' : task.state;
};

/** Paused and awaiting-expiry tasks block a fresh create, but cannot be edited. */
export function resolveUserTaskState(
  read: ObjectiveForDeviceRead, nowMs: number,
): { state: 'unavailable' | 'none' | 'open' } | { state: 'active'; entry: StoredObjectiveEntry } {
  if (read.state !== 'present') return read;
  if (!isUserObjective(read.entry)) return { state: 'none' };
  if (isSmartTaskInProgress(read.entry, nowMs)) return { state: 'active', entry: read.entry };
  return { state: isSmartTaskOpen(read.entry, nowMs) ? 'open' : 'none' };
}

function isListedUnreadableLegacyGoal(settings: LegacyObjectiveReader, deviceId: string): boolean {
  const key = perDeviceKey(deviceId);
  const keys = readSettingsKeyList(settings);
  if (keys.status !== 'resolved' || !keys.keys.includes(key)) return false;
  try {
    return normalizeStoredObjectiveEntry(settings.get(key)) === undefined;
  } catch {
    return false;
  }
}

/** Bind only while boot has verified pending first import and selected the legacy owner. */
export function bindLegacyUserObjectiveRepository(
  settings: ObjectiveSettingsStore, onChange?: () => void, readPreparation?: () => LegacyPreparation | undefined,
): UserObjectiveRepository {
  const readGoal = (deviceId: string) => readObjectiveForDeviceState(settings, deviceId);
  const repository: UserObjectiveRepository = {
    readGoal,
    readRoster: () => readDeferredObjectiveRoster(settings),
    editGoal(deviceId, slot, nowMs) {
      const previous = slot.state === 'present' ? slot.entry : undefined;
      try {
        const owner = readPreparation?.();
        if (readPreparation && !owner) return 'unavailable';
        const takeover = owner?.prepareUserTakeover(deviceId, nowMs, previous);
        const write = (next?: StoredObjectiveEntry) => {
          try {
            const saved = next ? repository.writeGoal(deviceId, slot, next) : repository.removeGoal(deviceId, slot);
            if (!saved) return false;
          } catch (error) {
            // A settings listener can throw after persistence. Confirm the result before taking over.
            if (takeover) checkLegacyWrite(takeover, readGoal(deviceId), next);
            throw error;
          }
          takeover?.commit();
          return true;
        };
        return {
          standing: isUserObjective(previous) ? previous.rescue : takeover?.rescue,
          replace: write, clear: () => write(),
        };
      } catch (error) {
        getLogger('deferred_objectives').error({
          event: 'mode_preparation_takeover_read_failed', deviceId, err: normalizeError(error),
        });
        return 'unavailable';
      }
    },
    clearHiddenGoal(deviceId, slot) {
      const owner = readPreparation?.();
      if (readPreparation && !owner) return 'unavailable';
      // A damaged key can be removed only when preparation confirms no
      // participant owns it. A displaced task needs a matching visible leg.
      const result = owner?.clearDisplacedUser(deviceId, slot) ?? 'none';
      if (result !== 'none' || slot.state !== 'unavailable') return result;
      return repository.removeGoal(deviceId, slot) ? 'damaged_key_removed' : 'unavailable';
    },
    writeGoal: (deviceId, expected, entry) => {
      if (!sameJson(readGoal(deviceId), expected)) return false;
      settings.set(perDeviceKey(deviceId), entry);
      onChange?.();
      return true;
    },
    removeGoal: (deviceId, expected) => {
      const matches = expected.state === 'unavailable'
        ? isListedUnreadableLegacyGoal(settings, deviceId) : sameJson(readGoal(deviceId), expected);
      if (!matches) return false;
      settings.unset(perDeviceKey(deviceId));
      onChange?.();
      return true;
    },
  };
  return repository;
}

function checkLegacyWrite(
  takeover: PreparedObjectiveTakeover, read: ObjectiveForDeviceRead, expected: StoredObjectiveEntry | undefined,
): void {
  if (read.state === 'unavailable') takeover.rememberUncertain();
  else if (read.state === 'none' ? expected === undefined : sameJson(
    read.entry, normalizeStoredObjectiveEntry(expected),
  )) takeover.commit();
}

export type TrustedObjectiveSettingsReader = () => DeferredObjectiveRoster | undefined;

/**
 * Runtime roster reader for control decisions. A healthy read replaces the
 * cached semantic settings snapshot; a thrown/malformed/partial SDK read keeps
 * the last trusted roster for one abandon-grace window. A persistent outage
 * then resolves to explicit unavailability (`undefined`) until a healthy read
 * recovers. Before the first trusted snapshot, unavailability is explicit
 * immediately so callers skip the cycle instead of treating the home as having
 * no tasks.
 */
export const createTrustedDeferredObjectiveSettingsReader = (
  source: ObjectiveGoalReadSource | (() => ObjectiveGoalReadSource),
  now: () => number,
): TrustedObjectiveSettingsReader => {
  let accepted: { roster: DeferredObjectiveRoster; atMs: number } | undefined;
  return () => {
    const nowMs = now();
    if (!Number.isFinite(nowMs)) return undefined;
    const roster = readDeferredObjectiveRoster(typeof source === 'function' ? source() : source);
    if (roster.status === 'resolved') {
      accepted = { roster: roster.settings, atMs: nowMs };
      return roster.settings;
    }
    if (accepted === undefined) return undefined;
    const ageMs = nowMs - accepted.atMs;
    return ageMs >= 0 && ageMs < TRUSTED_ROSTER_ABANDON_GRACE_MS ? accepted.roster : undefined;
  };
};

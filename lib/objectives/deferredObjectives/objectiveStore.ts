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

/**
 * The settings store as objective code reads it. Its `deferred_objective.<deviceId>`
 * keys are the user goal import's source.
 */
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

/** Commands on the authoritative user roster use the slot that was validated. */
export type UserObjectiveRepository = UserObjectiveReader & {
  writeGoal(deviceId: string, expected: TrustedObjectiveSlot, entry: StoredObjectiveEntry): boolean;
  removeGoal(deviceId: string, expected: ObjectiveForDeviceRead): boolean;
};

export const UNAVAILABLE_USER_OBJECTIVES: UserObjectiveRepository = {
  readGoal: () => ({ state: 'unavailable' }),
  readRoster: () => ({ status: 'unavailable' }),
  writeGoal: () => false,
  removeGoal: () => false,
};

// Mirror the one-hour abandon window used by the smart-task active-plan,
// history, and priority caches. A transient settings gap keeps the last trusted
// roster, but a persistent outage must eventually stop stale tasks from driving
// lifecycle and control decisions.
const TRUSTED_ROSTER_ABANDON_GRACE_MS = 60 * 60 * 1000;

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
  store: UserObjectiveReader,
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
 * Whether the device has a Smart task in progress, as a three-state read: the
 * gate on the device's temperature choice must refuse when it cannot tell, so
 * a transient read is `unavailable`, never `none`.
 */
export const readSmartTaskInProgress = (
  store: UserObjectiveReader,
  deviceId: string,
  nowMs: number,
): SmartTaskInProgressRead => {
  const read = store.readGoal(deviceId);
  const task = resolveUserTaskState(read, nowMs);
  if (task.state === 'unavailable') return 'unavailable';
  return task.state === 'active' ? 'in_progress' : 'none';
};

/** A display roster comes from the same accepted read as the command and planning paths. */
export const readAllObjectives = (store: UserObjectiveReader): DeferredObjectiveRoster => {
  const read = store.readRoster();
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

export function readUserObjectiveRoster(store: UserObjectiveReader): DeferredObjectiveRoster | null {
  const read = store.readRoster();
  return read.status === 'resolved' ? projectUserObjectiveRoster(read) : null;
}

export function requireUserObjectiveRoster(store: UserObjectiveReader): DeferredObjectiveRoster {
  const roster = readUserObjectiveRoster(store);
  if (roster === null) throw new Error('Current Smart tasks are unavailable. Try again.');
  return roster;
}

export type DeferredObjectiveRosterRead = {
  status: 'resolved';
  settings: { objectivesByDeviceId: Record<string, StoredObjectiveEntry> };
  /** Read the verified cutover for the current history run from this roster snapshot. */
  readImportedHistoryCutover?(deviceId: string): number | undefined;
} | {
  status: 'unavailable';
};

/**
 * Whether the device has an open Smart task (`isSmartTaskOpen`), for the
 * settings UI's create preview, which must not offer a create the write will
 * refuse. Three states like `readSmartTaskInProgress`: an unavailable read is
 * `unavailable`, never `none`, so a read gap never reads as a device free for a
 * new task.
 */
export const readSmartTaskOpen = (
  store: UserObjectiveReader,
  deviceId: string,
  nowMs: number,
): 'open' | 'none' | 'unavailable' => {
  const read = store.readGoal(deviceId);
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

export type TrustedObjectiveSettingsReader = () => DeferredObjectiveRoster | undefined;

/**
 * Runtime roster reader for control decisions. A healthy read replaces the
 * cached semantic settings snapshot; an unavailable repository read keeps
 * the last trusted roster for one abandon-grace window. A persistent outage
 * then resolves to explicit unavailability (`undefined`) until a healthy read
 * recovers. Before the first trusted snapshot, unavailability is explicit
 * immediately so callers skip the cycle instead of treating the home as having
 * no tasks.
 */
export const createTrustedDeferredObjectiveSettingsReader = (
  source: () => UserObjectiveReader,
  now: () => number,
): TrustedObjectiveSettingsReader => {
  let accepted: { roster: DeferredObjectiveRoster; atMs: number } | undefined;
  return () => {
    const nowMs = now();
    if (!Number.isFinite(nowMs)) return undefined;
    const roster = source().readRoster();
    if (roster.status === 'resolved') {
      accepted = { roster: roster.settings, atMs: nowMs };
      return roster.settings;
    }
    if (accepted === undefined) return undefined;
    const ageMs = nowMs - accepted.atMs;
    return ageMs >= 0 && ageMs < TRUSTED_ROSTER_ABANDON_GRACE_MS ? accepted.roster : undefined;
  };
};

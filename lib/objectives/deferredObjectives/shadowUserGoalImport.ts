import type { LegacyEnergyCredit } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { AUTHORITY_KEY_PREFIX, type UserdataDatabase } from '../../store/userdataDatabase';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../utils/settingsKeys';
import { readSettingsKeyList } from '../../utils/settingsKeyList';
import { createLegacyEnergyDeliveryReader } from './energyDeliveryStore';
import { samePreparationOrigin } from './activePlanSignature';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { ModePreparationLifecycleStore } from './modePreparationLifecycleStore';
import { isUserObjective, normalizeStoredObjectiveEntry, type ObjectiveSettingsStore } from './objectiveStore';
import {
  createUserGoalStore, legacyGoalFingerprint, migratedUserGoalId, userGoalTableExists,
  type CanonicalUserGoals, type ImportedUserGoal, type UserGoalRosterRead,
} from './userGoalStore';

type LegacyPreparationStore = Pick<ModePreparationLifecycleStore, 'read' | 'clear'>;
type LegacySettingsReader = Pick<ObjectiveSettingsStore, 'get' | 'getKeys'>;

type LegacyUserGoalRead =
  | {
    kind: 'accepted';
    byDeviceId: ReadonlyMap<string, StoredObjectiveEntry>;
    contentKey: string;
    hasDamagedPreparationChain: boolean;
  }
  | { kind: 'source_unavailable' | 'store_unavailable' };

const USER_GOAL_AUTHORITY_KEY = `${AUTHORITY_KEY_PREFIX}user_goals`;
const USER_GOAL_AUTHORITY_VALUE = 'sqlite-v1';

/**
 * Read every `deferred_objective.<deviceId>` key as one source snapshot. The key
 * list is sampled exactly once; a thrown or malformed list, a blank or duplicate
 * device id, or an unreadable listed value leaves the whole source unavailable.
 * An empty list is a source with no tasks.
 */
function readLegacyObjectiveRoster(
  settings: LegacySettingsReader,
): { objectivesByDeviceId: Record<string, StoredObjectiveEntry> } | undefined {
  const keyList = readSettingsKeyList(settings);
  if (keyList.status !== 'resolved') return undefined;
  const byDeviceId = new Map<string, StoredObjectiveEntry>();
  try {
    for (const key of keyList.keys) {
      if (!key.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX)) continue;
      const deviceId = key.slice(PER_DEVICE_OBJECTIVE_KEY_PREFIX.length).trim();
      if (!deviceId || byDeviceId.has(deviceId)) return undefined;
      const entry = normalizeStoredObjectiveEntry(settings.get(key));
      if (!entry) return undefined;
      byDeviceId.set(deviceId, entry);
    }
  } catch {
    return undefined;
  }
  return { objectivesByDeviceId: Object.fromEntries(byDeviceId) };
}

function readLegacyUserGoals(
  settings: LegacySettingsReader, preparation: LegacyPreparationStore,
): LegacyUserGoalRead {
  const roster = readLegacyObjectiveRoster(settings);
  if (!roster) return { kind: 'source_unavailable' };
  let preparationState: ReturnType<LegacyPreparationStore['read']>;
  try {
    preparationState = preparation.read();
  } catch {
    return { kind: 'store_unavailable' };
  }
  const entries = Object.entries(roster.objectivesByDeviceId)
    .sort(([a], [b]) => Number(a > b) - Number(a < b));
  const displaced = new Map(readDisplacedGoals(preparationState));

  const byDeviceId = new Map<string, StoredObjectiveEntry>();
  for (const [deviceId, entry] of entries) {
    if (isUserObjective(entry)) {
      byDeviceId.set(deviceId, entry);
      continue;
    }
    const participant = displaced.get(deviceId);
    if (participant?.displacedUser && samePreparationOrigin(entry.preparation, participant.origin)) {
      byDeviceId.set(deviceId, participant.displacedUser);
    }
  }
  // Both readers have parsed the accepted values into canonical field order.
  return {
    kind: 'accepted', byDeviceId, contentKey: JSON.stringify([entries, preparationState]),
    hasDamagedPreparationChain: preparationState.kind === 'damaged',
  };
}

type DisplacedGoal = { displacedUser: StoredObjectiveEntry | undefined; origin: DeferredObjectivePreparationOrigin };

function readDisplacedGoals(state: ReturnType<LegacyPreparationStore['read']>): readonly (readonly [
  deviceId: string, goal: DisplacedGoal,
])[] {
  if (state.kind === 'empty') return [];
  if (state.kind === 'damaged') {
    return state.recoverableParticipants.map(({ deviceId, displacedUser, origin }) => (
      [deviceId, { displacedUser, origin }] as const
    ));
  }
  return state.chain.participants.map(({ deviceId, displacedUser, leg }) => (
    [deviceId, { displacedUser, origin: leg.link }] as const
  ));
}

function resolveImportedGoal(
  entry: StoredObjectiveEntry, sourceFingerprint: string, nowMs: number, legacyEnergyCredit?: LegacyEnergyCredit,
): ImportedUserGoal {
  if (entry.goalIdentity) return { version: 1, entry, receipt: { kind: 'stamped', sourceFingerprint } };
  const goalIdentity: GoalIdentity = {
    version: 1, id: migratedUserGoalId(sourceFingerprint), revision: 1, startsAtMs: nowMs,
    ...(legacyEnergyCredit === undefined ? {} : { legacyEnergyCredit }),
  };
  return {
    version: 1,
    // Preserve elapsed unstamped entries for offline finalization. A missing
    // historical start does not certify any part of their old window.
    entry: nowMs < entry.deadlineAtMs ? { ...entry, goalIdentity } : entry,
    receipt: { kind: 'migration', sourceFingerprint, firstImportedAtMs: nowMs },
  };
}

/** Why the import could not finish; the old source is left in place for a later attempt. */
export type UserGoalImportPendingReason =
  | 'clock_unavailable' | 'source_unavailable' | 'source_changed' | 'store_unavailable';

type UserGoalImportResult =
  | { kind: 'ready' }
  | { kind: 'pending'; reason: UserGoalImportPendingReason; error?: unknown };

class UserGoalImportInterrupted extends Error {
  constructor(readonly reason: UserGoalImportPendingReason) {
    super(reason);
  }
}

function readAuthorityMark(db: UserdataDatabase) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(USER_GOAL_AUTHORITY_KEY);
}

function readAuthority(db: UserdataDatabase): 'unmarked' | 'canonical' | 'unavailable' {
  if (db.continuity() !== 'verified') return 'unavailable';
  const marker = readAuthorityMark(db);
  if (marker?.value === USER_GOAL_AUTHORITY_VALUE) return 'canonical';
  return marker === undefined ? 'unmarked' : 'unavailable';
}

function writeImportedGoals(
  db: UserdataDatabase,
  goals: ReturnType<typeof createUserGoalStore>,
  before: Extract<UserGoalRosterRead, { kind: 'present' }>,
  source: Extract<LegacyUserGoalRead, { kind: 'accepted' }>,
  nowMs: number,
): void {
  const readLegacyEnergyCredit = createLegacyEnergyDeliveryReader(db);
  for (const [deviceId, entry] of source.byDeviceId) {
    const sourceFingerprint = legacyGoalFingerprint(deviceId, entry);
    const row = before.byDeviceId.get(deviceId);
    if (row && 'receipt' in row && row.receipt.sourceFingerprint === sourceFingerprint) continue;
    // The running tracker and a cold tracker can both adopt the old
    // checkpoint by its key. Keep it in place until the tracker takes it.
    const legacyEnergyCredit = entry.kind === 'energy' && !entry.goalIdentity && nowMs < entry.deadlineAtMs
      ? readLegacyEnergyCredit(deviceId, entry.deadlineAtMs, nowMs) : undefined;
    goals.writeImport(deviceId, resolveImportedGoal(entry, sourceFingerprint, nowMs, legacyEnergyCredit));
  }
  for (const deviceId of before.byDeviceId.keys()) {
    if (!source.byDeviceId.has(deviceId)) goals.remove(deviceId);
  }
}

function runUserGoalImport(
  db: UserdataDatabase, settings: LegacySettingsReader, preparation: LegacyPreparationStore, nowMs: number,
): UserGoalImportResult {
  try {
    // A store opened beside an old quarantined or lost file can finish its
    // continuity in this run; never inside the import's transaction.
    db.settleContinuity();
    const authority = readAuthority(db);
    if (authority === 'canonical') return { kind: 'ready' };
    if (authority === 'unavailable') return { kind: 'pending', reason: 'store_unavailable' };
    if (!Number.isFinite(nowMs) || nowMs < 0) return { kind: 'pending', reason: 'clock_unavailable' };
    const source = readLegacyUserGoals(settings, preparation);
    if (source.kind !== 'accepted') return { kind: 'pending', reason: source.kind };

    const goals = createUserGoalStore(db);
    return db.durableTransaction((): UserGoalImportResult => {
      const current = readAuthority(db);
      if (current === 'canonical') return { kind: 'ready' };
      if (current === 'unavailable') return { kind: 'pending', reason: 'store_unavailable' };
      const before = goals.readAll();
      if (before.kind === 'unavailable' || [...before.byDeviceId.values()].some((row) => 'kind' in row)) {
        return { kind: 'pending', reason: 'store_unavailable' };
      }
      writeImportedGoals(db, goals, before, source, nowMs);
      const latest = readLegacyUserGoals(settings, preparation);
      if (latest.kind !== 'accepted') throw new UserGoalImportInterrupted(latest.kind);
      if (latest.contentKey !== source.contentKey) throw new UserGoalImportInterrupted('source_changed');
      if (source.hasDamagedPreparationChain) preparation.clear();
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        .run(USER_GOAL_AUTHORITY_KEY, USER_GOAL_AUTHORITY_VALUE);
      return { kind: 'ready' };
    });
  } catch (error) {
    if (error instanceof UserGoalImportInterrupted) return { kind: 'pending', reason: error.reason };
    return { kind: 'pending', reason: 'store_unavailable', error };
  }
}

export type UserGoalAuthority =
  | { kind: 'canonical'; goals: CanonicalUserGoals }
  | { kind: 'unavailable'; reason: UserGoalImportPendingReason; error?: unknown };

/**
 * Import the old Smart task source once and answer which store owns user
 * goals. The canonical writer never consults legacy settings. Until the import
 * has marked the store, Smart tasks are `unavailable`: the store is not
 * continuous, or the old settings source could not be read whole, the clock
 * was not usable, or the source changed while it was imported. A failed
 * attempt writes nothing, and the old source is left in place, so the
 * attempt can simply be repeated (`UserGoalAuthorityOwner` does).
 */
export function resolveUserGoalAuthority(
  db: UserdataDatabase | undefined, settings: LegacySettingsReader, preparation: LegacyPreparationStore, nowMs: number,
): UserGoalAuthority {
  if (!db) return { kind: 'unavailable', reason: 'store_unavailable' };
  try {
    const imported = runUserGoalImport(db, settings, preparation, nowMs);
    if (imported.kind === 'pending') {
      const { reason, error } = imported;
      return { kind: 'unavailable', reason, ...(error === undefined ? {} : { error }) };
    }
    return readAuthority(db) === 'canonical' && userGoalTableExists(db)
      ? { kind: 'canonical', goals: createUserGoalStore(db).canonical }
      : { kind: 'unavailable', reason: 'store_unavailable' };
  } catch (error) {
    return { kind: 'unavailable', reason: 'store_unavailable', error };
  }
}

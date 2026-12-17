import { getLogger } from '../../logging/logger';
import { AUTHORITY_KEY_PREFIX, type UserdataDatabase } from '../../store/userdataDatabase';
import { normalizeError } from '../../utils/errorUtils';
import { samePreparationOrigin } from './activePlanSignature';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { ModePreparationLifecycleStore, ModePreparationParticipant } from './modePreparationLifecycleStore';
import { isUserObjective, readDeferredObjectiveRoster, type ObjectiveSettingsStore } from './objectiveStore';
import {
  createUserGoalStore, legacyGoalFingerprint, migratedUserGoalId, userGoalTableExists,
  type CanonicalUserGoals, type ImportedUserGoal,
} from './userGoalStore';

type PreparationChainReader = Pick<ModePreparationLifecycleStore, 'read'>;
type LegacySettingsReader = Pick<ObjectiveSettingsStore, 'get' | 'getKeys'>;

type LegacyUserGoalRead =
  | { kind: 'accepted'; byDeviceId: ReadonlyMap<string, StoredObjectiveEntry>; contentKey: string }
  | { kind: 'source_unavailable' | 'store_unavailable' };

const logger = getLogger('deferred_objectives');
const USER_GOAL_AUTHORITY_KEY = `${AUTHORITY_KEY_PREFIX}user_goals`;
const USER_GOAL_AUTHORITY_VALUE = 'sqlite-v1';

function readLegacyUserGoals(
  settings: LegacySettingsReader, preparation: PreparationChainReader,
): LegacyUserGoalRead {
  const roster = readDeferredObjectiveRoster(settings);
  if (roster.status !== 'resolved') return { kind: 'source_unavailable' };
  let preparationState: ReturnType<PreparationChainReader['read']>;
  try {
    preparationState = preparation.read();
  } catch {
    return { kind: 'store_unavailable' };
  }
  if (preparationState.kind === 'damaged') return { kind: 'source_unavailable' };
  const entries = Object.entries(roster.settings.objectivesByDeviceId)
    .sort(([a], [b]) => Number(a > b) - Number(a < b));
  const displaced = new Map<string, ModePreparationParticipant>(preparationState.kind === 'accepted'
    ? preparationState.chain.participants.map((participant) => [participant.deviceId, participant]) : []);

  const byDeviceId = new Map<string, StoredObjectiveEntry>();
  for (const [deviceId, entry] of entries) {
    if (isUserObjective(entry)) {
      byDeviceId.set(deviceId, entry);
      continue;
    }
    const participant = displaced.get(deviceId);
    if (participant?.displacedUser && samePreparationOrigin(entry.preparation, participant.leg.link)) {
      byDeviceId.set(deviceId, participant.displacedUser);
    }
  }
  // Both readers have parsed the accepted values into canonical field order.
  return { kind: 'accepted', byDeviceId, contentKey: JSON.stringify([entries, preparationState]) };
}

function resolveImportedGoal(entry: StoredObjectiveEntry, sourceFingerprint: string, nowMs: number): ImportedUserGoal {
  if (entry.goalIdentity) return { version: 1, entry, receipt: { kind: 'stamped', sourceFingerprint } };
  const goalIdentity: GoalIdentity = {
    version: 1, id: migratedUserGoalId(sourceFingerprint), revision: 1, startsAtMs: nowMs,
  };
  return {
    version: 1,
    // Preserve elapsed unstamped entries for offline finalization. A missing
    // historical start does not certify any part of their old window.
    entry: nowMs < entry.deadlineAtMs ? { ...entry, goalIdentity } : entry,
    receipt: { kind: 'migration', sourceFingerprint, firstImportedAtMs: nowMs },
  };
}

export type UserGoalShadowResult =
  | { kind: 'ready' }
  | { kind: 'pending'; reason: 'clock_unavailable' | 'source_unavailable' | 'source_changed' | 'store_unavailable' };

type PendingImportReason = Extract<UserGoalShadowResult, { kind: 'pending' }>['reason'];

class UserGoalImportInterrupted extends Error {
  constructor(readonly reason: PendingImportReason) {
    super(reason);
  }
}

function readAuthorityMark(db: UserdataDatabase) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(USER_GOAL_AUTHORITY_KEY);
}

function readAuthority(db: UserdataDatabase): 'unmarked' | 'canonical' | 'unavailable' {
  if (db.continuity !== 'verified') return 'unavailable';
  const marker = readAuthorityMark(db);
  if (marker?.value === USER_GOAL_AUTHORITY_VALUE) return 'canonical';
  return marker === undefined ? 'unmarked' : 'unavailable';
}

function runUserGoalImport(
  db: UserdataDatabase, settings: LegacySettingsReader, preparation: PreparationChainReader, nowMs: number,
  mode: 'shadow' | 'cutover',
): UserGoalShadowResult {
  try {
    const authority = readAuthority(db);
    if (authority === 'canonical') return { kind: 'ready' };
    if (authority === 'unavailable') return { kind: 'pending', reason: 'store_unavailable' };
    if (!Number.isFinite(nowMs) || nowMs < 0) return { kind: 'pending', reason: 'clock_unavailable' };
    const source = readLegacyUserGoals(settings, preparation);
    if (source.kind !== 'accepted') return { kind: 'pending', reason: source.kind };

    const goals = createUserGoalStore(db);
    const transaction = mode === 'cutover' ? db.durableTransaction : db.transaction;
    return transaction((): UserGoalShadowResult => {
      const current = readAuthority(db);
      if (current === 'canonical') return { kind: 'ready' };
      if (current === 'unavailable') return { kind: 'pending', reason: 'store_unavailable' };
      const before = goals.readAll();
      if (before.kind === 'unavailable' || [...before.byDeviceId.values()].some((row) => 'kind' in row)) {
        return { kind: 'pending', reason: 'store_unavailable' };
      }
      for (const [deviceId, entry] of source.byDeviceId) {
        const sourceFingerprint = legacyGoalFingerprint(deviceId, entry);
        const row = before.byDeviceId.get(deviceId);
        if (row && 'receipt' in row && row.receipt.sourceFingerprint === sourceFingerprint) continue;
        goals.writeImport(deviceId, resolveImportedGoal(entry, sourceFingerprint, nowMs));
      }
      for (const deviceId of before.byDeviceId.keys()) {
        if (!source.byDeviceId.has(deviceId)) goals.remove(deviceId);
      }
      const latest = readLegacyUserGoals(settings, preparation);
      if (latest.kind !== 'accepted') throw new UserGoalImportInterrupted(latest.kind);
      if (latest.contentKey !== source.contentKey) throw new UserGoalImportInterrupted('source_changed');
      if (mode === 'cutover') {
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
          .run(USER_GOAL_AUTHORITY_KEY, USER_GOAL_AUTHORITY_VALUE);
      }
      return { kind: 'ready' };
    });
  } catch (error) {
    if (error instanceof UserGoalImportInterrupted) return { kind: 'pending', reason: error.reason };
    logger.error({ event: 'user_goal_import_failed', mode, err: normalizeError(error) });
    return { kind: 'pending', reason: 'store_unavailable' };
  }
}

/** Refresh the shadow at boot while settings and the preparation chain retain ownership. */
export function refreshUserGoalShadow(
  db: UserdataDatabase, settings: LegacySettingsReader, preparation: PreparationChainReader, nowMs: number,
): UserGoalShadowResult {
  return runUserGoalImport(db, settings, preparation, nowMs, 'shadow');
}

export type UserGoalAuthority =
  | { kind: 'canonical'; goals: CanonicalUserGoals }
  | { kind: 'legacy' }
  | { kind: 'unavailable' };

/** Bind this answer once during boot. The canonical writer never consults legacy settings. */
export function resolveUserGoalAuthority(
  db: UserdataDatabase | undefined, settings: LegacySettingsReader, preparation: PreparationChainReader, nowMs: number,
): UserGoalAuthority {
  if (!db) return { kind: 'unavailable' };
  try {
    if (db.continuity === 'pending') {
      return readAuthorityMark(db) === undefined ? { kind: 'legacy' } : { kind: 'unavailable' };
    }
    const imported = runUserGoalImport(db, settings, preparation, nowMs, 'cutover');
    if (imported.kind === 'pending' && imported.reason === 'store_unavailable') return { kind: 'unavailable' };
    const authority = readAuthority(db);
    if (authority === 'canonical') {
      return userGoalTableExists(db) ? { kind: 'canonical', goals: createUserGoalStore(db).canonical }
        : { kind: 'unavailable' };
    }
    return authority === 'unmarked' && imported.kind === 'pending' ? { kind: 'legacy' } : { kind: 'unavailable' };
  } catch (error) {
    logger.error({ event: 'user_goal_authority_unavailable', err: normalizeError(error) });
    return { kind: 'unavailable' };
  }
}

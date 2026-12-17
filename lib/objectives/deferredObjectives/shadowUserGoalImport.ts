import { getLogger } from '../../logging/logger';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import { normalizeError } from '../../utils/errorUtils';
import { samePreparationOrigin } from './activePlanSignature';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { ModePreparationLifecycleStore, ModePreparationParticipant } from './modePreparationLifecycleStore';
import { isUserObjective, readDeferredObjectiveRoster, type ObjectiveSettingsStore } from './objectiveStore';
import { createUserGoalStore, legacyGoalFingerprint, migratedUserGoalId, type ImportedUserGoal } from './userGoalStore';

type PreparationChainReader = Pick<ModePreparationLifecycleStore, 'read'>;
type LegacySettingsReader = Pick<ObjectiveSettingsStore, 'get' | 'getKeys'>;

type AcceptedLegacyUserGoals = {
  byDeviceId: ReadonlyMap<string, StoredObjectiveEntry>;
  contentKey: string;
};

const logger = getLogger('deferred_objectives');

function readLegacyUserGoals(
  settings: LegacySettingsReader, preparation: PreparationChainReader,
): AcceptedLegacyUserGoals | undefined {
  const roster = readDeferredObjectiveRoster(settings);
  if (roster.status !== 'resolved') return undefined;
  let preparationState: ReturnType<PreparationChainReader['read']>;
  try {
    preparationState = preparation.read();
  } catch {
    return undefined;
  }
  if (preparationState.kind === 'damaged') return undefined;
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
  return { byDeviceId, contentKey: JSON.stringify([entries, preparationState]) };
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

class UserGoalSourceGap extends Error {
  constructor(readonly reason: 'source_unavailable' | 'source_changed') {
    super(reason);
  }
}

/** Refresh the shadow at boot while settings and the preparation chain retain ownership. */
export function refreshUserGoalShadow(
  db: UserdataDatabase, settings: LegacySettingsReader, preparation: PreparationChainReader, nowMs: number,
): UserGoalShadowResult {
  if (!Number.isFinite(nowMs) || nowMs < 0) return { kind: 'pending', reason: 'clock_unavailable' };
  const source = readLegacyUserGoals(settings, preparation);
  if (!source) return { kind: 'pending', reason: 'source_unavailable' };
  try {
    const goals = createUserGoalStore(db);
    return db.transaction((): UserGoalShadowResult => {
      const before = goals.readAll();
      if (before.kind === 'unavailable') return { kind: 'pending', reason: 'store_unavailable' };
      for (const [deviceId, entry] of source.byDeviceId) {
        const sourceFingerprint = legacyGoalFingerprint(deviceId, entry);
        if (before.byDeviceId.get(deviceId)?.receipt.sourceFingerprint === sourceFingerprint) continue;
        goals.writeImport(deviceId, resolveImportedGoal(entry, sourceFingerprint, nowMs));
      }
      for (const deviceId of before.byDeviceId.keys()) {
        if (!source.byDeviceId.has(deviceId)) goals.remove(deviceId);
      }
      // PR14 places the single authority mark after this fence, before the
      // transaction commits. The shadow has no ownership side effect.
      const latest = readLegacyUserGoals(settings, preparation);
      if (!latest) throw new UserGoalSourceGap('source_unavailable');
      if (latest.contentKey !== source.contentKey) throw new UserGoalSourceGap('source_changed');
      return { kind: 'ready' };
    });
  } catch (error) {
    if (error instanceof UserGoalSourceGap) return { kind: 'pending', reason: error.reason };
    logger.error({ event: 'user_goal_shadow_import_failed', err: normalizeError(error) });
    return { kind: 'pending', reason: 'store_unavailable' };
  }
}

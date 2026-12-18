import {
  createEmptyDeferredObjectiveRoster,
  normalizeDeferredObjectiveSettingsEntry,
} from '../../../shared-domain/src/settings/deferredObjectiveSettings.ts';
import type { DeferredObjectiveRoster } from '../../../contracts/src/deferredObjectiveSettings.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';

const GOAL_REVISION = /^[a-f0-9]{64}$/;

function readGoalRevisions(raw: unknown, entries: DeferredObjectiveRoster['objectivesByDeviceId']) {
  if (!isUnknownRecord(raw)) return undefined;
  const revisions = Object.entries(raw);
  const valid = revisions.flatMap(([id, revision]) => (
    Object.hasOwn(entries, id) && typeof revision === 'string' && GOAL_REVISION.test(revision)
      ? [[id, revision] as const] : []
  ));
  return valid.length === revisions.length && valid.length === Object.keys(entries).length
    ? Object.fromEntries(valid) : undefined;
}

// Parse the smart-task roster the runtime serves (the bootstrap's
// `deferredObjectives`, `/ui_deferred_objective_settings`): a malformed
// payload reads as no tasks, and a malformed entry is dropped.
export const normalizeDeferredObjectiveRoster = (raw: unknown): DeferredObjectiveRoster => {
  if (!isUnknownRecord(raw)) return createEmptyDeferredObjectiveRoster();
  const entries = raw.objectivesByDeviceId;
  if (!isUnknownRecord(entries)) return createEmptyDeferredObjectiveRoster();

  const objectivesByDeviceId = Object.fromEntries(
    Object.entries(entries).flatMap(([deviceId, entry]) => {
      const normalizedDeviceId = deviceId.trim();
      const normalized = normalizeDeferredObjectiveSettingsEntry(entry);
      return normalizedDeviceId && normalized ? [[normalizedDeviceId, normalized] as const] : [];
    }),
  );
  const goalRevisionsByDeviceId = readGoalRevisions(raw.goalRevisionsByDeviceId, objectivesByDeviceId);
  return goalRevisionsByDeviceId ? { objectivesByDeviceId, goalRevisionsByDeviceId } : { objectivesByDeviceId };
};

/** A live report or edit baseline must not silently drop a task or its revision. */
export function readCompleteSmartTaskRoster(raw: unknown): DeferredObjectiveRoster | null {
  if (!isUnknownRecord(raw) || !isUnknownRecord(raw.objectivesByDeviceId)) return null;
  const normalized = normalizeDeferredObjectiveRoster(raw);
  if (Object.keys(normalized.objectivesByDeviceId).length !== Object.keys(raw.objectivesByDeviceId).length) {
    return null;
  }
  if (raw.goalRevisionsByDeviceId !== undefined && normalized.goalRevisionsByDeviceId === undefined) return null;
  return normalized;
}

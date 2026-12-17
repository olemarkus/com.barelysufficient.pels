import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import type { ObjectiveSettingsStore } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';

/** Seed a legacy setting as input to migration or a pending-authority fixture. */
export function writeLegacyObjective(
  settings: Pick<ObjectiveSettingsStore, 'set'>, deviceId: string, entry: StoredObjectiveEntry,
): void {
  settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`, entry);
}

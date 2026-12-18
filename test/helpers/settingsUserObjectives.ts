// A user-goal repository over `deferred_objective.<deviceId>` settings keys, so
// a test can seed Smart tasks as plain settings values. Production binds the
// canonical userdata repository (`bindCanonicalUserObjectiveRepository`); the
// settings keys are only its one-time import source. The command contract is
// the canonical one: a write or removal applies only over the slot the caller
// read, and an unreadable slot is never removed.
import {
  readDeferredObjectiveRoster, readObjectiveForDeviceState,
  type ObjectiveSettingsStore, type UserObjectiveRepository,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { sameJson } from '../../lib/store/jsonRowTable';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';

const goalKey = (deviceId: string): string => `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`;

export function bindSettingsUserObjectives(
  settings: ObjectiveSettingsStore, onChange?: () => void,
): UserObjectiveRepository {
  const readGoal = (deviceId: string) => readObjectiveForDeviceState(settings, deviceId);
  const repository: UserObjectiveRepository = {
    readGoal,
    readRoster: () => readDeferredObjectiveRoster(settings),
    editGoal: (deviceId, slot) => ({
      standing: slot.state === 'present' ? slot.entry.rescue : undefined,
      replace: (next: StoredObjectiveEntry) => repository.writeGoal(deviceId, slot, next),
      clear: () => repository.removeGoal(deviceId, slot),
    }),
    clearHiddenGoal: () => 'unavailable',
    writeGoal: (deviceId, expected, entry) => {
      if (!sameJson(readGoal(deviceId), expected)) return false;
      settings.set(goalKey(deviceId), entry);
      onChange?.();
      return true;
    },
    removeGoal: (deviceId, expected) => {
      if (expected.state === 'unavailable' || !sameJson(readGoal(deviceId), expected)) return false;
      settings.unset(goalKey(deviceId));
      onChange?.();
      return true;
    },
  };
  return repository;
}

import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';

/** The device's stored objective, or `undefined` when none is stored or it cannot be read. */
export const readStoredObjective = (
  store: Parameters<typeof readObjectiveForDeviceState>[0],
  deviceId: string,
): StoredObjectiveEntry | undefined => {
  const read = readObjectiveForDeviceState(store, deviceId);
  return read.state === 'present' ? read.entry : undefined;
};

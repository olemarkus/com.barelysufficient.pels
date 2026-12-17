import { normalizeDeferredObjectiveSettingsEntry } from '../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';

/** Project partial UI fixture settings into a display roster. */
export const objectiveRosterFor = (
  stored: { objectivesByDeviceId: Record<string, unknown> },
): DeferredObjectiveRoster => ({
  objectivesByDeviceId: Object.fromEntries(Object.entries(stored.objectivesByDeviceId).flatMap(([deviceId, raw]) => {
    const entry = normalizeDeferredObjectiveSettingsEntry(raw);
    return entry ? [[deviceId, entry]] : [];
  })),
});

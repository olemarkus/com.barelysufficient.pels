import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import type { Logger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import { DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK } from '../../utils/settingsKeys';
import { isAbsentSetting } from '../../utils/settingsKeyList';
import type { ObjectiveSettingsStore } from './objectiveStore';
import type { PlanHistoryWatermarkStore } from './planHistoryObservation';

export const createPlanHistoryWatermarkStore = (
  settings: Pick<ObjectiveSettingsStore, 'get' | 'getKeys' | 'set'>,
  logger: Pick<Logger, 'error'>,
): PlanHistoryWatermarkStore => ({
  read: () => {
    const key = DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK;
    try {
      const raw = settings.get(key);
      if (isFiniteNumber(raw) && raw >= 0) return { kind: 'present', atMs: raw };
      if (raw !== null && raw !== undefined) return { kind: 'corrupt' };
      return isAbsentSetting(settings, key, raw) ? { kind: 'absent' } : { kind: 'unavailable' };
    } catch {
      return { kind: 'unavailable' };
    }
  },
  write: (atMs) => {
    try {
      settings.set(DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK, atMs);
      return true;
    } catch (error) {
      logger.error({
        event: 'deferred_objective_observation_watermark_persist_failed',
        err: normalizeError(error),
      });
      return false;
    }
  },
});

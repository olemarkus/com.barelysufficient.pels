import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { createJsonRowTable } from '../../store/jsonRowTable';
import { hasLegacyImportMark, writeLegacyImportMark } from '../../store/legacySettingsImport';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import { isGoalRun } from './goalRun';
import { isSupersededSavedRun } from './planHistoryMeteredRun';
import { createPlanHistoryStore } from './planHistoryStore';
import { deliveryCheckpointKey, type TaskDeliveryCheckpoint, type TaskDeliveryStore } from './taskDeliveryTracker';
import { isTaskDeliveryEvidence } from './taskDeliveryValidation';

const IMPORT_MARK = 'task_delivery_from_history';

const isObservedTarget = (value: unknown): value is NonNullable<TaskDeliveryCheckpoint['observed']> => (
  isUnknownRecord(value) && isFiniteNumber(value.targetValue)
  && (value.objectiveKind === 'temperature' || value.objectiveKind === 'ev_soc' || value.objectiveKind === 'energy')
);

function hasCheckpointIdentity(
  raw: Record<string, unknown>,
): raw is Record<string, unknown> & Pick<TaskDeliveryCheckpoint, 'deviceId' | 'deadlineAtMs' | 'startedAtMs'> {
  return typeof raw.deviceId === 'string' && raw.deviceId.length > 0 && isFiniteNumber(raw.deadlineAtMs)
    && (raw.startedAtMs === undefined || isFiniteNumber(raw.startedAtMs));
}

const readCheckpoint = (raw: unknown, key: string): TaskDeliveryCheckpoint | undefined => {
  if (!isUnknownRecord(raw) || !hasCheckpointIdentity(raw)) return undefined;
  const { deviceId, deadlineAtMs, startedAtMs, observed, evidence, run } = raw;
  if (!isTaskDeliveryEvidence(evidence) || (run !== undefined && !isGoalRun(run))) return undefined;
  if (observed !== undefined && !isObservedTarget(observed)) return undefined;
  const preparation = normalizeDeferredObjectivePreparationOrigin(raw.preparation) ?? undefined;
  if (raw.preparation !== undefined && preparation?.atMs !== deadlineAtMs) return undefined;
  const state = { deviceId, deadlineAtMs, startedAtMs, observed, evidence, run, preparation };
  return deliveryCheckpointKey(state) === key ? state : undefined;
};

function readLegacyCheckpoints(db: UserdataDatabase): TaskDeliveryCheckpoint[] {
  const legacy = createPlanHistoryStore(db);
  const entries = legacy.read()?.entries ?? [];
  return legacy.readMeteredDelivery()
    .filter((state) => !isSupersededSavedRun(state, entries))
    .sort((a, b) => a.startedAtMs - b.startedAtMs)
    .flatMap(({ deliveryEvidence: evidence, ...state }) => {
      // Rows from older builds carry the run's live evidence.
      if (evidence === undefined) return [];
      const observed = state.completion ?? state.capture;
      return [{
        deviceId: state.deviceId, deadlineAtMs: state.deadlineAtMs, preparation: state.preparation,
        startedAtMs: state.startedAtMs, run: state.run,
        observed: observed && { objectiveKind: observed.objectiveKind, targetValue: observed.targetValue },
        evidence,
      }];
    });
}

/** Live evidence owns its checkpoint. The history table is only read during the one-time import. */
export function createTaskDeliveryStore(db: UserdataDatabase): TaskDeliveryStore {
  const table = createJsonRowTable(db, 'deferred_objective_task_delivery', ['goal_key', 'state_json'], readCheckpoint);
  const write = (checkpoints: readonly TaskDeliveryCheckpoint[]): void => {
    table.write(new Map(checkpoints.map((state) => [deliveryCheckpointKey(state), state])));
  };
  return {
    read: () => {
      if (!hasLegacyImportMark(db, IMPORT_MARK)) {
        const checkpoints = readLegacyCheckpoints(db);
        db.transaction(() => {
          write(checkpoints);
          writeLegacyImportMark(db, IMPORT_MARK);
        });
      }
      return db.transaction(() => [...table.read().values()]);
    },
    write: (checkpoints) => db.transaction(() => write(checkpoints)),
  };
}

import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { createJsonRowTable } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import { isGoalRun } from './goalRun';
import { deliveryCheckpointKey, type TaskDeliveryCheckpoint, type TaskDeliveryStore } from './taskDeliveryTracker';
import { isTaskDeliveryEvidence } from './taskDeliveryValidation';
import { isDeferredObjectiveKind } from '../types';

const isObservedTarget = (value: unknown): value is NonNullable<TaskDeliveryCheckpoint['observed']> => (
  isUnknownRecord(value) && isFiniteNumber(value.targetValue)
  && isDeferredObjectiveKind(value.objectiveKind)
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
  const claimedPeriod = raw.claimedPeriod === true ? { claimedPeriod: true as const } : {};
  const state = { deviceId, deadlineAtMs, startedAtMs, observed, evidence, run, preparation, ...claimedPeriod };
  return deliveryCheckpointKey(state) === key ? state : undefined;
};

/** Live evidence owns its checkpoint. */
export function createTaskDeliveryStore(db: UserdataDatabase): TaskDeliveryStore {
  const table = createJsonRowTable(db, 'deferred_objective_task_delivery', ['goal_key', 'state_json'], readCheckpoint);
  const write = (checkpoints: readonly TaskDeliveryCheckpoint[]): void => {
    table.write(new Map(checkpoints.map((state) => [deliveryCheckpointKey(state), state])));
  };
  return {
    read: () => db.transaction(() => [...table.read().values()]),
    write: (checkpoints) => db.transaction(() => write(checkpoints)),
  };
}

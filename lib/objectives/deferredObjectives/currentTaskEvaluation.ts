import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { resolveObjectiveDeviceInputs, type ObjectiveDeviceSource } from '../types';
import { assessTaskProgress } from './taskCompletion';
import type { StoredObjectiveEntry } from './goalIdentity';
import { resolveObjectiveProgress } from './diagnosticProgress';
import type { DeferredObjectiveStallClassificationReader } from './diagnosticTypes';
import type { DeliveredEnergyReader } from './energyDelivery';
import { inactiveTaskEvaluation, type TaskEvaluation } from './taskEvaluation';
import { buildUnallocatedTaskEvaluation } from './taskEvaluationProducer';

/** Undefined means history has not observed this exact obligation, including its kind. */
export type CurrentTaskEvaluationReader = (
  deviceId: string,
  objective: StoredObjectiveEntry,
) => TaskEvaluation | undefined;

type CurrentTaskEvaluationDeps = {
  getDevices: () => ObjectiveDeviceSource[];
  getThermalDirection: (deviceId: string) => ThermalDirection;
  getDeliveredEnergyKWh: DeliveredEnergyReader;
  getStallClassification: DeferredObjectiveStallClassificationReader;
  hasObservedTask: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
};

/** Read completion for the old obligation without allocating or advancing the lifecycle. */
export const createCurrentTaskEvaluationReader = (deps: CurrentTaskEvaluationDeps): CurrentTaskEvaluationReader => (
  deviceId, objective,
) => {
  // A retained run may belong to an older obligation after an unreadable clear.
  // No exact history task means there is no completion snapshot to refresh.
  if (!deps.hasObservedTask(deviceId, objective)) return undefined;
  const device = resolveObjectiveDeviceInputs(deps.getDevices(), deps.getThermalDirection)
    .find((candidate) => candidate.id === deviceId);
  if (device === undefined) {
    return inactiveTaskEvaluation(deviceId, objective.deadlineAtMs, resolveObjectiveTargetValue(objective));
  }
  const progress = resolveObjectiveProgress(objective, device, deps.getDeliveredEnergyKWh);
  const evidence = objective.kind === 'temperature' && progress.reasonCode === null
    ? deps.getStallClassification(deviceId) : undefined;
  return buildUnallocatedTaskEvaluation(deviceId, objective, assessTaskProgress(objective, progress,
    evidence === undefined ? { kind: 'none' } : { kind: 'accepted', evidence }));
};

import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { resolveObjectiveDeviceInputs, type ObjectiveDeviceSource } from '../types';
import type { StoredObjectiveEntry } from './goalIdentity';
import type { DeferredObjectiveStallClassificationReader } from './diagnosticTypes';
import type { DeliveredEnergyReader } from './energyDelivery';
import type { TaskDeviceConstraint } from '../../../packages/contracts/src/taskDelivery';
import { inactiveTaskEvaluation, type TaskEvaluation } from './taskEvaluation';
import { buildUnallocatedTaskEvaluation, captureTaskProgress } from './taskEvaluationProducer';

/** Undefined means the lifecycle has not observed this exact obligation. */
export type CurrentTaskEvaluationReader = (
  deviceId: string,
  objective: StoredObjectiveEntry,
) => TaskEvaluation | undefined;

type CurrentTaskEvaluationDeps = {
  getDevices: () => ObjectiveDeviceSource[];
  getThermalDirection: (deviceId: string) => ThermalDirection;
  getDeliveredEnergyKWh: DeliveredEnergyReader;
  getStallClassification: DeferredObjectiveStallClassificationReader;
  getDeviceConstraint: (deviceId: string) => TaskDeviceConstraint;
  hasObservedTask: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
};

/** Read completion for the old obligation without allocating or advancing the lifecycle. */
export const createCurrentTaskEvaluationReader = (deps: CurrentTaskEvaluationDeps): CurrentTaskEvaluationReader => (
  deviceId, objective,
) => {
  // A retained run may belong to an older obligation after an unreadable clear.
  // A completion refresh requires an exact observed obligation.
  if (!deps.hasObservedTask(deviceId, objective)) return undefined;
  const device = resolveObjectiveDeviceInputs(deps.getDevices(), deps.getThermalDirection)
    .find((candidate) => candidate.id === deviceId);
  const progress = captureTaskProgress({ device, deviceId, objective }, deps);
  if (progress === undefined) {
    return inactiveTaskEvaluation(deviceId, objective.deadlineAtMs, resolveObjectiveTargetValue(objective));
  }
  return buildUnallocatedTaskEvaluation(deviceId, objective, progress);
};

import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { isRestoreAdmissionHoldReason } from '../planContract/planDecisionSemantics';
import type { PlannedTargetCommand } from '../planContract/targetCommand';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlanDevice } from './planTypes';

function resolveTargetPurpose(device: DevicePlanDevice): PlannedTargetCommand['purpose'] {
  if (device.plannedShedTargetKind !== 'target_value') return 'target_update';
  return device.deferredHoldActive && device.nonCapacityHoldShed ? 'task_release' : 'shed_temperature';
}

function keepsComfortTarget(device: DevicePlanDevice): boolean {
  return device.plannedState === 'keep'
    && !device.temporaryTemperatureActive
    && !device.manualTemperatureHold
    && !device.modePreparation
    && !device.temperatureGoalControl
    && !device.objectiveKind
    && !device.deferredHoldActive
    && !device.deferredReleaseIntent
    && !device.surplusAbsorbActive;
}

/** Select the target axis after all stages have settled this build's decision. */
export function buildPlannedTargetCommand(
  device: DevicePlanDevice,
  recordRestoreOnTargetApply: boolean,
): PlannedTargetCommand | undefined {
  if (!isTemperaturePlanDevice(device)) return undefined;
  if (device.waitingForTaskPlan && device.plannedShedTargetKind !== 'target_value') return undefined;
  if (device.reason?.code === PLAN_REASON_CODES.swapPending && device.reason.targetName === null) return undefined;
  if (device.reason && isRestoreAdmissionHoldReason(device.reason)) return undefined;
  const purpose = resolveTargetPurpose(device);
  const comfortTarget = purpose === 'target_update' && !recordRestoreOnTargetApply && keepsComfortTarget(device);
  return {
    deviceId: device.id,
    name: device.name,
    desired: device.plannedTarget,
    purpose,
    ...(comfortTarget ? { comfortTarget: true } : {}),
    recordRestoreOnTargetApply,
    restoreFromTarget: device.currentTarget,
  };
}

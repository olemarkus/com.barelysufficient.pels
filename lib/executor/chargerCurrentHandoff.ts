import { isSteppedLoadCommandInFlight } from '../ports/steppedCommand';
import type { ExecutorCommandContext } from './executorCommandContext';
import type { Actuator } from '../actuator/deviceActuator';
import type { ChargerCurrentHandoff } from '../../packages/planner-types/src/chargerCurrentHandoff';
import { hasPlannedStep, type ExecutionPlan, type PlannedDeviceExecution } from '../planContract/executionPlan';
import { getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { hasBinaryCommand, hasReleaseCommand } from './executablePlan';

export function resolveChargerCurrentHandoff(
  device: PlannedDeviceExecution, actuator: Actuator,
): ChargerCurrentHandoff | undefined {
  const { commands, chargerCurrentHandoff: request } = device;
  if (!request || !actuator.hasChargerCurrentHandoff || !commands.commandAuthority || !hasPlannedStep(commands)
    || hasBinaryCommand(commands) || hasReleaseCommand(commands)) return undefined;
  const { steppedLoad } = commands;
  if (steppedLoad.stepDirection === 'down_only'
    || (steppedLoad.transition && steppedLoad.transition.effectiveTransition !== 'steady')) return undefined;
  const step = getSteppedLoadStep(steppedLoad.steppedLoadProfile, steppedLoad.desired.stepId);
  if (!step || step.id !== request.step.id || step.planningPowerW !== request.step.planningPowerW) return undefined;
  return actuator.hasChargerCurrentHandoff(request) ? request : undefined;
}

export function hasChargerCurrentHandoffWork(plan: ExecutionPlan, actuator: Actuator): boolean {
  if (!actuator.hasChargerCurrentHandoff || plan.meterSilenceStamp !== undefined) return false;
  const transitioning = new Set(plan.chargingPhaseDecisions.map(({ deviceId }) => deviceId));
  return plan.devices.some((device) => !transitioning.has(device.commands.id)
    && resolveChargerCurrentHandoff(device, actuator) !== undefined);
}

export async function applyChargerCurrentHandoff(
  ctx: ExecutorCommandContext, name: string, handoff: ChargerCurrentHandoff,
): Promise<boolean> {
  const deviceId = handoff.deviceId;
  if (!ctx.isAuthorityCurrent() || ctx.pendingBinaryCommandStore.peekActive(deviceId)
    || isSteppedLoadCommandInFlight(ctx.getSteppedLoadCommandSession(deviceId).command?.status)) return false;
  const issuedAt = Date.now();
  if (!(await ctx.actuator.apply(handoff)).requested) return false;
  ctx.recordRestoreActuation(handoff.deviceId, name, issuedAt);
  return true;
}

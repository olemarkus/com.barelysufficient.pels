import { phaseRoomFor } from '../phase/phaseRoom';
import { isReserveAdmitted, resolveReserveAdmission } from '../admission';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import { isPlanDeviceObservedOn } from '../planSteppedLoad';
import { hasOtherDevicesBlockingSteppedRestore } from './coordination';
import { resolveMeterSettlingReason } from './timing';
import { computeRestoreRequirementKw } from './accounting';
import { drawIncludedInMeter } from './availablePowerDevices';
import type { RestoreHeadroomLedger } from './headroomLedger';
import type { RestoreCycle, RestoreDeps } from './types';
import type { ChargerCurrentHandoff } from '../../../packages/planner-types/src/chargerCurrentHandoff';
import type { DevicePlanDevice } from '../planTypes';

export function reservePendingChargerHandoffs(
  ledger: RestoreHeadroomLedger, devices: readonly DevicePlanDevice[], deps: RestoreDeps,
): void {
  const meteredDraw = drawIncludedInMeter(deps);
  for (const device of devices) {
    const handoff = device.chargerCurrentHandoff;
    if (handoff?.state !== 'pending') continue;
    const accountedDrawKw = isMeteredPlanDevice(device)
      ? Math.max(0, Math.min(device.currentDrawKw, meteredDraw(device.id) ?? 0)) : 0;
    const offeredKw = handoff.step.planningPowerW / 1000;
    ledger.commit(device, Math.max(0, offeredKw - accountedDrawKw), offeredKw);
  }
}

function canAdmitHandoff(device: DevicePlanDevice): boolean {
  return device.control.commandAuthority && device.plannedState === 'keep'
    && !device.binaryCommandPending && !device.externalOffHoldActive && !device.surplusOnly
    && isPlanDeviceObservedOn(device);
}

function hasSteadyHandoffStep(device: DevicePlanDevice, stepId: string): boolean {
  return device.reportedStepId === stepId && (device.desiredStepId === undefined || device.desiredStepId === stepId);
}

function admitHandoffPower(
  cycle: RestoreCycle, ledger: RestoreHeadroomLedger, device: DevicePlanDevice, neededKw: number, phaseNeedKw: number,
): boolean {
  const phase = phaseRoomFor(ledger.axes().phase, device.phaseFootprint);
  if (phase.kind === 'on' && phase.kw < phaseNeedKw) return false;
  return isReserveAdmitted(resolveReserveAdmission(
    device, ledger.availableFor(device), neededKw, cycle.headroomReserves,
  ));
}

function recordHandoff(cycle: RestoreCycle, device: DevicePlanDevice, handoff: ChargerCurrentHandoff): void {
  cycle.deviceMap.set(device.id, { ...device, admittedChargerCurrentHandoff: handoff });
}

/** A vehicle can take the rest of a steady charger step as soon as its own limit is raised. */
export function admitChargerCurrentHandoff(cycle: RestoreCycle, ledger: RestoreHeadroomLedger): boolean {
  if (resolveMeterSettlingReason(cycle.timing, cycle.state.actuation.lastRestoreMs) !== null) return false;
  const meteredDraw = drawIncludedInMeter(cycle.deps);
  for (const device of cycle.deviceMap.values()) {
    const handoff = device.chargerCurrentHandoff;
    if (handoff?.state !== 'available' || !canAdmitHandoff(device) || !isMeteredPlanDevice(device)) continue;
    if (!hasSteadyHandoffStep(device, handoff.step.id)) continue;
    if (hasOtherDevicesBlockingSteppedRestore(cycle.deviceMap, device.id, cycle.state.shedDecisions)) continue;
    const accountedDrawKw = Math.max(0, Math.min(device.currentDrawKw, meteredDraw(device.id) ?? 0));
    const gapKw = Math.max(0, handoff.step.planningPowerW / 1000 - accountedDrawKw);
    const neededKw = computeRestoreRequirementKw(
      gapKw, cycle.state.actuation.lastDeviceShedMs[device.id], cycle.timing.nowTs,
    );
    const phaseNeedKw = neededKw + accountedDrawKw;
    if (!admitHandoffPower(cycle, ledger, device, neededKw, phaseNeedKw)) continue;
    ledger.commit(device, neededKw, phaseNeedKw);
    cycle.restoredThisCycle.add(device.id);
    recordHandoff(cycle, device, {
      kind: 'charger_current_handoff', deviceId: device.id, step: handoff.step, accountedDrawKw,
    });
    return true;
  }
  return false;
}

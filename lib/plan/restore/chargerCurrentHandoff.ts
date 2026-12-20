import { isReserveAdmitted, resolveReserveAdmission } from '../admission';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import { isPlanDeviceObservedOn } from '../planSteppedLoad';
import { computeRestoreRequirementKw } from './accounting';
import { drawIncludedInMeter } from './availablePowerDevices';
import type { RestoreHeadroomLedger } from './headroomLedger';
import type { RestoreCycle, RestoreDeps } from './types';
import type { ChargerCurrentHandoff } from '../../ports/chargerCurrentHandoff';
import type { DevicePlanDevice } from '../planTypes';

export function reservePendingChargerHandoffs(
  ledger: RestoreHeadroomLedger, devices: readonly DevicePlanDevice[], deps: RestoreDeps,
): void {
  const meteredDraw = drawIncludedInMeter(deps);
  for (const device of devices) {
    const handoff = device.chargerCurrentHandoff;
    if (handoff?.state !== 'pending' || !isMeteredPlanDevice(device)) continue;
    const accountedDrawKw = Math.max(0, Math.min(device.currentDrawKw, meteredDraw(device.id) ?? 0));
    ledger.commit(device, Math.max(0, handoff.step.planningPowerW / 1000 - accountedDrawKw));
  }
}

function canAdmitHandoff(device: DevicePlanDevice): boolean {
  return device.control.commandAuthority && device.plannedState === 'keep'
    && !device.binaryCommandPending && !device.externalOffHoldActive && !device.surplusOnly
    && isPlanDeviceObservedOn(device);
}

function recordHandoff(cycle: RestoreCycle, device: DevicePlanDevice, handoff: ChargerCurrentHandoff): void {
  cycle.deviceMap.set(device.id, { ...device, admittedChargerCurrentHandoff: handoff });
}

/** A vehicle can take the rest of a steady charger step as soon as its own limit is raised. */
export function admitChargerCurrentHandoff(cycle: RestoreCycle, ledger: RestoreHeadroomLedger): boolean {
  const meteredDraw = drawIncludedInMeter(cycle.deps);
  for (const device of cycle.deviceMap.values()) {
    const handoff = device.chargerCurrentHandoff;
    if (handoff?.state !== 'available' || !canAdmitHandoff(device) || !isMeteredPlanDevice(device)) continue;
    if (device.reportedStepId !== handoff.step.id
      || (device.desiredStepId !== undefined && device.desiredStepId !== handoff.step.id)) continue;
    const accountedDrawKw = Math.max(0, Math.min(device.currentDrawKw, meteredDraw(device.id) ?? 0));
    const gapKw = Math.max(0, handoff.step.planningPowerW / 1000 - accountedDrawKw);
    const neededKw = computeRestoreRequirementKw(
      gapKw, cycle.state.actuation.lastDeviceShedMs[device.id], cycle.timing.nowTs,
    );
    if (!isReserveAdmitted(resolveReserveAdmission(
      device, ledger.availableFor(device), neededKw, cycle.headroomReserves,
    ))) continue;
    ledger.commit(device, neededKw);
    recordHandoff(cycle, device, {
      kind: 'charger_current_handoff', deviceId: device.id, step: handoff.step, accountedDrawKw,
    });
    return true;
  }
  return false;
}

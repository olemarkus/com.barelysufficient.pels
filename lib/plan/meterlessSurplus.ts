import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import { resolvePriceOptimizationConfig } from '../price/priceOptimizer';
import { PHASE_POWER_OFF } from './phase/phasePower';
import type { PlanBuilderDeps } from './planBuilderDeps';
import { resolvePostureExcludeIds } from './planBuilderSurplus';
import { isMeteredPlanDevice } from './planMeteredDevice';
import type { PlanEngineState } from './planState';
import { resolveSurplusEligibility, selectSurplusCandidates, type StorageSurplus } from './planSurplusAbsorb';
import type { PlanInputDevice } from './planTypes';
import { resolveSurplusHold, type SurplusHoldResult } from './shedding/surplusHold';

export type MeterlessSurplus = {
  hold: SurplusHoldResult;
  /** Temperature devices the owner lets take surplus, lifted this cycle or not. */
  liftIds: ReadonlySet<string>;
};

/** A home battery follows its own price plan without a meter, so it takes no part here. */
const NO_STORAGE = { claimants: [], dischargeW: 0 };

/** The draw of the devices PELS manages; the rest of the house is the owner's reserve. */
function managedDrawKw(devices: readonly PlanInputDevice[]): number {
  let totalKw = 0;
  for (const device of devices) {
    if (!isMeteredPlanDevice(device) || !device.control.managed || device.isBatteryOrSolar) continue;
    totalKw += Math.max(0, device.currentDrawKw);
  }
  return totalKw;
}

/**
 * Solar surplus in a home without a whole-home meter. The allocator and the
 * hold are the metered home's own; only the net draw they read is estimated:
 * the power kept for the house and the managed devices' draw, less production.
 */
export function resolveMeterlessSurplus(
  decoration: DeferredDecorationBundle, state: PlanEngineState,
  deps: Pick<PlanBuilderDeps, 'getPriceOptimizationSettings' | 'getNetBeforeDevicesKw'>, nowTs: number,
): MeterlessSurplus {
  const beforeDevicesKw = deps.getNetBeforeDevicesKw(nowTs);
  // Without solar to follow, a saved solar switch gives a device no job.
  const devices = beforeDevicesKw === null ? [] : decoration.admittedDevices;
  const excludeIds = resolvePostureExcludeIds(decoration);
  const settings = deps.getPriceOptimizationSettings();
  const willing = selectSurplusCandidates(
    devices, state, id => resolvePriceOptimizationConfig(settings, id), excludeIds,
  );
  const storage: StorageSurplus = { ...NO_STORAGE, sampledAtMs: nowTs };
  const netKw = (beforeDevicesKw ?? 0) + managedDrawKw(devices);
  resolveSurplusEligibility(willing, state, netKw, 0, storage, nowTs, PHASE_POWER_OFF);
  return {
    hold: resolveSurplusHold(devices, state, excludeIds),
    liftIds: new Set(willing.filter(device => !device.surplusOnly && !device.surplusTracking).map(({ id }) => id)),
  };
}

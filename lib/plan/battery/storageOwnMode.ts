import type { ContinuousStoragePlan, ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import type { LimitHeadroom } from '../planContext';
import type { StorageLeverState } from '../planState';
import type { StorageSurplusOffer } from '../surplusAllocationTypes';
import { heldChargeW, offeredChargeW } from './storageContinuous';
import { isContinuingOwnMode } from './storageHold';
import { deadbandWFor, drawMarginWFor, hasStorageLeverInput, isStorageDrivable, ownChargeWOf } from './storageLadder';
import { meterStoragePowerW } from './storagePowerBasis';
import type { StorageBalance } from './storageReliefTypes';
import type { PlanInputDevice } from '../planTypes';

const conflictsWithBalancing = (reason: ContinuousStoragePlan['reason'] | undefined): boolean => (
  reason === 'charge_grid' || reason === 'export_energy' || reason === 'hold_for_ev'
);

/**
 * Idle siblings can hold energy while the others balance on their own meter.
 * A grid charge or sale would instead give Auto power to counteract, and an
 * EV hold gives it charging load it should not cover.
 */
export function hasConflictingStorageIntent(
  devices: readonly PlanInputDevice[], levers: Readonly<Record<string, StorageLeverState>>, nowTs: number,
): boolean {
  return devices.some((device) => {
    if (!hasStorageLeverInput(device) || device.storage.reading !== 'observed') return false;
    const { storage } = device;
    const plan = storage.continuousPlan;
    if (isStorageDrivable(storage) && plan !== undefined && plan.validUntilMs > nowTs
      && conflictsWithBalancing(plan.reason)) return true;
    // The previous trade may still be reaching the battery or the meter.
    const previous = levers[device.id];
    return conflictsWithBalancing(previous?.continuousReason) && (
      storage.signedPowerW !== 0 || (storage.sent.kind === 'sent' && storage.sent.setpointW !== 0)
    );
  });
}

/** A bidirectional native mode needs permission for both household supply and surplus storage. */
function permitsBothDirections(
  storage: ObservedStorageInput, lever: StorageLeverState,
  previous: StorageLeverState | undefined, deficitCeilingW: number,
): boolean {
  const nativeDischargeW = -storage.range.minW;
  const reserveCeilingW = storage.ownModeDischargeCeilingW ?? Infinity;
  if (storage.deliveryCeilingW <= 0 || reserveCeilingW < nativeDischargeW) return false;
  if (lever.baseline === true) return true;
  const plan = storage.continuousPlan;
  if (plan?.reason !== 'supply_house' && plan?.reason !== 'hold_energy') return false;
  const solarCeilingW = plan.surplusChargeCeilingW ?? Infinity;
  if (!plan.storesSurplus || solarCeilingW < storage.range.maxW) return false;
  return plan.reason === 'supply_house'
    || (deficitCeilingW >= nativeDischargeW
      && (lever.deficitCover === true || isContinuingOwnMode(storage, previous)));
}

function solarChargeFits(
  storage: ObservedStorageInput, offer: StorageSurplusOffer, balance: StorageBalance, phaseRoom: LimitHeadroom,
): boolean {
  const marginW = drawMarginWFor(storage);
  const offeredW = offeredChargeW(heldChargeW(storage, offer), offer, marginW);
  const solarW = Math.min(storage.range.maxW, offeredW);
  // Compare this unit's actual meter share with its funded priority turn, since
  // the offer can also contain the other Auto units' measured charge.
  const nativeSolarW = Math.min(storage.range.maxW, ownChargeWOf(storage) - balance.netImportW - marginW);
  const fundedW = offer.fundedChargeW ?? offer.baselineChargeW;
  const deadbandW = deadbandWFor(storage);
  if (offer.demandAbove !== 'none' && Math.max(nativeSolarW, solarW) >= deadbandW) return false;
  if (fundedW !== undefined && nativeSolarW >= deadbandW && nativeSolarW > fundedW + storage.range.stepW) return false;
  if (solarW < deadbandW) return true;
  const meterW = meterStoragePowerW(storage, balance.sampledAtMs);
  const importCeilingW = balance.headroomW === null ? Infinity : meterW + balance.headroomW - marginW;
  const phaseCeilingW = phaseRoom.kind === 'off' ? Infinity : meterW + Math.max(0, phaseRoom.kw * 1000);
  return solarW <= Math.min(storage.chargeCeilingW, importCeilingW, phaseCeilingW);
}

/** Substitute native balancing only for an unrestricted continuous hold. */
export function followOwnMeter(
  storage: ObservedStorageInput,
  lever: StorageLeverState,
  previous: StorageLeverState | undefined,
  offer: StorageSurplusOffer,
  balance: StorageBalance,
  phaseRoom: LimitHeadroom,
  deficitCeilingW: number,
): StorageLeverState {
  if (!storage.ownModeBalancesMeter || lever.purpose !== 'continuous' || lever.reading.kind !== 'read') return lever;
  if (!permitsBothDirections(storage, lever, previous, deficitCeilingW)) return lever;
  if (!solarChargeFits(storage, offer, balance, phaseRoom)) return lever;
  return {
    ...lever,
    ownMode: true,
    continuousReason: lever.setpointW > 0 ? 'store_solar' : 'supply_house',
    setpointW: storage.signedPowerW,
  };
}

import type { ContinuousStoragePlan, ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import type { StorageLeverState } from '../planState';
import type { StorageSurplusOffer } from '../planSurplusAbsorb';
import { floorStorageSetpointW } from '../../utils/storageSetpoint';
import { storageSetpointToleranceW } from '../../planContract/storageDecision';
import { startContinuousLever } from './storageHold';
import {
  STORAGE_RELIEF_SETTLE_WINDOW_MS, deadbandWFor, drawMarginWFor, isRaiseVisible, ownChargeWOf,
  supportedDischargeCeilingW,
} from './storageLadder';
import type { StorageBalance } from './storageReliefTypes';
import { coverDischargeW, meterStoragePowerW, storagePowerBasisW } from './storagePowerBasis';
import { SURPLUS_TRACK_STEP_MIN_INTERVAL_MS } from '../admission';

function dischargeCredit(
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): Pick<StorageLeverState, 'increaseDecidedAtMs' | 'creditBaseW'> {
  const observedW = Math.max(0, -storagePowerBasisW(storage));
  if (setpointW >= 0) return { increaseDecidedAtMs: nowTs - STORAGE_RELIEF_SETTLE_WINDOW_MS, creditBaseW: 0 };
  if (previous === undefined) return { increaseDecidedAtMs: nowTs, creditBaseW: observedW };
  const requestedW = Math.max(0, -previous.setpointW);
  const open = nowTs - previous.increaseDecidedAtMs < STORAGE_RELIEF_SETTLE_WINDOW_MS;
  const unanswered = requestedW - observedW > storageSetpointToleranceW(previous.setpointW, previous.stepW);
  if (-setpointW <= requestedW || open || unanswered) {
    return { increaseDecidedAtMs: previous.increaseDecidedAtMs, creditBaseW: previous.creditBaseW };
  }
  return { increaseDecidedAtMs: nowTs, creditBaseW: Math.max(observedW, requestedW) };
}

/**
 * The Main-meter export a period may add on top of covering the house, W. Only a
 * selling period carries the owner's ceiling; household supply stops at the
 * house's measured draw. Measured demand can take part or all of a planned
 * sale: the lever never raises discharge to keep a forecast export quantity.
 */
const exportAllowanceW = (plan: ContinuousStoragePlan): number => (
  plan.reason === 'export_energy' ? plan.netExportCeilingW : 0
);

/**
 * The most discharge a period's plan asks for, W. A household-supply period
 * asks for whatever the house draws: its planned power is the forecast of that
 * draw, and a house that draws more than forecast (an oven in an expensive
 * hour) is still the house the period decided to supply, so the measured draw,
 * the delivery ceiling and the reserve bound it instead. The next plan starts
 * from the level the battery reaches. A selling period keeps its planned
 * power: its export is a forecast quantity the lever never raises.
 */
const plannedDischargeW = (plan: ContinuousStoragePlan): number => (
  plan.reason === 'supply_house' ? Number.POSITIVE_INFINITY : -plan.setpointW
);

/** Maximum extra discharge the current economic period could resume after a phase hold. */
export function resolveEconomicResumeIncreaseW(
  storage: ObservedStorageInput,
  heldSetpointW: number,
  nowTs: number,
): number {
  const plan = storage.continuousPlan;
  if (plan === undefined || plan.validUntilMs <= nowTs || plan.setpointW >= 0) return 0;
  const requestedW = Math.min(plannedDischargeW(plan), storage.deliveryCeilingW);
  const alreadyDischargingW = Math.max(0, -Math.max(storage.signedPowerW, heldSetpointW));
  return Math.max(0, requestedW - alreadyDischargingW);
}

/**
 * What the battery's offer leaves for its charge, W: what the consumers ranked
 * above it left, less what the pool already counted of its own charge, plus
 * that charge (`ownChargeW`), less the draw margin. A battery PELS holds
 * counts its charge as the pool did (`heldChargeW`). None while another battery
 * discharges (`StorageSurplusOffer.chargeBlocked`).
 */
export const offeredChargeW = (
  ownChargeW: number,
  offer: Pick<StorageSurplusOffer, 'availableW' | 'addedBackW' | 'chargeBlocked'>,
  marginW: number,
): number => (
  offer.chargeBlocked === true ? 0 : Math.max(0, offer.availableW - offer.addedBackW + ownChargeW - marginW)
);

/**
 * The charge a battery PELS holds is taking that counts as stored surplus, W.
 * Once PELS sent it a setpoint, what the pool added back for it
 * (`StorageSurplusOffer.addedBackW`): its power basis (`storagePowerBasisW`)
 * up to the charge PELS asked for. A battery that charges past a sent
 * setpoint on its own (its own schedule taking over after a lost command)
 * draws that from the grid, not from surplus. Before any setpoint, and for a
 * meter-following battery (set to a mode, not a wattage), its own charge.
 */
export const heldChargeW = (
  storage: ObservedStorageInput,
  offer: Pick<StorageSurplusOffer, 'addedBackW'>,
): number => (
  storage.canSetDischargePower && storage.sent.kind === 'sent'
    ? offer.addedBackW : Math.max(0, storagePowerBasisW(storage))
);

/**
 * The measured export a supply or hold period stores instead of exporting, W.
 * The plan follows the solar forecast, so solar it did not expect would
 * otherwise leave the house while the battery waits or holds. Only when the
 * battery owner judged storing worth more than the export
 * (`storesSurplus`). The allocator uses this request at the battery's own
 * priority turn, before allocating the remainder to lower-ranked consumers.
 * Under the deadband it is 0 W, too little to tell from noise. The next
 * plan replans from the level the battery reaches.
 */
export const opportunisticChargeRequestW = (
  storage: ObservedStorageInput,
  plan: ContinuousStoragePlan,
  offer: StorageSurplusOffer,
  marginW: number,
): number => {
  if (plan.reason !== 'supply_house' && plan.reason !== 'hold_energy' && plan.reason !== 'hold_for_ev') return 0;
  if (!plan.storesSurplus) return 0;
  const offeredW = offeredChargeW(heldChargeW(storage, offer), offer, marginW);
  const absorbW = Math.min(storage.chargeCeilingW, offeredW, plan.surplusChargeCeilingW ?? Infinity);
  return absorbW < deadbandWFor(storage) ? 0 : absorbW;
};

/** Charge already funded at the battery's turn; no lower-ranked claim can spend it again. */
export const absorbedExportW = (
  storage: ObservedStorageInput,
  plan: ContinuousStoragePlan,
  offer: StorageSurplusOffer,
): number => {
  if (plan.reason !== 'supply_house' && plan.reason !== 'hold_energy' && plan.reason !== 'hold_for_ev') return 0;
  if (!plan.storesSurplus) return 0;
  const fundedW = offer.fundedChargeW ?? 0;
  return fundedW < deadbandWFor(storage) ? 0 : fundedW;
};

/** A meter-following mode can cover a measured deficit only when its full output fits. */
function deficitDischargeW(storage: ObservedStorageInput, roomW: number): number {
  const modeW = Math.max(0, -storage.range.minW);
  const dischargeW = storage.canSetDischargePower ? roomW : modeW;
  return dischargeW <= roomW && dischargeW >= deadbandWFor(storage) ? dischargeW : 0;
}

export const continuousLever = (
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  balance: StorageBalance,
  offer: StorageSurplusOffer,
  nowTs: number,
  deficitCeilingW: number,
): StorageLeverState => {
  const plan = storage.continuousPlan;
  if (plan === undefined) throw new Error('A continuous hold requires a battery plan');
  const marginW = drawMarginWFor(storage);
  const dischargeRoomW = coverDischargeW(storage, previous, balance, exportAllowanceW(plan));
  const deficitW = deficitDischargeW(storage, Math.min(deficitCeilingW, dischargeRoomW));
  const scheduledW = plan.setpointW < 0
    ? -Math.min(plannedDischargeW(plan), storage.deliveryCeilingW, dischargeRoomW)
    : Math.min(plan.setpointW, storage.chargeCeilingW);
  const plannedW = deficitW > 0 ? -deficitW : scheduledW;
  // The offer counts the battery's own discharge out of the export, so there
  // is something to store only once the house needs no supply.
  const absorbW = plannedW <= 0 ? absorbedExportW(storage, plan, offer) : 0;
  const desiredW = absorbW > 0 ? absorbW : plannedW;
  // Replacing a discharge with charge must first pay back that discharge;
  // it is not measured room for a new charging load.
  const roomCeilingW = balance.headroomW === null
    ? desiredW
    : Math.max(0, meterStoragePowerW(storage, balance.sampledAtMs) + balance.headroomW - marginW);
  const offeredW = offeredChargeW(heldChargeW(storage, offer), offer, marginW);
  const solarCeilingW = plan.reason === 'store_solar' || offer.demandAbove === 'waiting'
    ? offeredW : storage.chargeCeilingW;
  const fundedW = plan.reason === 'store_solar' ? offer.fundedChargeW ?? Infinity : Infinity;
  const boundedW = desiredW > 0
    ? Math.min(desiredW, roomCeilingW, solarCeilingW, fundedW)
    : desiredW;
  const setpointW = floorStorageSetpointW(Math.max(-storage.deliveryCeilingW, boundedW), storage.range);
  const hold = {
    ...startContinuousLever(storage, previous, setpointW, nowTs),
    ...dischargeCredit(storage, previous, setpointW, nowTs),
  };
  if (deficitW > 0 && setpointW < 0) {
    return { ...hold, continuousReason: 'supply_house', deficitCover: true };
  }
  return { ...hold, continuousReason: plan.reason };
};

/** Keep measured charging and the ranked solar share while deferring an increase from the grid. */
export function deferGridChargeIncrease(
  storage: ObservedStorageInput, lever: StorageLeverState, offer: StorageSurplusOffer,
): StorageLeverState {
  if (lever.purpose !== 'continuous' || lever.continuousReason !== 'charge_grid') return lever;
  const solarW = offeredChargeW(ownChargeWOf(storage), offer, drawMarginWFor(storage));
  const capW = Math.max(0, storage.signedPowerW, solarW);
  if (lever.setpointW <= capW) return lever;
  // On a meter-following surface the maximum is the fixed grid-charge mode.
  const { stepW, maxW } = storage.range;
  const surplusModeW = solarW > 0 && stepW + 1 <= maxW ? stepW : 0;
  const setpointW = storage.canSetDischargePower ? floorStorageSetpointW(capW, storage.range) : surplusModeW;
  return { ...lever, setpointW };
}

/** The solar a hold without a plan stores, W; 0 when there is none to spare (`baselineCoverW` then decides). */
export function baselineSolarChargeW(
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  offer: Pick<StorageSurplusOffer, 'availableW' | 'addedBackW' | 'chargeBlocked'>,
  headroomW: number | null,
  /** When the meter sample `headroomW` comes from was taken, ms. */
  sampledAtMs: number,
  nowTs: number,
): number {
  const marginW = drawMarginWFor(storage);
  const offeredW = offeredChargeW(heldChargeW(storage, offer), offer, marginW);
  const roomW = headroomW === null
    ? storage.chargeCeilingW
    : Math.max(0, meterStoragePowerW(storage, sampledAtMs) + headroomW - marginW);
  const fundedW = Math.min(storage.chargeCeilingW, offeredW, roomW);
  const targetW = fundedW < deadbandWFor(storage) ? 0 : floorStorageSetpointW(fundedW, storage.range);
  if (previous?.baseline !== true || previous.ownMode === true || targetW === 0) return targetW;

  const heldW = Math.max(0, previous.setpointW);
  if (targetW < heldW - marginW) return targetW;
  if (!isRaiseVisible(storage, heldW, targetW)) return heldW;
  return nowTs - previous.chargeRaisedAtMs < SURPLUS_TRACK_STEP_MIN_INTERVAL_MS ? heldW : targetW;
}

/**
 * The discharge a battery PELS holds without a plan delivers, W (0 or less):
 * the house's draw from the grid, as the meter shows it without this battery,
 * less the draw margin (`coverDischargeW`), within its delivery ceiling (which
 * carries its minimum reserve). A meter-following battery sets no wattage,
 * only its discharge mode: it covers the house only when the mode's full
 * output fits within that ceiling (`supportedDischargeCeilingW`), and then its
 * target is that output. Covering the house is PELS's job once it holds the
 * battery, as the battery's own self-consumption mode did.
 */
export function baselineCoverW(
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  balance: StorageBalance,
): number {
  const needW = Math.min(
    coverDischargeW(storage, previous, balance, 0),
    supportedDischargeCeilingW(storage),
  );
  return needW < deadbandWFor(storage) ? 0 : floorStorageSetpointW(-needW, storage.range);
}

/** A hold without a plan: it stores spare solar (`setpointW` > 0) or covers the house (`setpointW` <= 0). */
export function baselineLever(
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): StorageLeverState {
  const hold = startContinuousLever(storage, previous, setpointW, nowTs);
  return {
    ...hold,
    baseline: true,
    chargeRaisedAtMs: previous?.baseline === true && setpointW <= previous.setpointW
      ? previous.chargeRaisedAtMs
      : nowTs,
    continuousReason: setpointW < 0 ? 'supply_house' : 'store_solar',
    ...dischargeCredit(storage, previous, setpointW, nowTs),
  };
}

import type { PhaseFootprint } from '../../../packages/planner-types/src/phaseFootprint';
import type { ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import { STORAGE_SETPOINT_ANSWER_WAIT_MS, storageSetpointToleranceW } from '../../planContract/storageDecision';
import type { StorageLeverState } from '../planState';
import type { StorageBalance } from './storageReliefTypes';
import { drawMarginWFor } from './storageLadder';

/**
 * How long a battery takes to apply a setpoint as far as its own cover goes,
 * ms. A reading dated earlier may predate its response, so the setpoint PELS
 * sent stands for its power until then; a raise waits for a meter sample this
 * long after the last one. A wrong guess here costs the battery one more step
 * and is cut at once. What other consumers may spend waits for the battery's
 * answer instead (`isStorageSetpointAnswered`).
 */
export const STORAGE_RESPONSE_WAIT_MS = 10_000;

const dischargeOf = (setpointW: number): number => Math.max(0, -setpointW);
/** Meter-following commands have no wattage for the observation to answer. */
export const followsOwnMode = (storage: ObservedStorageInput): boolean => storage.sent.kind === 'own_mode';

const chargeOf = (setpointW: number): number => Math.max(0, setpointW);

/**
 * Whether the battery answered the setpoint PELS sent it, as of a meter sample
 * dated `sampledAtMs`. Batteries take seconds to more than half a minute to
 * apply a setpoint, and report on their own schedule: Homey dates a reading
 * only when its value changes. A report after the setpoint that reached it
 * answers it at once. Otherwise its last reading is its answer once
 * `STORAGE_SETPOINT_ANSWER_WAIT_MS` passed since the setpoint went out, by the
 * report's date or the sample's: a battery whose reading does not change is
 * not waited for forever. With nothing sent, and for a meter-following battery
 * (set to a mode, not a wattage), its reading is its answer.
 */
export const isStorageSetpointAnswered = (storage: ObservedStorageInput, sampledAtMs: number): boolean => {
  const { sent } = storage;
  if (sent.kind !== 'sent' || !storage.canSetDischargePower) return true;
  if (Math.max(storage.observedAtMs, sampledAtMs) >= sent.sentAtMs + STORAGE_SETPOINT_ANSWER_WAIT_MS) return true;
  const reachedW = storageSetpointToleranceW(sent.setpointW, storage.range.stepW);
  return storage.observedAtMs >= sent.sentAtMs && Math.abs(storage.signedPowerW - sent.setpointW) <= reachedW;
};

/** When the discharge and the charge were last raised: now, for the one `setpointW` raises. */
export const stampRaises = (
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): Pick<StorageLeverState, 'dischargeRaisedAtMs' | 'chargeIncreasedAtMs'> => {
  const previousW = previous?.setpointW ?? 0;
  return {
    dischargeRaisedAtMs: dischargeOf(setpointW) > dischargeOf(previousW) ? nowTs : previous?.dischargeRaisedAtMs ?? 0,
    chargeIncreasedAtMs: chargeOf(setpointW) > chargeOf(previousW) ? nowTs : previous?.chargeIncreasedAtMs ?? 0,
  };
};

/**
 * `setpointW` with a charge raise held to the previous charge until a meter
 * sample dated `STORAGE_RESPONSE_WAIT_MS` after the last charge increase, W.
 * Raising before then would ask for the same watts twice. A cut, and any
 * discharge, pass unchanged (`coverDischargeW` paces a discharge raise).
 */
export const paceChargeRaiseW = (
  previous: StorageLeverState | undefined,
  setpointW: number,
  sampledAtMs: number,
): number => {
  if (previous === undefined || previous.ownMode === true || setpointW <= 0) return setpointW;
  if (sampledAtMs >= previous.chargeIncreasedAtMs + STORAGE_RESPONSE_WAIT_MS) return setpointW;
  return Math.min(setpointW, chargeOf(previous.setpointW));
};

/**
 * The battery's own power as its cover reads it, W (signed, as
 * `signedPowerW`). Batteries report far less often than the meter, and Homey
 * dates a reading only when its value changes, so a reading's age says nothing
 * about the battery. The setpoint PELS sent (`ObservedStorageInput.sent`) is
 * its power until a reading dated `STORAGE_RESPONSE_WAIT_MS` after it says
 * otherwise, so a battery that reports rarely still follows the meter. A
 * decision the lane has not sent yet (paced, refused) is not the battery's
 * power. A meter-following battery is set to a mode, not a wattage, so its own
 * reading stays its power. A battery that cannot deliver its setpoint is
 * bounded by its delivery ceiling, which the executor learns from where an
 * increase stopped.
 */
export const storagePowerBasisW = (storage: ObservedStorageInput): number => {
  const { sent } = storage;
  if (sent.kind !== 'sent' || !storage.canSetDischargePower) return storage.signedPowerW;
  return storage.observedAtMs >= sent.sentAtMs + STORAGE_RESPONSE_WAIT_MS ? storage.signedPowerW : sent.setpointW;
};

/**
 * The battery's power the meter counts as far as anything else may spend, W
 * (signed). Once the battery answered its setpoint, that is its power basis.
 * Until then the setpoint may land late, and the meter is taken to show the
 * battery's last reading: a pending discharge is still to come off the import
 * it was sent for, so no other battery covers that import as well, and a
 * pending charge still takes its room, so no other consumer is given it.
 */
export const meterStoragePowerW = (storage: ObservedStorageInput, sampledAtMs: number): number => (
  isStorageSetpointAnswered(storage, sampledAtMs) ? storagePowerBasisW(storage) : storage.signedPowerW
);

/** Solar accounting can add back at most the charge the battery has reported. */
export const reportedStorageChargeW = (storage: ObservedStorageInput, sampledAtMs: number): number => (
  Math.max(0, Math.min(storage.signedPowerW, meterStoragePowerW(storage, sampledAtMs)))
);

export type PendingSolarCharge = {
  targetW: number;
  unreportedW: number;
  footprint: PhaseFootprint;
  /** The lesser of the sent target and latest decision while the meter is not importing, W. */
  retentionCeilingW: number;
};

/** A pending solar command is a commitment, not an observation of solar draw. */
export function pendingSolarCharge(
  storage: ObservedStorageInput,
  footprint: PhaseFootprint,
  lever: StorageLeverState | undefined,
  signedNetW: number,
  sampledAtMs: number,
): PendingSolarCharge | undefined {
  const { sent } = storage;
  if (lever?.purpose !== 'continuous' || lever.baseline === true || lever.ownMode === true
    || sent.kind !== 'sent' || sent.setpointW <= 0 || isStorageSetpointAnswered(storage, sampledAtMs)) return undefined;
  const reason = lever.continuousReason;
  if (reason !== 'store_solar' && reason !== 'hold_energy' && reason !== 'supply_house' && reason !== 'hold_for_ev') {
    return undefined;
  }
  const unreportedW = sent.setpointW - reportedStorageChargeW(storage, sampledAtMs);
  if (unreportedW <= 0) return undefined;
  return {
    targetW: sent.setpointW, unreportedW, footprint,
    retentionCeilingW: signedNetW > 0 ? 0 : Math.max(0, Math.min(lever.setpointW, sent.setpointW)),
  };
}

/**
 * The power a battery is expected at once `setpointW` takes effect, as what
 * anything else may spend counts it, W (signed). A battery whose answer showed
 * it did not take the setpoint PELS sent stays at its reading while PELS asks
 * the same again: nothing else waits on a request it is not taking. Any other
 * setpoint is a new request, and is expected to land.
 */
export const expectedStoragePowerW = (
  storage: ObservedStorageInput,
  setpointW: number,
  sampledAtMs: number,
): number => {
  const { sent } = storage;
  if (sent.kind !== 'sent' || !isStorageSetpointAnswered(storage, sampledAtMs)) return setpointW;
  const notTaken = Math.abs(storage.signedPowerW - sent.setpointW)
    > storageSetpointToleranceW(sent.setpointW, storage.range.stepW);
  const sameRequest = Math.abs(setpointW - sent.setpointW) <= storageSetpointToleranceW(sent.setpointW, 0);
  return notTaken && sameRequest ? storage.signedPowerW : setpointW;
};

/**
 * The battery's discharge the meter may already show, W (0 or more): stored
 * energy, never solar. Until the battery answered, a discharge PELS sent may
 * already be on the meter while its report still shows the power before it.
 */
export const storageDischargeOnMeterW = (storage: ObservedStorageInput, sampledAtMs: number): number => {
  const { sent } = storage;
  const pendingW = sent.kind !== 'sent' || isStorageSetpointAnswered(storage, sampledAtMs) ? 0 : -sent.setpointW;
  return Math.max(0, -storage.signedPowerW, -storagePowerBasisW(storage), pendingW);
};

/**
 * The discharge that covers the house's measured import, W (0 or more), before
 * any ceiling: the battery's power basis plus what the meter still imports
 * beyond the draw margin and `allowanceW` (a sale's export ceiling). A raise
 * waits for a meter sample dated `STORAGE_RESPONSE_WAIT_MS` after the last
 * raise, so neither a battery still ramping toward its last step nor a
 * rebuild on the same sample asks again for the same watts; a cut is
 * immediate. Only the meter and PELS's own setpoint decide it, so it works the
 * same however rarely the battery reports.
 */
export const coverDischargeW = (
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  balance: StorageBalance,
  allowanceW: number,
): number => {
  const basisDischargeW = -storagePowerBasisW(storage);
  const errorW = balance.netImportW + allowanceW - drawMarginWFor(storage);
  const coverW = Math.max(0, basisDischargeW + errorW);
  const heldDischargeW = Math.max(0, -(previous?.setpointW ?? 0));
  if (coverW <= heldDischargeW) return coverW;
  const waiting = previous !== undefined && previous.ownMode !== true
    && balance.sampledAtMs < previous.dischargeRaisedAtMs + STORAGE_RESPONSE_WAIT_MS;
  return waiting ? heldDischargeW : coverW;
};

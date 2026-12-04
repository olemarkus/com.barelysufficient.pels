import type { ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import type { StorageLeverState } from '../planState';
import type { StorageBalance } from './storageReliefTypes';
import { drawMarginWFor } from './storageLadder';

/**
 * How long a battery has to answer a new setpoint, ms. A reading dated
 * earlier may predate its response, so the setpoint PELS sent stands for its
 * power until then; a discharge is raised again only once a meter sample
 * this long after its last raise shows the response.
 */
export const STORAGE_RESPONSE_WAIT_MS = 10_000;

/** When the discharge was last raised: now, if `setpointW` raises it. */
export const stampDischargeRaise = (
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): Pick<StorageLeverState, 'dischargeRaisedAtMs'> => {
  const raised = Math.max(0, -setpointW) > Math.max(0, -(previous?.setpointW ?? 0));
  return { dischargeRaisedAtMs: raised ? nowTs : previous?.dischargeRaisedAtMs ?? 0 };
};

/**
 * The battery's power the house balance subtracts from the meter, W (signed,
 * as `signedPowerW`). Batteries report far less often than the meter, and
 * Homey dates a reading only when its value changes, so a reading's age says
 * nothing about the battery. A battery answers the setpoint PELS sent it
 * (`ObservedStorageInput.sent`): that setpoint is its power until a reading
 * dated after the response wait says otherwise. A decision the lane has not
 * sent yet (paced, refused) is not the battery's power. A meter-following
 * battery is set to a mode, not a wattage, so its own reading stays its
 * power. A battery that cannot deliver its setpoint is bounded by its delivery
 * ceiling, which the executor learns from where an increase stopped.
 */
export const storagePowerBasisW = (storage: ObservedStorageInput): number => {
  const { sent } = storage;
  if (sent.kind === 'none' || !storage.canSetDischargePower) return storage.signedPowerW;
  return storage.observedAtMs >= sent.sentAtMs + STORAGE_RESPONSE_WAIT_MS ? storage.signedPowerW : sent.setpointW;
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
  const waiting = previous !== undefined
    && balance.sampledAtMs < previous.dischargeRaisedAtMs + STORAGE_RESPONSE_WAIT_MS;
  return waiting ? heldDischargeW : coverW;
};

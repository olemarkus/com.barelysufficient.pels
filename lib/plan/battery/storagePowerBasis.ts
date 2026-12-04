import type { ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import type { StorageLeverState } from '../planState';
import type { StorageBalance } from './storageReliefTypes';
import { drawMarginWFor } from './storageLadder';

/**
 * How long a battery has to answer a new setpoint, ms. A reading dated
 * earlier may predate its response, so the setpoint stands for its power until
 * then; a discharge is raised again only this long after its last raise.
 */
export const STORAGE_RESPONSE_WAIT_MS = 10_000;

/**
 * When the battery was first asked for `setpointW`, kept while the setpoint is
 * unchanged, and when its discharge was last raised.
 */
export const stampSetpoint = (
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): Pick<StorageLeverState, 'setpointSinceMs' | 'dischargeRaisedAtMs'> => {
  if (previous === undefined) return { setpointSinceMs: nowTs, dischargeRaisedAtMs: setpointW < 0 ? nowTs : 0 };
  if (previous.setpointW === setpointW) {
    return { setpointSinceMs: previous.setpointSinceMs, dischargeRaisedAtMs: previous.dischargeRaisedAtMs };
  }
  const raised = Math.max(0, -setpointW) > Math.max(0, -previous.setpointW);
  return { setpointSinceMs: nowTs, dischargeRaisedAtMs: raised ? nowTs : previous.dischargeRaisedAtMs };
};

/**
 * The battery's power the house balance subtracts from the meter, W (signed,
 * as `signedPowerW`). Batteries report far less often than the meter, and
 * Homey dates a reading only when its value changes, so a reading's age says
 * nothing about the battery. A battery PELS holds answers to the setpoint it
 * was sent: that setpoint is its power until a reading dated after the
 * response wait says otherwise. A meter-following battery is set to a mode,
 * not a wattage, so its own reading stays its power. A battery that cannot
 * deliver its setpoint is
 * bounded by its delivery ceiling, which the executor learns from where an
 * increase stopped.
 */
export const storagePowerBasisW = (
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
): number => {
  if (previous === undefined || previous.reading.kind !== 'read' || !storage.canSetDischargePower) {
    return storage.signedPowerW;
  }
  return storage.observedAtMs >= previous.setpointSinceMs + STORAGE_RESPONSE_WAIT_MS
    ? storage.signedPowerW
    : previous.setpointW;
};

/**
 * The discharge that covers the house's measured import, W (0 or more), before
 * any ceiling: the battery's power basis plus what the meter still imports
 * beyond the draw margin and `allowanceW` (a sale's export ceiling). A raise
 * waits `STORAGE_RESPONSE_WAIT_MS` after the last raise, so a
 * battery still ramping toward its last step is not asked again for the same
 * watts; a cut is immediate. Only the meter and PELS's own setpoint decide it,
 * so it works the same however rarely the battery reports.
 */
export const coverDischargeW = (
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  balance: StorageBalance,
  allowanceW: number,
  nowTs: number,
): number => {
  const basisDischargeW = -storagePowerBasisW(storage, previous);
  const errorW = balance.netImportW + allowanceW - drawMarginWFor(storage);
  const coverW = Math.max(0, basisDischargeW + errorW);
  const heldDischargeW = Math.max(0, -(previous?.setpointW ?? 0));
  if (coverW <= heldDischargeW) return coverW;
  const waiting = previous !== undefined && nowTs - previous.dischargeRaisedAtMs < STORAGE_RESPONSE_WAIT_MS;
  return waiting ? heldDischargeW : coverW;
};

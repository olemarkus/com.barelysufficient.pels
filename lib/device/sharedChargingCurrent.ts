import { resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import type { EvChargingState } from '../../packages/contracts/src/types';

/**
 * Whether a charger's car may take the current its installation shares: not
 * while no car is connected, and not once its car has finished or stopped the
 * session, whatever the charger's switch reads. A charger with no accepted plug
 * state may.
 */
export const mayTakeSharedCurrent = (state: EvChargingState | undefined): boolean => {
  if (state === undefined) return true;
  const action = resolveEvChargeAction(state);
  return action !== 'blocked' && action !== 'offer' && state !== 'plugged_in_car_stopped';
};

/**
 * A charger's target battery level, resolved for the planner.
 *
 * ## Where the charger stops
 *
 * At the lower of the owner's setting and the charge limit the car reports
 * (`resolveEvChargeStop`). A setting that is off or at 100% asks for a full car,
 * so the car's limit alone decides, and a car with neither stops itself. Held at
 * its limit, a car that has nothing to charge gets no more starts: without the
 * hold every start fails at 0 kW and is tried again. It also gets no wall power
 * for heating or cooling the cabin. The limit is the reported one, never one
 * PELS infers from the car's past stops.
 *
 * The hold keeps which of the two set the stop, so the card can name a
 * constraint the owner did not ask for: `car_limit_reached` is a limit below the
 * setting. At a limit equal to the setting the car charged as far as asked, so
 * nothing constrains it and the hold is `target_reached`.
 *
 * ## The resume margin, and why the session high decides it
 *
 * Once a car has reached its target, the charger charges again only after the
 * level falls more than `CHARGE_TARGET_RESUME_MARGIN_PERCENT` (3) points below
 * it (`isChargeTargetReached` in `packages/shared-domain/src/chargeTargetReached.ts`,
 * shared with the device page). That needs to know the car reached the target
 * in this plug session, so a car plugged in at 78% with an 80% target still
 * charges to 80.
 *
 * The answer is the device layer's session high
 * (`DeviceTransport.readChargeSession`, `StateOfChargeSessionHighs`):
 * the highest known level the car has shown since it was plugged in. The device
 * layer owns the state-of-charge session, clears the high at plug-out and starts
 * a new one with each new session, so a new car starts from its own level. It
 * is in memory only; an app restart costs at most one top-up.
 *
 * Two alternatives were rejected:
 * - The charger's own state ("stopped, and within the margin") cannot tell a
 *   car PELS stopped at the target from one plugged in at 78% and not started
 *   yet, or one capacity limiting stopped at 78%. Both would be held short.
 * - The previous plan's hold is plan output. Feeding it back needs a read of
 *   each home's own latest plan, and the device page, which follows the
 *   owner's edits to the target as they are made, could not share it.
 *
 * The high is compared with the CURRENT stop, so raising the target, or the
 * limit in the car, releases the hold. A car that stopped itself just short of
 * its limit counts as having reached it (`carStoppedAtLimitPercent`). A smart
 * task lifts the hold in its booked hours (`chargeTargetHoldLifted`), and
 * plugging out ends it.
 */
import type { ChargeSessionEvidence } from '../../packages/contracts/src/evCarLink';
import type { EvChargeTargetConfig } from '../../packages/contracts/src/types';
import { resolveChargerStopPercent } from '../../packages/shared-domain/src/everydayTarget';
import type {
  ChargeTargetHold,
  DeviceControlPosture,
} from '../../packages/planner-types/src/planInputDevice';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import { isEvPlugStateConnected } from '../../packages/shared-domain/src/evPlugState';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import {
  isChargeTargetReached, resolveReachedCarLimitPercent, type KnownChargeLevel,
} from '../../packages/shared-domain/src/chargeTargetReached';
import type { PlanInputProjectionSource, ToPlanDeviceInput } from './planInputDeviceTypes';

/** The owner reads the hold takes: the charge-target setting and what the car has shown this session. */
type ChargeTargetHoldSource = Pick<PlanInputProjectionSource, 'readChargeSession'> & {
  deviceControl: Pick<PlanInputProjectionSource['deviceControl'], 'getEvChargeTargetConfig'>;
};

const NO_HOLD: ChargeTargetHold = { kind: 'none' };

/** The hold of a connected car whose level is known: its own limit first, then the owner's setting. */
const resolveKnownLevelHold = (
  level: KnownChargeLevel, config: EvChargeTargetConfig | undefined, session: ChargeSessionEvidence | undefined,
): ChargeTargetHold => {
  const limitPercent = resolveReachedCarLimitPercent(level, config, session);
  if (limitPercent !== undefined) {
    return config !== undefined && limitPercent >= config.targetPercent
      ? { kind: 'target_reached', targetPercent: config.targetPercent }
      : { kind: 'car_limit_reached', limitPercent, targetPercent: config?.targetPercent ?? null };
  }
  if (config === undefined) return { kind: 'no_target' };
  const { targetPercent } = config;
  if (!isChargeTargetReached(targetPercent, level.percent, session?.highPercent)) {
    return { kind: 'below_target', targetPercent };
  }
  return resolveChargerStopPercent(config) !== undefined
    ? { kind: 'target_reached', targetPercent } : { kind: 'at_full_target', targetPercent };
};

/**
 * Resolve a charger's target battery level into the hold it asks of the planner
 * (`PlanInputDeviceBase.chargeTargetHold`). The one place the setting, the
 * observed level and the plug state meet; the planner reads only the answer.
 *
 * - Not a charger: no hold.
 * - A device PELS only watches: no hold. The hold is a command, so it needs
 *   `managed && commandAuthority`. Read off the STANDING posture resolved here,
 *   before deferred admission: a smart task that lends authority later in the
 *   cycle is either driving the device (and would lift the hold anyway) or
 *   holding it for its own reasons, and in neither case does the target gain a
 *   lever the owner did not give it.
 * - No car on the cable (`plugged_out`, or a level the session boundary marks
 *   `not_connected`): no hold. Nothing would charge, and "waiting for battery
 *   level" would be a wait with nothing to wait for.
 * - A known level at the car's own reported limit, where that limit is
 *   below the target (or no target below 100% is set): `car_limit_reached`, held.
 * - No target set otherwise: `no_target`, which holds nothing.
 * - A known level at or above the target, or one that reached it this plug
 *   session and stays within the resume margin (`isChargeTargetReached`):
 *   held, naming the target. Except a
 *   100% target on a car that reports no lower limit: a full car that still draws
 *   (heating or cooling the cabin, balancing cells) keeps the charger on, as it
 *   did before the charger had a target. That car is `at_full_target`, which
 *   holds nothing.
 * - A known level below it otherwise: not held, but `below_target`, naming the target, so
 *   starvation can measure a charger PELS keeps from it.
 * - A car with no level for this session yet (`not_reported`, or a charger that
 *   has never reported one): held only when the owner chose not to charge before
 *   the level is known. The default charges to the car's own limit, as a charger
 *   with no target does, and resolves to `level_unknown`, which holds nothing.
 */
export const projectChargeTargetHold = (
  source: ChargeTargetHoldSource,
  device: ToPlanDeviceInput,
  control: DeviceControlPosture,
): ChargeTargetHold => {
  if (!isEvObserved(device)) return NO_HOLD;
  if (!control.managed || !control.commandAuthority) return NO_HOLD;
  if (!isEvPlugStateConnected(device.evChargingState)) return NO_HOLD;
  const config = source.deviceControl.getEvChargeTargetConfig(device.id);
  const level = hasObservedStateOfCharge(device) ? device.stateOfCharge.level : undefined;
  if (level?.kind === 'known') return resolveKnownLevelHold(level, config, source.readChargeSession(device.id));
  if (config === undefined) return { kind: 'no_target' };
  if (level?.reasonCode === 'not_connected') return NO_HOLD;
  return config.chargeBeforeLevelKnown ? { kind: 'level_unknown' } : { kind: 'awaiting_level' };
};

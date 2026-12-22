import { isChargeTargetReached } from '../../../packages/shared-domain/src/chargeTargetReached';
import type { ObjectiveDeviceInput } from '../types';
import { resolveObjectiveProfileSubject, type ObjectiveProfiles } from '../profileLadder';
import { resolveProfileEnergy, type DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import type { DeferredObjectiveEnforcement } from './types';

/**
 * A car's level on a charger, or why no charge can be planned from it. A
 * Smart task reports the reason as its progress.
 */
export type EvChargeLevel = {
  currentPercent: number;
  reasonCode: null;
} | {
  currentPercent: number | null;
  reasonCode: 'objective_invalid_session' | 'objective_waiting_for_car' | 'objective_progress_stale';
};

export const resolveEvChargeLevel = (device: ObjectiveDeviceInput): EvChargeLevel => {
  // "There is no creditable session" is the whole precondition, and the producer
  // has already answered it. Reading the resolved boolean rather than the
  // plug-state keeps the question out of this layer — and the plug-state is not
  // here to read anyway: `toPlanDevice` strips `evChargingState`, so the
  // `isEvSessionInactive(device.evChargingState)` this replaced was a dead
  // branch that never once fired in production. An unplugged charger reported
  // `objective_progress_stale` — a reading problem — for entire task windows.
  //
  // NOT `commandableNow`: that also goes false for `available === false` and for
  // PELS's own binary-command retry back-off, and this code renders as "EV is
  // unplugged — plug in to resume."
  if (device.objectiveSessionInactive) {
    return { currentPercent: null, reasonCode: 'objective_invalid_session' };
  }
  if (device.waitingForCarAssociation) {
    return { currentPercent: null, reasonCode: 'objective_waiting_for_car' };
  }
  const level = device.stateOfCharge?.level;
  if (level === undefined) {
    return { currentPercent: null, reasonCode: 'objective_progress_stale' };
  }
  if (level.kind !== 'known') {
    // The percent is NOT carried through. Reporting a level the producer does
    // not stand behind, alongside the reason it does not, is what let a cached
    // "On track" survive on a device whose reading had gone.
    return {
      currentPercent: null,
      reasonCode: level.reasonCode === 'not_connected'
        ? 'objective_invalid_session'
        : 'objective_progress_stale',
    };
  }
  return { currentPercent: level.percent, reasonCode: null };
};

/**
 * Where a car on a charger stops toward a target: the target, capped by the
 * car's own charge limit when the car stops below it (`atCarLimit` when the car
 * reports a limit at or below the target). A car that stops at 70 % cannot be
 * charged to 80 % by any plan. The limit is reported by the car's Homey app or a
 * Flow and carried with the car's level (`carChargeLimitPercent`); a limit
 * inferred from the car's own stops never caps a charge.
 */
export type EvChargeStop = { percent: number; atCarLimit: boolean };

export const resolveEvChargeStop = (
  device: Pick<ObjectiveDeviceInput, 'stateOfCharge'> | undefined,
  targetPercent: number,
): EvChargeStop => {
  const level = device?.stateOfCharge?.level;
  const carChargeLimitPercent = level?.kind === 'known' ? level.carChargeLimitPercent : undefined;
  return carChargeLimitPercent === undefined
    ? { percent: targetPercent, atCarLimit: false }
    : { percent: Math.min(targetPercent, carChargeLimitPercent), atCarLimit: carChargeLimitPercent <= targetPercent };
};

/**
 * The percent a car on a charger still has to charge to its stop, 0 once it
 * has reached it. Reached is the charge-target rule (`isChargeTargetReached`)
 * against the car's level this plug session
 * (`stateOfChargeSessionHighPercent`): a car that reached the stop holds there
 * while its level drifts within the resume margin, so a percentage task neither
 * reopens nor restarts the charger at a one-point dip, and charges again only
 * once the car falls past the margin.
 */
export const resolveEvRemainingPercent = (
  device: Pick<ObjectiveDeviceInput, 'stateOfChargeSessionHighPercent'>,
  stopPercent: number,
  levelPercent: number,
): number => (
  isChargeTargetReached(stopPercent, levelPercent, device.stateOfChargeSessionHighPercent)
    ? 0 : Math.max(0, stopPercent - levelPercent)
);

/**
 * The energy a car on a charger takes to charge `percent` from `fromPercent`,
 * from the charger's profile subject (`resolveObjectiveProfileSubject`): the
 * configured battery capacity, the learned rate ladder, or the bootstrap rate.
 */
export const resolveEvChargeEnergy = (
  profiles: ObjectiveProfiles,
  device: ObjectiveDeviceInput,
  enforcement: DeferredObjectiveEnforcement,
  percent: number,
  fromPercent: number | undefined,
): DeferredObjectiveEnergyResolution => resolveProfileEnergy(
  profiles, resolveObjectiveProfileSubject(device), 'ev_soc', enforcement, percent, 'increasing', fromPercent,
);

export type EvChargeTowardTarget = Extract<EvChargeLevel, { reasonCode: string }> | {
  reasonCode: null;
  levelPercent: number;
  stop: EvChargeStop;
  /** The percent still to charge, 0 once the car is at its stop. */
  remainingPercent: number;
  energy: DeferredObjectiveEnergyResolution;
};

/**
 * What a charger's car can still take toward `targetPercent`: the stop it
 * reaches (`resolveEvChargeStop`) and the energy from its level now to that
 * stop (`resolveEvChargeEnergy`), or why its level plans nothing
 * (`resolveEvChargeLevel`). An EV Smart task resolves the same answer in its
 * two steps: its progress (`resolveObjectiveProgress`) and its energy
 * (`resolveProgressEnergy`), which a departure tail also asks from a raised
 * level. The managed-load forecast asks it whole, toward the charger's own
 * charge target (`ChargerTargetEvCharge`).
 */
export const resolveEvChargeTowardTarget = (
  profiles: ObjectiveProfiles,
  device: ObjectiveDeviceInput,
  targetPercent: number,
  enforcement: DeferredObjectiveEnforcement,
): EvChargeTowardTarget => {
  const level = resolveEvChargeLevel(device);
  if (level.reasonCode !== null) return level;
  const stop = resolveEvChargeStop(device, targetPercent);
  const remainingPercent = resolveEvRemainingPercent(device, stop.percent, level.currentPercent);
  return {
    reasonCode: null,
    levelPercent: level.currentPercent,
    stop,
    remainingPercent,
    energy: resolveEvChargeEnergy(profiles, device, enforcement, remainingPercent, level.currentPercent),
  };
};

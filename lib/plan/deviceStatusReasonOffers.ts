import type { DeviceStatus } from '../../packages/contracts/src/deviceStatus';
import { formatDeviceReasonUserFacing, PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { formatCarLimitReachedStatus } from '../../packages/shared-domain/src/carChargeLimitCopy';
import { PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS } from '../../packages/shared-domain/src/planStateLabels';
import { isEvPlugStateCommandable } from '../../packages/shared-domain/src/evPlugState';
import {
  CAR_ASSOCIATION_SELECTED_CARS_UNPLUGGED, CAR_ASSOCIATION_TIMED_OUT, WAITING_FOR_CAR_ASSOCIATION,
} from '../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import type { DeviceStatusInput } from './deviceStatusInput';

/**
 * The small facets a device card's reason line can carry beside its text: the
 * actions it offers and a warning tone. Each reads one fact of the device.
 */
export const resolvePhaseSettingOffer = (device: DeviceStatusInput): { offersPhaseSetting?: true } => (
  device.reason.code === PLAN_REASON_CODES.phaseLimit && device.phaseFootprint?.kind === 'unknown'
    ? { offersPhaseSetting: true } : {}
);

export const resolveCarConfirmationOffer = (device: DeviceStatusInput): { offersCarConfirmation?: true } => (
  device.carIdentificationState === 'timed_out' || device.carIdentificationState === 'selected_cars_unplugged'
  || (device.carIdentificationState === 'waiting' && isWaitingForBatteryLevel(device))
    ? { offersCarConfirmation: true } : {}
);

export const isWaitingForBatteryLevel = (device: DeviceStatusInput): boolean => (
  device.reason.code === PLAN_REASON_CODES.awaitingBatteryLevel
  || (mayShowInstallationMemberHold(device) && device.chargeTargetHeld?.kind === 'awaiting_level')
);

// A shared installation’s primary can have an ordinary group posture while
// its own charging switch is held off. An explicit group reason takes precedence.
export const mayShowInstallationMemberHold = (device: DeviceStatusInput): boolean => (
  device.chargingInstallation !== undefined
  && (device.reason.code === PLAN_REASON_CODES.keep
    || (device.reason.code === PLAN_REASON_CODES.inactive && device.evChargingState !== undefined
      && isEvPlugStateCommandable(device.evChargingState)))
);

// A different device reason keeps its line. The confirmation action is still
// available where the car's matching window already closed.
export function resolveCarIdentificationReason(
  device: DeviceStatusInput, reasonText: string | null,
): DeviceStatus['reason'] {
  const state = device.carIdentificationState;
  if (state === 'not_waiting' || (reasonText !== null && reasonText !== '')) return null;
  if (state === 'timed_out') return { text: CAR_ASSOCIATION_TIMED_OUT, tone: 'warning', offersCarConfirmation: true };
  if (state === 'selected_cars_unplugged') {
    return { text: CAR_ASSOCIATION_SELECTED_CARS_UNPLUGGED, offersCarConfirmation: true };
  }
  return { text: WAITING_FOR_CAR_ASSOCIATION };
}

function buildBatteryLevelWaitReason(device: DeviceStatusInput): NonNullable<DeviceStatus['reason']> {
  const identification = resolveCarIdentificationReason(device, null);
  if (identification?.offersCarConfirmation) return identification;
  const offer = resolveCarConfirmationOffer(device);
  const text = PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS;
  if (offer.offersCarConfirmation) return { text, ...offer };
  const action = device.hasSelectedCars
    ? 'Check the car’s battery reading in Homey.'
    : 'Use the Report battery level for charger Flow card.';
  return { text: `${text}. ${action}` };
}

/**
 * The device as its card reads it: a shared charger held off at its car's own
 * charge limit keeps the group's reason in the plan, so the card takes the
 * member's hold as its reason. Nothing is kept from the car, and every part of
 * the card (`Idle`, the fact line, the reason) then follows from one reason.
 */
export const withCarLimitReason = (device: DeviceStatusInput): DeviceStatusInput => {
  const { chargeTargetHeld: held, reason: { code } } = device;
  if (device.chargingInstallation === undefined || held?.kind !== 'car_limit_reached') return device;
  return code === PLAN_REASON_CODES.keep || code === PLAN_REASON_CODES.inactive
    ? { ...device, reason: { code: PLAN_REASON_CODES.carLimitReached, limitPercent: held.limitPercent } } : device;
};

export function resolveBatteryTargetReason(device: DeviceStatusInput): DeviceStatus['reason'] {
  if (isWaitingForBatteryLevel(device)) return buildBatteryLevelWaitReason(device);
  if (device.reason.code === PLAN_REASON_CODES.carLimitReached) {
    return { text: formatCarLimitReachedStatus(device.reason.limitPercent) };
  }
  if (mayShowInstallationMemberHold(device) && device.chargeTargetHeld?.kind === 'target_reached') {
    return { text: formatDeviceReasonUserFacing({
      code: PLAN_REASON_CODES.chargeTargetReached,
      targetPercent: device.chargeTargetHeld.targetPercent,
    }) };
  }
  return null;
}

/** A last-resort relay whose maximum never fits stays off until the owner corrects its setup. */
export const resolveOwnerActionTone = (device: DeviceStatusInput): { tone?: 'warning' } => (
  device.reason.code === PLAN_REASON_CODES.lastResortAboveLimit ? { tone: 'warning' } : {}
);

/**
 * PELS wants the device off and it keeps refusing. The plan asks for no stop
 * while the last refusal waits for its retry.
 */
export const isStopRefused = (device: DeviceStatusInput): boolean => device.execution.stopCommandRefused === true
  && (device.execution.desiredBinary === 'off' || device.commandabilityReason === 'binary_command_refused');

// A failed write and Homey's available/readable observation are independent.
// Keep the device's normal state and replace its reason with the needed action.
export function resolveControlFailureReason(device: DeviceStatusInput, dryRun: boolean): DeviceStatus['reason'] {
  if (dryRun) return null;
  if (isStopRefused(device)) {
    return {
      text: device.isEvCharger
        ? 'The charger refused to pause. Check it in Homey.' : 'The device refused to turn off. Check it in Homey.',
      tone: 'warning',
    };
  }
  if (device.execution.stepCommandRejected) {
    return { text: 'Level change not confirmed. Check the device in Homey.', tone: 'warning' };
  }
  if (device.execution.targetCommandFailing) {
    return { text: 'Temperature change not confirmed. Check the device in Homey.', tone: 'warning' };
  }
  return null;
}

/** The reason line of a started charger whose car takes no power; PELS cannot see which cause applies. */
export const CAR_NOT_TAKING_POWER_REASON_TEXT = 'The car is not taking power. Check its charge limit and schedule, '
  + 'wake it in its app, or replug the cable.';

/**
 * The line of a started charger whose car takes no power. It replaces a line
 * about raising the current, which cannot help that car. A charger PELS is
 * limiting or pausing keeps its own line.
 */
export const resolveCarNotTakingPowerReason = (device: DeviceStatusInput): DeviceStatus['reason'] => (
  device.carNotTakingPower && device.plannedState === 'keep'
    ? { text: CAR_NOT_TAKING_POWER_REASON_TEXT, ...resolveCarConfirmationOffer(device) } : null
);

/** The reason line of a car that charges on less than it is offered; PELS cannot see what limits it. */
export const CAR_DRAWS_BELOW_OFFER_REASON_TEXT = 'The car is drawing less current than the charger offers.';

/**
 * The line of a running charger with nothing else to say. It carries no
 * figures: Activity logs each new line, and the draw moves all the time.
 */
export const resolveCarDrawsBelowOfferReason = (device: DeviceStatusInput): DeviceStatus['reason'] => (
  device.carDrawingBelowOffer && device.plannedState === 'keep' ? { text: CAR_DRAWS_BELOW_OFFER_REASON_TEXT } : null
);

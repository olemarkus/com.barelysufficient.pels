import { getSteppedLoadOffStep, getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import type { DeviceStatus, DeviceStatusCountdown } from '../../packages/contracts/src/deviceStatus';
import { isBuiltInSteppedLoadControlEnabled } from '../device/deviceActionProjection';
import type { UnusedBuiltInControl } from '../ports/unusedBuiltInControl';
import {
  displayStateLabel, displayStateTone, isHoldReasonCode, resolveDisplayStateKind, resolveIntentStateKind,
} from '../../packages/shared-domain/src/planCardGrammar';
import {
  isSatisfiedTemperatureDevice, reportsSatisfiedTemperature,
  type PlanStateKind,
} from '../../packages/shared-domain/src/planStateLabels';
import {
  isCeilingHoldReasonCode, resolveHeldCardReasonLine,
  resolveHeldCardReasonVerb, resolveHeldCardStepView,
} from './planCardReasonLine';
import { formatDeviceReasonUserFacing, PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { resolveFairnessHoldCardLine, resolveSteppedStatusLine, resolveSteppedLevelFact,
  resolveObservedEvDisplayKind, resolveSteppedTemperatureText, resolveCarLimitFact } from './planSteppedCardText';
import { EV_CHARGING_STATE_LABELS, resolveSteppedEvExceptionLabel,
} from '../../packages/shared-domain/src/evChargingStateLabel';
import {
  resolveTemperatureLine, resolveTemperatureReasonLine, resolveBinarySurplusReasonLine,
  formatTemperatureTarget, resolvePlannedTargetTiming, withManualTemperatureHoldReason,
} from './planTemperatureCardText';
import { formatIdleClassificationCopy } from '../observer/idleClassificationCopy';
import { toSimulationReasonLine } from './simulationReasonMood';
import { formatStepDisplayLabel } from '../../packages/shared-domain/src/steppedStepLabel';
import { resolveReportedLoadAfterPauseText, resolveSurplusHoldReportedLoadText,
  readDeviceReasonDetail } from '../../packages/shared-domain/src/planReasonFormatting';
import { HOMEY_ENERGY_SETUP_REASON } from '../../packages/shared-domain/src/homeyEnergySetup';
import type { DeviceStatusInput } from './deviceStatusInput';
import { resolveLastResortHoldLine } from './lastResortCardLine';
import {
  resolveBatteryTargetReason, resolveCarConfirmationOffer, resolveCarIdentificationReason,
  resolveCarDrawsBelowOfferReason, resolveCarNotTakingPowerReason, resolveControlFailureReason,
  resolveOwnerActionTone, resolvePhaseSettingOffer, withCarLimitReason,
} from './deviceStatusReasonOffers';
import { resolveMeteringSocketReason } from './meteringSocketReason';
import { isSmartTaskHoldReason } from '../planContract/planDecisionSemantics';

/** The reason line of a card Homey reports unavailable, as the Tesla adapter words it. */
export const HOMEY_UNAVAILABLE_REASON_TEXT = 'Homey reports this device unavailable';

/** The reason line of a Manual card whose owner did not grant PELS control of it. */
export const MANUAL_REASON_TEXT = 'Power-limit control is off';

/** The reason line of a Manual card PELS may control but has no power reading from. */
export const NO_POWER_READING_REASON_TEXT = 'No power reading from this device';

/** The reason line of a Manual card PELS may limit only as a last resort, once it has a Maximum power. */
export const LAST_RESORT_MAXIMUM_REASON_TEXT = 'No power reading. Set a Maximum power under Power to limit it as a '
  + 'last resort.';

function resolveBaseKind(device: DeviceStatusInput): PlanStateKind {
  if (!hasDeviceControl(device)) return 'manual';
  if (!device.execution.available) return 'unavailable';
  return device.reason.code === PLAN_REASON_CODES.carLimitReached ? 'idle' : resolveControlledKind(device);
}

function resolveControlledKind(device: DeviceStatusInput): PlanStateKind {
  // A running stepped device PELS keeps below its top step for lack of room is
  // held for as long as it waits, though the plan keeps it (`steppedStepUpHold`).
  if (device.plannedState === 'shed' || device.steppedStepUpHold === true) return 'held';
  if (device.execution.externalOffHeld || device.plannedState === 'inactive') return 'idle';
  if (device.execution.physicalState === 'off') {
    if (!device.execution.resumeExpected) return 'idle';
    // A hold (throttled restore, capacity, budget) keeps a device the plan would
    // resume off until it clears: the intent grammar reads it as held. Only a
    // command already in flight is resuming.
    const inFlight = device.execution.binaryProgress === 'pending' || device.execution.steppedTransitionPending;
    return !inFlight && isHoldReasonCode(device.reason.code) ? 'idle' : 'resuming';
  }
  if (isSatisfiedTemperatureDevice(device)) return 'idle';
  if (device.currentState === 'not_applicable' && resolveSteppedEvExceptionLabel(device) !== null) return 'idle';
  return 'active';
}

function hasDeviceControl(device: DeviceStatusInput): boolean {
  if (resolveRunningLastResortReadingKw(device) !== undefined) return false;
  if (device.lastResort?.metered && device.currentState === 'off'
    && device.lastResortOwnedOffAtMs === undefined && device.plannedState !== 'shed') return false;
  return device.controllable || (device.temperature !== undefined && device.execution.targetProgress !== 'undriven');
}

function resolveRunningLastResortReadingKw(device: DeviceStatusInput): number | undefined {
  if (device.lastResort && device.execution.available && device.execution.physicalState === 'on'
    && device.execution.binaryProgress !== 'pending') return device.currentDrawKw;
  return undefined;
}

const TARGET_POWER_CONTROL_REFUSED_LINE = 'PELS can only turn it on and off: its app does not accept level control';

/**
 * What a relay PELS holds off reported since its switch-off, on any card
 * variant. A temperature card keeps its own line until there is a draw to report.
 */
function relayPowerReason(device: DeviceStatusInput, held: boolean, dryRun: boolean): string | null {
  if (!held || dryRun || device.execution.physicalState !== 'off') return null;
  const evidence = device.execution.relayShedPowerEvidence;
  if (evidence === 'awaiting_power') return device.temperature ? null : 'Waiting for a power reading after switch-off';
  if (device.currentDrawKw === undefined || device.currentDrawKw <= 0.05) return null;
  const draw = `${device.currentDrawKw.toFixed(1)} kW`;
  if (evidence === 'off_with_draw') return `Reports off, still drawing ${draw}`;
  return evidence === 'post_command' || evidence === 'relieved' ? `Reported ${draw} after switch-off` : null;
}

// A timed hold on a device Homey reports off: the line states the wait, the power line what it reported.
const isTimedHoldWhileOff = (device: DeviceStatusInput): boolean => device.execution.physicalState === 'off'
  && (device.reason as { remainingSec?: number }).remainingSec !== undefined;

function resolveReportedLoadReason(device: DeviceStatusInput, held: boolean, dryRun: boolean): string | null {
  const relayEvidence = relayPowerReason(device, held, dryRun);
  if (relayEvidence) return relayEvidence;
  if (!held || device.currentDrawKw === undefined || device.currentDrawKw <= 0.05) return null;
  if (!dryRun && isTimedHoldWhileOff(device)) return null;
  if (device.reason.code === PLAN_REASON_CODES.awaitingSolarSurplus) {
    return resolveSurplusHoldReportedLoadText({ currentDrawKw: device.currentDrawKw, dryRun });
  }
  return resolveReportedLoadAfterPauseText(device.currentDrawKw, readDeviceReasonDetail(device.reason), dryRun);
}

function resolveBinaryReason(device: DeviceStatusInput, kind: PlanStateKind, held: boolean): string | null {
  const surplus = resolveBinarySurplusReasonLine(device, kind);
  if (surplus) return surplus;
  if (device.reason.code === PLAN_REASON_CODES.externalOffHold && device.currentState !== 'off') return null;
  if (held || device.starvation?.isStarved) return resolveHeldCardReasonLine(
    device.reason,
    device.starvation,
    resolveHeldCardReasonVerb({ ...resolveHeldCardStepView(device), currentState: device.currentState }),
  );
  if (device.reason.code !== PLAN_REASON_CODES.keep) return formatDeviceReasonUserFacing(device.reason);
  // A kept device has nothing else to say, so the card says why it has no level.
  return device.targetPowerControlRefused ? TARGET_POWER_CONTROL_REFUSED_LINE : null;
}

// A step command nothing answers leaves the device where it is however often
// PELS asks, and the card would otherwise keep saying it is moving. The line
// names what carries the level back: the device itself under built-in control,
// else the owner's Flow. A device whose built-in control a Flow holds back is
// pointed at built-in control instead, which needs no Flow to report back. A
// charger with neither built-in control nor a current-setting Flow has nothing
// applying its level, so it is pointed at its unfinished setup.
// Simulation sends no commands, so it has none to say.
const UNANSWERED_STEP_LINES: Record<UnusedBuiltInControl, string> = {
  none: 'Level change not confirmed — check the Flows that set and report the level',
  held_by_flow: 'Level change not confirmed — disable your Flow to use built-in control',
  not_set_up: 'Level change not applied — finish Charging current setup',
  needs_app_update: 'Level change not applied — update the charger app',
};

function resolveUnansweredStepLine(device: DeviceStatusInput, dryRun: boolean): string | null {
  if (dryRun || !device.execution.stepCommandUnanswered) return null;
  if (isBuiltInSteppedLoadControlEnabled(device)) return 'Level change not confirmed by the device';
  return UNANSWERED_STEP_LINES[device.unusedBuiltInControl];
}

// A power-limit or hold line describes the device first; preparation only explains an otherwise
// unexplained mode-preparation target.
function resolveModePreparationLine(device: DeviceStatusInput, dryRun: boolean, held: boolean): string | null {
  const preparation = device.modePreparation;
  if (!preparation || dryRun || held || device.execution.externalOffHeld) return null;
  return `${preparation.atRisk ? 'May not be ready' : 'Getting ready'} for ${preparation.mode} at ${preparation.at}`;
}

function resolveReason(
  device: DeviceStatusInput, dryRun: boolean, powerPredatesSwitchOff: boolean, kind: PlanStateKind, held: boolean,
): string | null {
  // The shared line helpers resolve their own state kind unless handed one; give
  // them this status's kind so a reason line can never contradict the label.
  const resolved = { ...device, stateKind: kind };
  const stepped = device.steppedLoad;
  if (stepped) {
    const reason = resolveBinarySurplusReasonLine(device, kind)
      ?? resolveSteppedStatusLine(resolved, stepped.profile, 0, dryRun)
      // Settling at a reduced rung does not end the hold or change its cause.
      ?? (held ? resolveHeldCardReasonLine(
        device.reason,
        device.starvation,
        resolveHeldCardReasonVerb({ steppedLoadProfile: stepped.profile, currentState: device.currentState }),
      ) : null);
    return reason ?? resolveModePreparationLine(device, dryRun, held);
  }
  if (device.temperature) {
    return relayPowerReason(device, held, dryRun) ?? resolveTemperatureReasonLine(resolved, dryRun)
      ?? resolveModePreparationLine(device, dryRun, held);
  }
  const reported = powerPredatesSwitchOff ? null : resolveReportedLoadReason(device, held, dryRun);
  return reported ?? resolveBinaryReason(device, kind, held);
}

const ADDITIONAL_SIMULATION_POWER_HOLDS: ReadonlySet<string> = new Set([
  PLAN_REASON_CODES.shortfall,
  PLAN_REASON_CODES.hourlyBudget,
  PLAN_REASON_CODES.endOfHourDrain,
  PLAN_REASON_CODES.phaseLimit,
  PLAN_REASON_CODES.meterSilent,
]);

// A device still on, or controlled by target alone, has not delivered the
// simulated limit. Describe its decided command before the ordinary hold line.
function resolveSimulatedActionLine(device: DeviceStatusInput, held: boolean): string | null {
  if (device.execution.physicalState === 'off' || device.steppedFairnessHold || device.steppedStepUpHold) return null;
  const powerHold = isCeilingHoldReasonCode(device.reason.code)
    || ADDITIONAL_SIMULATION_POWER_HOLDS.has(device.reason.code);
  if (!powerHold || !held) return null;
  const execution = device.execution;
  if (execution.physicalState === 'on' && execution.desiredBinary === 'off') return 'Would turn off (simulation)';
  return resolveSimulatedLevelLine(device) ?? resolveSimulatedTargetLine(device);
}

function resolveSimulatedLevelLine(device: DeviceStatusInput): string | null {
  const execution = device.execution;
  if (device.steppedLoad && execution.desiredStepId !== execution.observedStepId) {
    const step = getSteppedLoadStep(device.steppedLoad.profile, execution.desiredStepId);
    if (step) return `Would set level to ${formatStepDisplayLabel(step.id)} (simulation)`;
  }
  return null;
}

function resolveSimulatedTargetLine(device: DeviceStatusInput): string | null {
  if (device.temperature && device.execution.targetProgress !== 'undriven'
    && device.temperature.plannedTarget !== device.temperature.currentTarget) {
    return `Would set target to ${formatTemperatureTarget(device.temperature.plannedTarget)} °C (simulation)`;
  }
  return null;
}

function resolveOrdinarySimulatedTargetLine(device: DeviceStatusInput, kind: PlanStateKind): string | null {
  if (!device.execution.available || device.execution.externalOffHeld
    || device.execution.physicalState === 'off' || device.steppedFairnessHold || device.steppedStepUpHold) return null;
  return kind === 'held' || kind === 'manual' || kind === 'resuming' ? null : resolveSimulatedTargetLine(device);
}

// A timed reason keeps its countdown even when its line says something else
// (what a paused device still reports): the card then shows it as its ring.
function buildCountdown(device: DeviceStatusInput, text: string, anchorMs: number): DeviceStatusCountdown | undefined {
  const timed = device.reason as { remainingSec?: number; countdownStartedAtMs?: number; countdownTotalSec?: number };
  if (timed.remainingSec === undefined) return undefined;
  const totalSec = timed.countdownTotalSec ?? timed.remainingSec;
  const endsAtMs = timed.countdownStartedAtMs === undefined
    ? anchorMs + timed.remainingSec * 1000 : timed.countdownStartedAtMs + totalSec * 1000;
  const remaining = `${timed.remainingSec}s`;
  if (!text.includes(remaining)) return { kind: 'beside_text', endsAtMs, totalSec };
  const [prefix, suffix] = text.split(remaining);
  return { kind: 'in_text', endsAtMs, totalSec, prefix: prefix ?? '', suffix: suffix ?? '' };
}

// `baseKind` and `intentKind` are the card's own state kinds, resolved once in
// `buildDeviceStatus`, so no reason line can contradict the label.
function buildReason(
  device: DeviceStatusInput, dryRun: boolean, nowMs: number, powerPredatesSwitchOff: boolean,
  baseKind: PlanStateKind, intentKind: PlanStateKind,
): DeviceStatus['reason'] {
  const simulatedAction = dryRun ? resolveSimulatedActionLine(device, intentKind === 'held') : null;
  if (simulatedAction) {
    return { text: simulatedAction, ...resolvePhaseSettingOffer(device), ...resolveCarConfirmationOffer(device) };
  }
  const ordinary = buildOrdinaryReason(device, dryRun, nowMs, powerPredatesSwitchOff, baseKind, intentKind);
  if (ordinary?.text === TARGET_POWER_CONTROL_REFUSED_LINE) return { ...ordinary, tone: 'warning' };
  const target = dryRun && ordinary === null ? resolveOrdinarySimulatedTargetLine(device, intentKind) : null;
  return target === null ? ordinary : { text: target };
}

/**
 * Why PELS does not control a device, for the two states that say so.
 *
 * Every device but a Tesla is unavailable only when Homey says so, and a Tesla's
 * adapter explains its own (`buildUnavailableAdapterStatus`). An available device
 * whose plan could not be built for it says nothing here.
 */
function resolveNotControlledReason(
  device: DeviceStatusInput, kind: 'unavailable' | 'manual',
): DeviceStatus['reason'] {
  if (kind === 'manual') return resolveManualReason(device);
  return device.available ? null : { text: HOMEY_UNAVAILABLE_REASON_TEXT };
}


/**
 * Why a Manual card is Manual, named only from a fact that says so. PELS holds
 * authority over a device when the owner granted it, the device has a power
 * reading, and it has something PELS could switch or step
 * (`resolveDeviceControlPosture`).
 *
 * An assigned socket that is missing or not reporting is named first. Without
 * the grant the line names the owner's Power-limit control setting rather than
 * asking for anything, because a device left unlimited on purpose (a fridge, a
 * PC) is fine. With the grant but no power reading, a device whose setup offers
 * last resort is asked for its Maximum power, and any other is asked for its
 * Homey Energy figure. Any other Manual card (a thermostat whose only control
 * is switched off, or a plan built before the owner's grant) says nothing
 * rather than name a setting the owner has already turned on.
 */
function resolveManualReason(device: DeviceStatusInput): DeviceStatus['reason'] {
  if (device.lastResort) {
    if (resolveRunningLastResortReadingKw(device) !== undefined) {
      return { text: 'Now measured. Use the reading under Power.' };
    }
    return { text: device.currentState === 'off' && device.controllable && device.execution.available
      ? 'Turn on the device manually to resume control'
      : 'Check Power-limit control under Power.' };
  }
  const requirement = device.powerSetupRequirement;
  if (requirement !== null && requirement.kind !== 'homey_energy') return resolveMeteringSocketReason(requirement);
  if (!device.standingCommandGrant || (requirement !== null && !device.powerLimitControlEnabled)) {
    return { text: MANUAL_REASON_TEXT };
  }
  if (requirement !== null && device.lastResortAvailable) {
    return { text: LAST_RESORT_MAXIMUM_REASON_TEXT, tone: 'warning' };
  }
  if (requirement !== null) return { text: HOMEY_ENERGY_SETUP_REASON, tone: 'warning', offersHomeyEnergySetup: true };
  return device.hasPowerReading ? null : { text: NO_POWER_READING_REASON_TEXT };
}

function buildUnansweredStepReason(device: DeviceStatusInput, dryRun: boolean, nowMs: number): DeviceStatus['reason'] {
  if (!device.steppedLoad) return null;
  const text = resolveUnansweredStepLine(device, dryRun);
  if (text === null) return null;
  const phase = resolvePhaseSettingOffer(device);
  const car = resolveCarConfirmationOffer(device);
  const countdown = buildCountdown(device, text, nowMs);
  return {
    text,
    ...(!isBuiltInSteppedLoadControlEnabled(device) ? { tone: 'warning' as const } : {}),
    ...(countdown ? { countdown } : {}),
    ...phase,
    ...car,
    ...(!phase.offersPhaseSetting && !car.offersCarConfirmation ? { offersProblemReport: true } : {}),
  };
}

function buildOrdinaryReason(
  device: DeviceStatusInput, dryRun: boolean, nowMs: number, powerPredatesSwitchOff: boolean,
  baseKind: PlanStateKind, intentKind: PlanStateKind,
): DeviceStatus['reason'] {
  if (baseKind === 'unavailable' || baseKind === 'manual') return resolveNotControlledReason(device, baseKind);
  const specificReason = resolveControlFailureReason(device, dryRun)
    ?? buildUnansweredStepReason(device, dryRun, nowMs) ?? resolveBatteryTargetReason(device);
  if (specificReason) return specificReason;
  const reason = resolveReason(device, dryRun, powerPredatesSwitchOff, baseKind, intentKind === 'held');
  const text = resolveLastResortHoldLine(device, reason);
  const notTakingPower = resolveCarNotTakingPowerReason(device);
  return resolveCarIdentificationReason(device, notTakingPower === null ? text : null)
    ?? notTakingPower ?? formatOrdinaryReason(device, text, dryRun, nowMs) ?? resolveCarDrawsBelowOfferReason(device);
}

function formatOrdinaryReason(
  device: DeviceStatusInput, reasonText: string | null, dryRun: boolean, nowMs: number,
): DeviceStatus['reason'] {
  let text = reasonText;
  let idle;
  if (text === null && device.idleClassification && device.idleClassification !== 'near_target_idle') {
    idle = formatIdleClassificationCopy({ classification: device.idleClassification,
      currentTemperatureC: device.temperature?.currentTemperature,
      targetTemperatureC: device.temperature?.currentTarget });
    text = idle.statusLine;
  }
  if (!text) return null;
  // A fairness hold lasts until other devices resume, not until a timer runs out:
  // the shed cooldown the cycle may carry beside it is not this line's countdown.
  const fairnessLine = device.steppedLoad !== undefined
    && text === resolveFairnessHoldCardLine(device, device.steppedLoad.profile);
  text = toSimulationReasonLine(text, dryRun);
  const countdown = fairnessLine ? undefined : buildCountdown(device, text, nowMs);
  return {
    text,
    ...(idle ? { tone: idle.tone, detail: idle.detail } : {}),
    ...resolveOwnerActionTone(device),
    ...(countdown ? { countdown } : {}),
    ...resolvePhaseSettingOffer(device),
    ...resolveCarConfirmationOffer(device),
  };
}

// The observed rung a held stepped device's state word names, if any.
function resolvePhysicalStepId(device: DeviceStatusInput): string | null {
  if (!device.execution.available || device.execution.physicalState === 'off' || !device.steppedLoad) return null;
  return device.execution.observedStepId;
}

function resolvePhysicalFact(device: DeviceStatusInput): string | null {
  if (!device.execution.available) return null;
  if (device.execution.physicalState === 'off') return 'Off';
  const stepId = resolvePhysicalStepId(device);
  return stepId === null ? null : formatStepDisplayLabel(stepId);
}

function resolvePower(
  device: DeviceStatusInput, limited: boolean, dryRun: boolean, previousPower: number | undefined,
): Pick<DeviceStatus, 'powerText' | 'powerVariant'> {
  const reportedKw = resolveRunningLastResortReadingKw(device);
  if (reportedKw !== undefined) return { powerText: `${reportedKw.toFixed(1)} kW`, powerVariant: 'live' };
  if (device.powerSetupRequirement !== null || device.lastResort) return { powerText: null, powerVariant: 'expected' };
  return resolveStandardPower(device, limited, dryRun, previousPower);
}

function resolveStandardPower(
  device: DeviceStatusInput, limited: boolean, dryRun: boolean, previousPower: number | undefined,
): Pick<DeviceStatus, 'powerText' | 'powerVariant'> {
  if (previousPower !== undefined) {
    return { powerText: `Last reported ${previousPower.toFixed(1)} kW`, powerVariant: 'before_switch_off' };
  }
  const measuredOnly = device.steppedLoad !== undefined || device.temperature !== undefined;
  const draw = device.currentDrawKw;
  if (limited && !measuredOnly && draw !== undefined && draw > 0.05) {
    return dryRun
      ? { powerText: `${draw.toFixed(1)} kW`, powerVariant: 'live' }
      : { powerText: `Reported ${draw.toFixed(1)} kW`, powerVariant: 'reported' };
  }
  if (measuredOnly) {
    return { powerText: draw === undefined ? null : `${draw.toFixed(1)} kW`, powerVariant: 'live' };
  }
  if (device.execution.physicalState === 'on' && draw !== undefined && draw > 0.05) {
    return { powerText: `${draw.toFixed(1)} kW`, powerVariant: 'live' };
  }
  return { powerText: device.expectedPowerKw > 0.05 && device.expectedPowerSource !== 'default'
    ? `≈ ${device.expectedPowerKw.toFixed(1)} kW when active` : null, powerVariant: 'expected' };
}

function resolvePowerBeforeSwitchOff(
  device: DeviceStatusInput, kind: DeviceStatus['kind'], dryRun: boolean,
): number | undefined {
  if (dryRun || kind !== 'held' || !device.binaryControllable || device.isEvCharger
    || device.powerSetupRequirement !== null || device.temperature
    || device.steppedLoad || device.execution.physicalState !== 'off'
    || device.execution.binaryProgress === 'pending'
    || device.reason.code === PLAN_REASON_CODES.awaitingSolarSurplus) return undefined;
  const power = device.powerBeforeSwitchOffKw;
  return power !== undefined && power > 0.05 ? power : undefined;
}

function resolveRail(device: DeviceStatusInput): DeviceStatus['rail'] {
  const profile = device.steppedLoad?.profile;
  if (!profile) return null;
  const offStep = getSteppedLoadOffStep(profile);
  const binaryOnlyOff = device.binaryControllable === true && offStep === null;
  const labels = profile.steps.map((step) => formatStepDisplayLabel(step.id));
  const railLabels = binaryOnlyOff ? ['Off', ...labels] : labels;
  let index = profile.steps.findIndex((step) => step.id === device.execution.observedStepId);
  if (device.execution.physicalState === 'off') {
    index = offStep ? profile.steps.indexOf(offStep) : -1;
  }
  let activeIndex: number | null = index < 0 ? null : index + Number(binaryOnlyOff);
  if (device.execution.physicalState === 'off' && binaryOnlyOff) activeIndex = 0;
  return { labels: railLabels, activeIndex };
}

// A charger's plug or car exception ("Unplugged", "Paused by the car") is a fact
// about the device, shown beside its level whatever PELS decided or holds. The
// one exception is the plain idle "Not charging" under the state word `Off`,
// which only restates it; under `Manual` it is the one line naming the plug
// state, so it stays there.
function resolveFactText(
  device: DeviceStatusInput,
  kind: DeviceStatus['kind'],
  stateWordNamesLevel: boolean,
): string | null {
  // A charger still identifying its car has no battery level to show, so the
  // card says so in the battery level's place (`resolveSteppedLevelFact`), or on
  // its own where no level fact shows, as on an off charger.
  const identifying = device.carIdentificationState !== 'not_waiting';
  if (!device.steppedLoad) {
    return resolveTemperatureLine(device) ?? (identifying ? 'Plugged in · no battery level' : null);
  }
  const temperature = resolveSteppedTemperatureText(device);
  if (temperature !== null) return temperature;
  const exception = resolveSteppedEvExceptionLabel(device);
  const lead = kind === 'off' && exception === EV_CHARGING_STATE_LABELS.plugged_in ? null : exception;
  const levelFact = resolveSteppedLevelFact(device, stateWordNamesLevel) ?? (identifying ? 'no battery level' : null);
  const fact = [lead, levelFact].filter((part): part is string => part !== null).join(' · ');
  return fact === '' ? null : `${fact.charAt(0).toUpperCase()}${fact.slice(1)}`;
}

// The device's measure as numbers: the temperature against the target PELS
// plans for, else a charger's known battery level. The fact line words the same
// facts where it has them.
function resolveReading(device: DeviceStatusInput): DeviceStatus['reading'] {
  if (device.temperature) {
    return {
      kind: 'temperature',
      currentC: device.temperature.currentTemperature,
      targetC: device.temperature.plannedTarget,
    };
  }
  const level = device.stateOfCharge?.level;
  return level?.kind === 'known' ? { kind: 'battery', percent: level.percent } : null;
}

function resolveCardKind(device: DeviceStatusInput): DeviceStatus['cardKind'] {
  if (device.steppedLoad) return 'stepped';
  return device.temperature ? 'temperature' : 'binary';
}

function resolveHoldCause(device: DeviceStatusInput): DeviceStatus['holdCause'] {
  if (device.reason.code === PLAN_REASON_CODES.deferredObjectiveSatisfied) return 'smart_task_done';
  if (isSmartTaskHoldReason(device.reason)) return 'smart_task';
  if (device.reason.code === PLAN_REASON_CODES.awaitingSolarSurplus) return 'solar_surplus';
  if (RESUME_WAIT_REASON_CODES.has(device.reason.code)) return 'resume_wait';
  return device.reason.code === PLAN_REASON_CODES.dailyBudget ? 'daily_budget' : null;
}

// Holds that pace resumes: they end on a timer or a home reading, not on room.
const RESUME_WAIT_REASON_CODES: ReadonlySet<string> = new Set([
  PLAN_REASON_CODES.cooldownRestore, PLAN_REASON_CODES.waitingForOtherDevices, PLAN_REASON_CODES.meterSettling,
  PLAN_REASON_CODES.restoreThrottled,
]);

// The target the fact line names: the device's own setpoint and, after the
// arrow, the one PELS will write the next time it writes to the device
// (`target 28 °C → 22 °C`), also while PELS holds the device off and no write
// goes out yet (owner ruling 2026-11-17).
//
// One hold is different. A Smart task that reached its target holds its device
// until the ready-by time, and the plan's target is still the task's: that keeps
// a lower mode target from being written over it meanwhile. PELS does not write
// it to a device it holds off, and when the hold ends the task is over and the
// mode's target applies. Naming the task's target there promises a change that
// does not come, so the card names the device's own setpoint alone.
function withPresentedTarget(device: DeviceStatusInput): DeviceStatusInput {
  if (!device.temperature || device.execution.targetProgress !== 'undriven') return device;
  if (device.reason.code !== PLAN_REASON_CODES.deferredObjectiveSatisfied) return device;
  return { ...device, temperature: { ...device.temperature, plannedTarget: device.temperature.currentTarget } };
}

// Why the planned setpoint is not simply the mode's: named only where the card
// data says so. A mode target needs no explanation, so it has none.
function resolvePlannedTargetSource(device: DeviceStatusInput): string {
  if (device.temporaryTemperatureActive === true) return ' (override)';
  const shift = device.priceTargetShift;
  return shift.kind === 'shifted' ? ` (${shift.direction} while power is ${shift.priceLevel})` : '';
}

/**
 * The device page header's sentence for a setpoint that differs from the planned
 * one: what the device is set to, what PELS will set, when, and why that value.
 * The fact line carries the same pair in short form; the header has room to say
 * which side is which.
 */
function resolveTargetDetail(presented: DeviceStatusInput, dryRun: boolean): string | undefined {
  const { temperature } = presented;
  if (!temperature || temperature.currentTarget === temperature.plannedTarget) return undefined;
  const set = `Set to ${formatTemperatureTarget(temperature.currentTarget)} °C.`;
  const planned = `${formatTemperatureTarget(temperature.plannedTarget)} °C`;
  const source = resolvePlannedTargetSource(presented);
  if (dryRun) return `${set} In simulation PELS changes nothing; it would set ${planned}${source}.`;
  return `${set} ${resolvePlannedTargetTiming(presented, planned, source)}`;
}

/** An adapter may explain a control refusal without changing any command gate. */
function buildUnavailableAdapterStatus(device: DeviceStatusInput): DeviceStatus | null {
  const status = device.adapterUnavailableStatus;
  if ((!device.controllable && !device.standingCommandGrant) || device.execution.available || !status) return null;
  const reading = resolveReading(device);
  const battery = reading?.kind === 'battery' ? `${Math.round(reading.percent)} %` : null;
  return {
    cardKind: resolveCardKind(device), kind: status.kind,
    tone: displayStateTone(status.kind), label: displayStateLabel(status.kind),
    powerText: null, powerVariant: 'live',
    factText: status.factText === null ? null : [status.factText, battery].filter(Boolean).join(' · '), reading,
    reason: status.reasonText === null ? null : { text: status.reasonText },
    rail: null, limited: false, wouldLimit: false, canEaseOff: false,
    controlOffDrawing: false, holdCause: null,
  };
}

const optionalTargetDetail = (targetDetail: string | undefined): { targetDetail?: string } => (
  targetDetail === undefined ? {} : { targetDetail }
);

const isControlOffDrawing = (device: DeviceStatusInput): boolean => (
  (device.currentDrawKw ?? 0) > 0
  && (!device.controllable || resolveRunningLastResortReadingKw(device) !== undefined)
);

function observedOnlyStatus(device: DeviceStatusInput): DeviceStatus {
  const kind = device.execution.available ? 'manual' : 'unavailable';
  const draw = device.currentDrawKw;
  return {
    cardKind: resolveCardKind(device), kind, tone: displayStateTone(kind), label: displayStateLabel(kind),
    factText: resolveFactText(device, kind, false), reading: resolveReading(device),
    powerText: draw === undefined ? null : `${draw.toFixed(1)} kW`, powerVariant: 'live',
    reason: device.execution.available ? null : { text: HOMEY_UNAVAILABLE_REASON_TEXT },
    rail: null, limited: false, wouldLimit: false, canEaseOff: false,
    controlOffDrawing: (draw ?? 0) > 0, holdCause: null,
    ...(device.lastResort ? { lastResort: true as const } : {}),
  };
}

/** Presentation consumes executor conclusions; it never resolves control axes. */
export function buildDeviceStatus(source: DeviceStatusInput, dryRun: boolean, nowMs: number): DeviceStatus {
  const device = withCarLimitReason(source);
  const adapterStatus = buildUnavailableAdapterStatus(device);
  if (adapterStatus) return adapterStatus;
  if (device.observing) return observedOnlyStatus(device);
  const baseKind = resolveBaseKind(device);
  const grammar = { kind: baseKind, reasonCode: device.reason.code,
    starved: device.starvation?.isStarved === true };
  const intentKind = resolveIntentStateKind(grammar);
  const kind = resolveObservedEvDisplayKind(device, resolveDisplayStateKind({ ...grammar, dryRun,
    currentState: device.currentState, satisfiedTemperature: reportsSatisfiedTemperature(device) }));
  const limited = intentKind === 'held';
  const physicalFact = kind === 'held' ? resolvePhysicalFact(device) : null;
  const stateLabel = device.lastResort && kind === 'active' ? 'On' : displayStateLabel(kind);
  const label = [stateLabel, physicalFact].filter(Boolean).join(' · ');
  const cardKind = resolveCardKind(device);
  const presented = withPresentedTarget(device);
  const draw = device.currentDrawKw;
  const previousPower = resolvePowerBeforeSwitchOff(device, kind, dryRun);
  const powerPredatesSwitchOff = previousPower !== undefined;
  const reason = buildReason(device, dryRun, nowMs, powerPredatesSwitchOff, baseKind, intentKind);
  return {
    cardKind, kind, tone: displayStateTone(kind), label,
    ...resolvePower(device, limited, dryRun, previousPower),
    factText: resolveCarLimitFact(presented) ?? resolveFactText(presented, kind,
      kind === 'held' && resolvePhysicalStepId(device) !== null), reading: resolveReading(presented),
    ...optionalTargetDetail(resolveTargetDetail(presented, dryRun)),
    reason: withManualTemperatureHoldReason(device, reason, dryRun),
    rail: resolveRail(device), limited, wouldLimit: dryRun && limited,
    canEaseOff: device.controllable && (kind === 'active' || (limited && !powerPredatesSwitchOff && (draw ?? 0) > 0)),
    controlOffDrawing: isControlOffDrawing(device),
    holdCause: resolveHoldCause(device),
    ...resolveCardMarks(device, cardKind),
  };
}

/** The card's optional marks for holds, overrides and control warnings. */
function resolveCardMarks(
  device: DeviceStatusInput,
  cardKind: DeviceStatus['cardKind'],
): Pick<DeviceStatus,
  'heldForPhase' | 'override' | 'lastResort' | 'needsChargerAppUpdate' | 'powerLimitingNeedsReading'
> {
  const powerLimitingNeedsReading = cardKind === 'temperature'
    && device.execution.available && device.execution.targetProgress !== 'undriven'
    && device.powerLimitControlEnabled && !device.hasPowerReading && device.powerSetupRequirement === null;
  return {
    ...(powerLimitingNeedsReading ? { powerLimitingNeedsReading: true as const } : {}),
    ...(device.reason.code === PLAN_REASON_CODES.phaseLimit ? { heldForPhase: device.reason.phase } : {}),
    ...(device.temporaryTemperatureActive === true ? { override: true as const } : {}),
    ...(device.lastResort ? { lastResort: true as const } : {}),
    ...(device.unusedBuiltInControl === 'needs_app_update' ? { needsChargerAppUpdate: true as const } : {}),
  };
}

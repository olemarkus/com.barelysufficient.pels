import { buildPlannedTargetCommand } from './planTargetCommand';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlanDevice } from './planTypes';
import {
  PLAN_REASON_CODES,
  type PlanReasonCode,
} from '../../packages/shared-domain/src/planReasonSemantics';
import { sortByPriorityAsc } from './planSort';
import { resolvePlannedShedTargetKind } from './planActionMaterialization';
import { resolveNormalizedShedFloors, shedFloorCFor } from './normalizedShedFloor';
import { temperatureSetpointsFor, unlimitedSetpointAddsDemand } from './planTemperatureSetpoints';
import type { TemperatureSetpointsByDevice } from '../../packages/planner-types/src/temperatureSetpoints';

export type PlanReasonPairValidationIssue = {
  deviceId: string;
  deviceName: string;
  plannedState: string;
  reasonCode: string;
  allowedReasonCodes: string[];
  // Set instead of a prose label when the code IS allowed for the state but the
  // device lacks the posture flag the code asserts. Naming the flags is the fact;
  // the sentence that used to sit here restated them.
  requiredFlags?: readonly string[];
};

type ReasonCodeRule = {
  code: PlanReasonCode;
};

const KEEP_REASON_RULES: readonly ReasonCodeRule[] = [
  { code: PLAN_REASON_CODES.keep },
  // The silent-meter hold: a device left on as it is (`planBuilderSilentMeter.ts`).
  { code: PLAN_REASON_CODES.meterSilentHold },
  { code: PLAN_REASON_CODES.restoreNeed },
  { code: PLAN_REASON_CODES.cooldownShedding },
  { code: PLAN_REASON_CODES.cooldownRestore },
  { code: PLAN_REASON_CODES.meterSettling },
  { code: PLAN_REASON_CODES.restoreThrottled },
  { code: PLAN_REASON_CODES.waitingForOtherDevices },
  { code: PLAN_REASON_CODES.activationBackoff },
  { code: PLAN_REASON_CODES.insufficientHeadroom },
  { code: PLAN_REASON_CODES.endOfHourDrain },
  { code: PLAN_REASON_CODES.restorePending },
  { code: PLAN_REASON_CODES.swapPending },
  { code: PLAN_REASON_CODES.shedInvariant },
  { code: PLAN_REASON_CODES.reservedForStart },
  { code: PLAN_REASON_CODES.startupStabilization },
  { code: PLAN_REASON_CODES.capacityControlOff },
  { code: PLAN_REASON_CODES.deferredObjectiveWaitingForPlan },
] as const;

const SHED_REASON_RULES: readonly ReasonCodeRule[] = [
  { code: PLAN_REASON_CODES.gridImport },
  { code: PLAN_REASON_CODES.phaseLimit },
  { code: PLAN_REASON_CODES.capacity },
  // The silent-meter fail-closed pass's directive: `shed` and nothing else.
  { code: PLAN_REASON_CODES.meterSilent },
  { code: PLAN_REASON_CODES.hourlyBudget },
  { code: PLAN_REASON_CODES.dailyBudget },
  { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
  { code: PLAN_REASON_CODES.deferredObjectiveDeparture },
  { code: PLAN_REASON_CODES.deferredObjectiveSatisfied },
  { code: PLAN_REASON_CODES.deferredObjectiveBatteryDischarge },
  { code: PLAN_REASON_CODES.awaitingSolarSurplus },
  // The "Only PELS starts this device" hold. Legal for `shed` and nothing else:
  // the posture's whole expression IS a standing shed intent, and it is
  // PERMANENT by design — a device with no smart task carries it on every build,
  // forever. An earlier draft of this feature shipped the hold without this
  // line, so every affected device logged `plan_reason_pair_invalid` on every
  // rebuild; the lesson is that a new reason is not landed until a full build
  // has produced it (`test/integration/startPolicyPlanBuild.test.ts`).
  { code: PLAN_REASON_CODES.awaitingPelsStart },
  // The charge target hold, legal for `shed` for the same reason: the hold is a
  // standing shed intent while the charger still runs.
  { code: PLAN_REASON_CODES.chargeTargetReached },
  { code: PLAN_REASON_CODES.awaitingBatteryLevel },
  { code: PLAN_REASON_CODES.carCurrentRangeUnavailable },
  { code: PLAN_REASON_CODES.neutralStartupHold },
  { code: PLAN_REASON_CODES.shortfall },
  { code: PLAN_REASON_CODES.cooldownShedding },
  { code: PLAN_REASON_CODES.cooldownRestore },
  { code: PLAN_REASON_CODES.meterSettling },
  { code: PLAN_REASON_CODES.restoreThrottled },
  { code: PLAN_REASON_CODES.restorePending },
  { code: PLAN_REASON_CODES.waitingForOtherDevices },
  { code: PLAN_REASON_CODES.activationBackoff },
  { code: PLAN_REASON_CODES.insufficientHeadroom },
  { code: PLAN_REASON_CODES.endOfHourDrain },
  { code: PLAN_REASON_CODES.swapPending },
  { code: PLAN_REASON_CODES.swappedOut },
  { code: PLAN_REASON_CODES.reservedForStart },
  // A last-resort relay whose maximum never fits the limit stays off.
  { code: PLAN_REASON_CODES.lastResortAboveLimit },
  { code: PLAN_REASON_CODES.startupStabilization },
] as const;

/**
 * Reasons that require a producer-resolved posture flag on the same device.
 * See the cross-field invariant in `validatePlanReasonPair`.
 */
const REASON_REQUIRED_FLAGS = [
  {
    code: PLAN_REASON_CODES.awaitingSolarSurplus,
    // Either surplus posture that can hold a device OFF earns the reason: the
    // binary dump load, and a tracking device whose allocation clamped it to an
    // off rung. A tracking device under the `'minimum'` floor is limited rather
    // than held, so it never carries this code in the first place.
    flags: ['surplusOnly', 'surplusTracking'],
  },
  {
    code: PLAN_REASON_CODES.externalOffHold,
    flags: ['externalOffHoldActive'],
  },
  {
    // `awaitingPelsStart` can be paired now, and could not be before: the plan
    // device used to carry the owner's raw `startPolicy` enum, which cannot see
    // the smart-task lift, so a device whose task was driving it still looked
    // held. `startPolicyHoldActive` is the derived per-cycle answer
    // `buildBasePlanDevice` stamps from the one shared predicate, so the reason
    // and the posture now come from the same place and this pairing keeps them
    // there.
    code: PLAN_REASON_CODES.awaitingPelsStart,
    flags: ['startPolicyHoldActive'],
  },
  // The charge target's two reasons pair with the hold `buildBasePlanDevice`
  // stamps from `resolveHeldChargeTarget`, so the reason and the posture come
  // from the same place.
  {
    code: PLAN_REASON_CODES.chargeTargetReached,
    flags: ['chargeTargetHeld'],
  },
  {
    code: PLAN_REASON_CODES.awaitingBatteryLevel,
    flags: ['chargeTargetHeld'],
  },
  {
    code: PLAN_REASON_CODES.carCurrentRangeUnavailable,
    flags: ['carCurrentRangeHeld'],
  },
] as const satisfies readonly {
  code: PlanReasonCode;
  flags: readonly (keyof DevicePlanDevice)[];
}[];

const INACTIVE_REASON_RULES: readonly ReasonCodeRule[] = [
  { code: PLAN_REASON_CODES.inactive },
  // The silent-meter hold: a device left off as it is.
  { code: PLAN_REASON_CODES.meterSilentHold },
  { code: PLAN_REASON_CODES.externalOffHold },
  // The start-policy hold is legal in BOTH states, and the pair is the whole
  // lifecycle: `shed` while the device is still running (which is what actuates
  // the turn-off), `inactive` once it is off (which is what makes the card read
  // `Off`). See `getInactiveReason`.
  { code: PLAN_REASON_CODES.awaitingPelsStart },
  // The charge target hold has the same lifecycle: `shed` while the charger
  // runs, `inactive` once it is off.
  { code: PLAN_REASON_CODES.chargeTargetReached },
  { code: PLAN_REASON_CODES.awaitingBatteryLevel },
  { code: PLAN_REASON_CODES.carCurrentRangeUnavailable },
] as const;

function getAllowedReasonRules(plannedState: string): readonly ReasonCodeRule[] {
  switch (plannedState) {
    case 'keep':
      return KEEP_REASON_RULES;
    case 'shed':
      return SHED_REASON_RULES;
    case 'inactive':
      return INACTIVE_REASON_RULES;
    default:
      return [];
  }
}

// Listed only on a failure: every device on every build passes through the
// validator, and building the list (or a closure that would) for the passing
// case was an allocation for nobody.
const listReasonCodes = (rules: readonly ReasonCodeRule[]): string[] => rules.map((rule) => rule.code);

/**
 * The rule whose reason `dev` carries without the posture flag it requires, or
 * null when the reason needs no flag or the flag is set. Plain loops, not
 * `find`/`some`: this runs for every device on every build, and each closure was
 * an allocation for a lookup over two rules.
 */
// A boolean posture is set when `true`. A posture that carries its own payload
// (`chargeTargetHeld`, which names the held target) is set by its presence: it
// is stamped only when it holds, and absent otherwise.
const isPostureFlagSet = (value: unknown): boolean => (
  value === true || (typeof value === 'object' && value !== null)
);

function resolveUnsatisfiedRequiredFlag(
  dev: DevicePlanDevice,
  reasonCode: string,
): (typeof REASON_REQUIRED_FLAGS)[number] | null {
  for (const rule of REASON_REQUIRED_FLAGS) {
    if (rule.code !== reasonCode) continue;
    for (const flag of rule.flags) {
      if (isPostureFlagSet(dev[flag])) return null;
    }
    return rule;
  }
  return null;
}

function validatePlanReasonPair(dev: DevicePlanDevice): PlanReasonPairValidationIssue | null {
  const plannedState = typeof dev.plannedState === 'string' ? dev.plannedState.trim() : '';
  const reasonCode = dev.reason.code;
  const allowedReasonRules = getAllowedReasonRules(plannedState);

  if (!plannedState || allowedReasonRules.length === 0) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState: plannedState || '<empty>',
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonRules),
    };
  }

  // Plain loops, not `some`/`find`: this runs for every device on every build,
  // and each closure was an allocation for a lookup over a handful of rules.
  let allowed = false;
  for (const rule of allowedReasonRules) {
    if (rule.code === reasonCode) { allowed = true; break; }
  }
  if (!allowed) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState,
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonRules),
    };
  }

  // Cross-field invariant: each of these reasons is meaningful ONLY on a device
  // the producer resolved into the matching posture. Attaching one elsewhere
  // mis-attributes the device's state to the user — `awaitingSolarSurplus` would
  // hide a real capacity/budget hold behind a deliberate-posture classification,
  // and `externalOffHold` would claim PELS is respecting an off action it never
  // observed. Cheap to check at finalization; a violation is a planner bug.
  const requiredFlag = resolveUnsatisfiedRequiredFlag(dev, reasonCode);
  if (requiredFlag) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState,
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonRules),
      requiredFlags: requiredFlag.flags,
    };
  }

  return null;
}

// The message of a thrown developer error, not a log field — it is read by a
// human reading a stack trace, and carries codes rather than rendered labels so
// it says the same thing the structured `plan_reason_pair_invalid` event does.
function formatPlanReasonPairIssue(issue: PlanReasonPairValidationIssue): string {
  const allowed = issue.allowedReasonCodes.join(', ') || '<none>';
  const required = issue.requiredFlags ? `, requiredFlags=${issue.requiredFlags.join('|')}` : '';
  return `Invalid plan reason pair for ${issue.deviceName} (${issue.deviceId}): `
    + `plannedState=${issue.plannedState}, reasonCode=${issue.reasonCode}, allowed=${allowed}${required}`;
}

function wouldWriteDemandWhileWaiting(device: DevicePlanDevice, setpoints: TemperatureSetpointsByDevice): boolean {
  if (!device.waitingForTaskPlan || device.plannedShedTargetKind !== 'target_value') return false;
  const { shed } = temperatureSetpointsFor(setpoints, device.id);
  return shed.action !== 'set_temperature' || !shed.releasesDemand;
}

export function finalizePlanDevices(
  planDevices: DevicePlanDevice[],
  /** This build's resolved setpoints — the restore classification below reads
   * the limit and the resume facts from them, never raw config. */
  temperatureSetpoints: TemperatureSetpointsByDevice,
  /** The PREVIOUS build's final shed set: the restore classification counts a
   * raise off it even when the device no longer sits at the configured floor,
   * which is how a mid-hold floor edit still classifies as a restore. */
  wasShedLastBuild: ReadonlySet<string>,
  options?: {
    onInvalidReasonPair?: (issue: PlanReasonPairValidationIssue) => void;
    throwOnInvalid?: boolean;
  },
): {
  planDevices: DevicePlanDevice[];
} {
  // Stamp the shed END STATE here and nowhere else. The restore, swap, and hold
  // stages each revise `plannedState` through their own paths, so a kind derived
  // at device-build time would be stale by the time the plan leaves the builder;
  // this is the last transform before `DevicePlan.devices`, so what it sees is
  // the decision. See `PlannedShedTargetKind`. The restore classification
  // carried by `targetCommand` is stamped here for the same reason, from
  // the same decision-of-record view.
  const normalizedShedFloorCByDevice = resolveNormalizedShedFloors(temperatureSetpoints);
  const stamped = planDevices.map((dev): DevicePlanDevice => {
    const finalized = { ...dev, plannedShedTargetKind: resolvePlannedShedTargetKind(dev) };
    return {
      ...finalized,
      targetCommand: temperatureSetpoints.get(dev.id)?.targetCommandUnavailable
        || wouldWriteDemandWhileWaiting(finalized, temperatureSetpoints)
        ? undefined
        : buildPlannedTargetCommand(finalized, resolveRecordRestoreOnTargetApply(
          dev, temperatureSetpoints, normalizedShedFloorCByDevice, wasShedLastBuild,
        )),
    };
  });
  const sorted = sortByPriorityAsc(stamped);
  const issues = sorted
    .map(validatePlanReasonPair)
    .filter((issue): issue is PlanReasonPairValidationIssue => issue !== null);

  if (issues.length > 0) {
    for (const issue of issues) {
      options?.onInvalidReasonPair?.(issue);
    }
    if (options?.throwOnInvalid ?? process.env.NODE_ENV === 'test') {
      throw new Error(issues.map(formatPlanReasonPairIssue).join('\n'));
    }
  }

  return { planDevices: sorted };
}

/**
 * Planner-resolved restore classification for the executor's target lane
 * (semantics on the `PlannedTargetCommand.recordRestoreOnTargetApply` docblock):
 * the device's observed setpoint sits AT a shed floor and this plan moves it
 * off that floor — applying that write is a restore, and the executor stamps
 * the restore clocks when it lands.
 *
 * Two independent signals, either of which makes the move a restore, because
 * each covers the case the other misses:
 *
 * - The device sits at this build's capability-normalized configured floor.
 *   Survives a restart, where nothing in memory remembers the shed.
 * - PELS had it in the shed set on the previous build. Survives a mid-hold
 *   floor edit, where the device is still parked at the OLD floor and comparing
 *   against the configured one finds nothing.
 *
 * Comparing the RAW configured floor missed every off-step floor, which is why
 * the normalized map exists.
 */
function resolveRecordRestoreOnTargetApply(
  dev: DevicePlanDevice,
  temperatureSetpoints: TemperatureSetpointsByDevice,
  normalizedShedFloorCByDevice: ReadonlyMap<string, number>,
  wasShedLastBuild: ReadonlySet<string>,
): boolean {
  // Only a setpoint limit ends in a setpoint write; a device turned off or
  // stepped down resumes through its own lane.
  if (!isTemperaturePlanDevice(dev) || !normalizedShedFloorCByDevice.has(dev.id)) return false;
  const floorC = shedFloorCFor(normalizedShedFloorCByDevice, dev.id);
  // A write TO the limit is a limit, not a resume.
  if (dev.plannedTarget === dev.currentTarget || dev.plannedTarget === floorC) return false;
  // Asked by outcome, never by ordering the two setpoints: which way a resume
  // moves the setpoint depends on whether the device heats or cools, and the
  // planner is not told. A move to a setpoint that asks for less work — an
  // expensive hour or a mode target below the limit — is not ending a limit.
  if (!unlimitedSetpointAddsDemand(temperatureSetpoints, dev)) return false;
  return floorC === dev.currentTarget || wasShedLastBuild.has(dev.id);
}

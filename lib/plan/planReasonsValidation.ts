import { buildPlannedTargetCommand } from './planTargetCommand';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlanDevice } from './planTypes';
import {
  PLAN_REASON_CODE_DESCRIPTORS,
  PLAN_REASON_CODES_BY_PLANNED_STATE,
  type PlanReasonPostureFlag,
} from '../planContract/planReasonCodeDescriptors';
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

// The codes each planned state may carry, from each code's `plannedStates`
// (`planReasonCodeDescriptors.ts`). An unknown state allows none.
function getAllowedReasonCodes(plannedState: string): readonly string[] {
  switch (plannedState) {
    case 'keep':
    case 'shed':
    case 'inactive':
      return PLAN_REASON_CODES_BY_PLANNED_STATE[plannedState];
    default:
      return [];
  }
}

// Listed only on a failure: every device on every build passes through the
// validator, and building the list (or a closure that would) for the passing
// case was an allocation for nobody.
const listReasonCodes = (codes: readonly string[]): string[] => [...codes];

// A boolean posture is set when `true`. A posture that carries its own payload
// (`chargeTargetHeld`, which names the held target) is set by its presence: it
// is stamped only when it holds, and absent otherwise.
const isPostureFlagSet = (value: unknown): boolean => (
  value === true || (typeof value === 'object' && value !== null)
);

/**
 * The posture flags `dev`'s reason requires when the device carries none of
 * them (the cross-field invariant in `validatePlanReasonPair`), or null when
 * the reason needs no flag or one is set. A plain loop, not `some`: this runs
 * for every device on every build.
 */
function resolveUnsatisfiedRequiredFlags(dev: DevicePlanDevice): readonly PlanReasonPostureFlag[] | null {
  // A code outside the table requires no posture flag, as before the table existed.
  const descriptors: Partial<typeof PLAN_REASON_CODE_DESCRIPTORS> = PLAN_REASON_CODE_DESCRIPTORS;
  const flags = descriptors[dev.reason.code]?.postureFlags;
  if (flags === undefined || flags.length === 0) return null;
  for (const flag of flags) {
    if (isPostureFlagSet(dev[flag])) return null;
  }
  return flags;
}

function validatePlanReasonPair(dev: DevicePlanDevice): PlanReasonPairValidationIssue | null {
  const plannedState = typeof dev.plannedState === 'string' ? dev.plannedState.trim() : '';
  const reasonCode = dev.reason.code;
  const allowedReasonCodes = getAllowedReasonCodes(plannedState);

  if (!plannedState || allowedReasonCodes.length === 0) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState: plannedState || '<empty>',
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonCodes),
    };
  }

  // Plain loops, not `some`/`find`: this runs for every device on every build,
  // and each closure was an allocation for a lookup over a handful of rules.
  let allowed = false;
  for (const code of allowedReasonCodes) {
    if (code === reasonCode) { allowed = true; break; }
  }
  if (!allowed) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState,
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonCodes),
    };
  }

  // Cross-field invariant: each of these reasons is meaningful ONLY on a device
  // the producer resolved into the matching posture. Attaching one elsewhere
  // mis-attributes the device's state to the user — `awaitingSolarSurplus` would
  // hide a real capacity/budget hold behind a deliberate-posture classification,
  // and `externalOffHold` would claim PELS is respecting an off action it never
  // observed. Cheap to check at finalization; a violation is a planner bug.
  const requiredFlags = resolveUnsatisfiedRequiredFlags(dev);
  if (requiredFlags) {
    return {
      deviceId: dev.id,
      deviceName: dev.name,
      plannedState,
      reasonCode,
      allowedReasonCodes: listReasonCodes(allowedReasonCodes),
      requiredFlags,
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

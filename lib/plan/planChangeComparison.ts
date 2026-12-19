/**
 * What counts as a changed plan, compared field by field between two plans
 * rather than through serialized signatures. `PlanChangeTracker` asks it once
 * per build against the previous build; the pending-target republish asks the
 * detail question against the published plan.
 *
 * Each field list below names what one question signs of a device. Two plans
 * answer the same when every listed field is JSON-equivalent
 * (`jsonEquivalent`), device by device in plan order, so a list keeps the
 * meaning it had as a JSON signature without the whole-plan strings that used
 * to be built and held for it.
 */
import { hasStorageDecision } from '../planContract/storageDecision';
import { buildComparableDeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import { jsonEquivalent } from '../utils/jsonEquivalent';
import { isSteppedLoadDevice } from './planSteppedLoad';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlan, DevicePlanDevice } from './planTypes';

// A device field as one question signs it: what its JSON signature member held.
type DeviceField = (device: DevicePlanDevice) => unknown;

const controlKindOf: DeviceField = (device) => (isSteppedLoadDevice(device) ? 'stepped_load' : undefined);
const plannedTargetOf: DeviceField = (device) => (isTemperaturePlanDevice(device) ? device.plannedTarget : undefined);

const ACTION_FIELDS: readonly DeviceField[] = [
  (device) => device.id,
  controlKindOf,
  (device) => device.plannedState,
  plannedTargetOf,
  (device) => device.desiredStepId,
  (device) => device.shedAction,
  (device) => device.deferredReleaseIntent,
  // No `targetCommand`: its `desired` is `plannedTarget` and its `purpose`
  // follows from `plannedState` and `shedAction`, all signed above. What it adds
  // is only whether the command exists, and `buildPlannedTargetCommand` leaves
  // it out under a restore-admission hold or a swap waiting for its target. A
  // device held at the same setpoint whose hold reason flips (restore cooldown,
  // then insufficient headroom) made no new decision; signing the command's
  // presence turned that into an action change, which bypasses the
  // observation-revision gate in `shouldApplyPlan`. A lifted hold against a
  // drifted setpoint is still applied: the target-drift predicate in
  // `hasExecutionWorkOutstanding` sees the command and the observed setpoint.
  // `restoreFromTarget` and the restore classification are read from the
  // observed setpoint, so they never belonged here either.
  (device) => device.control.commandAuthority,
  // A home battery's setpoint, own mode or hand-back is an action like any other: a
  // changed one must reach the executor (`lib/executor/batteryExecutor.ts`).
  (device) => (hasStorageDecision(device) ? device.storageDecision : undefined),
];

const DETAIL_FIELDS: readonly DeviceField[] = [
  (d) => d.id,
  (d) => d.priority,
  controlKindOf,
  (d) => (isSteppedLoadDevice(d) ? d.selectedStepId : undefined),
  (d) => (isSteppedLoadDevice(d) ? d.planningPowerKw : undefined),
  plannedTargetOf,
  (d) => (isTemperaturePlanDevice(d) ? d.currentTarget : null),
  (d) => d.plannedState,
  (d) => d.surplusAbsorbActive === true,
  (d) => d.desiredStepId,
  (d) => d.lastDesiredStepId,
  (d) => d.currentState,
  (d) => buildComparableDeviceReason(d.reason),
  (d) => d.manualTemperatureHold,
  (d) => d.modePreparation,
  (d) => d.shedAction,
  (d) => d.control.commandAuthority,
  (d) => d.stepCommandStatus ?? null,
  (d) => d.pendingTargetCommand?.desired ?? null,
  (d) => d.pendingTargetCommand?.retryCount ?? null,
  (d) => d.pendingTargetCommand?.nextRetryAtMs ?? null,
  (d) => d.pendingTargetCommand?.status ?? null,
  (d) => (hasStorageDecision(d) ? d.storageDecision : null),
  (d) => d.storageHold,
];

const sameValue = (left: unknown, right: unknown): boolean => left === right || jsonEquivalent(left, right);

// A plain loop over module-level field readers: this runs for every device on
// every build, so it allocates nothing of its own.
const fieldsEqual = (fields: readonly DeviceField[]) => (left: DevicePlanDevice, right: DevicePlanDevice): boolean => {
  for (const field of fields) {
    if (!sameValue(field(left), field(right))) return false;
  }
  return true;
};

const deviceActionsEqual = fieldsEqual(ACTION_FIELDS);
const deviceDetailsEqual = fieldsEqual(DETAIL_FIELDS);

const inverterActionsEqual = (
  left: DevicePlan['inverterDecisions'][number],
  right: DevicePlan['inverterDecisions'][number],
): boolean => (left.kind === 'limit' && right.kind === 'limit'
  ? left.deviceId === right.deviceId && sameValue(left.limitW, right.limitW)
  : left.kind !== 'limit' && right.kind !== 'limit' && jsonEquivalent(left, right));

type StorageRelease = DevicePlan['storageReleases'][number];

// The action signs which battery is handed back and why; the details sign the intent as it is.
const storageReleaseActionsEqual = (left: StorageRelease, right: StorageRelease): boolean => (
  left.deviceId === right.deviceId && sameValue(left.reason, right.reason)
);
const storageReleasesEqual = (left: StorageRelease, right: StorageRelease): boolean => jsonEquivalent(left, right);

/**
 * Pairwise over two lists, in order. The same element on both sides is equal
 * without comparing its fields: a republished or unchanged plan shares most
 * device objects with its source.
 */
function listsEqual<T>(left: readonly T[], right: readonly T[], itemsEqual: (left: T, right: T) => boolean): boolean {
  if (left.length !== right.length) return false;
  // An indexed loop: an entries iterator allocates per element on every build.
  for (let index = 0; index < left.length; index += 1) {
    const item = left[index];
    const other = right[index];
    if (item === other) continue;
    if (item === undefined || other === undefined || !itemsEqual(item, other)) return false;
  }
  return true;
}

/**
 * Whether the two plans decide the same actions: what makes a rebuild apply
 * (`shouldApplyPlan`). Each section's records have their own member names,
 * so comparing section by section answers what one flat list would.
 */
export function planActionsEqual(left: DevicePlan, right: DevicePlan): boolean {
  return Boolean(left.activeEvTask) === Boolean(right.activeEvTask)
    && listsEqual(left.devices, right.devices, deviceActionsEqual)
    && listsEqual(left.inverterDecisions, right.inverterDecisions, inverterActionsEqual)
    && listsEqual(left.storageReleases, right.storageReleases, storageReleaseActionsEqual);
}

/**
 * Whether the two plans read the same per device: the reasons, states and
 * pending commands the plan's presentation shows, beyond its actions.
 */
export function planDetailsEqual(left: DevicePlan, right: DevicePlan): boolean {
  return listsEqual(left.devices, right.devices, deviceDetailsEqual)
    && listsEqual(left.storageReleases, right.storageReleases, storageReleasesEqual);
}

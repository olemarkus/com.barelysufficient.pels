import { isEndingUserGoal } from './deadlineLifecycle';
import type { DeferredObjectiveHoursRemainingTracker } from './hoursRemainingCrossings';
import { applyTaskPermissionChanges } from './taskPermissions';
import { randomUUID } from 'node:crypto';
import { resolveGoalIdentity, type StoredObjectiveEntry } from './goalIdentity';
import type { TaskEvaluation } from './taskEvaluation';
import { applyDeferredObjectiveChange } from './objectiveChange';
import type { DeferredObjectiveChangeInput } from './objectiveChange';
import type { DeferredObjectiveActivePlanRecorder } from './activePlanRecorder';
import type { DeferredObjectivePlanHistoryRecorder } from './planHistory';
import {
  isUserObjective,
  normalizeStoredObjectiveEntry,
  readObjectiveForDeviceState,
  type ObjectiveForDeviceRead,
  type UserObjectiveRepository,
  resolveUserTaskState,
} from './objectiveStore';
import type {
  DeferredObjectiveRescueMode, DeferredObjectiveRescuePermissions, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  isSmartTaskOpen,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { getDebugEmitter } from '../../logging/logger';
import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import type { CurrentTaskEvaluationReader } from './currentTaskEvaluation';
import { sameJson } from '../../store/jsonRowTable';

export type ObjectiveWriteOutcome =
  | { persisted: true }
  | {
    persisted: false;
    reason: 'untrusted_absence' | 'device_in_sub_home' | 'device_not_planned' | 'ownership_unavailable'
      | 'device_not_eligible' | 'device_not_found' | 'device_unavailable' | 'invalid_candidate';
  };

/** A fresh task can additionally be refused when another task is open. */
export type CreateObjectiveWriteOutcome =
  | ObjectiveWriteOutcome
  | { persisted: false; reason: 'open_task_exists' };

export type SmartTaskWriteCheck = (
  deviceId: string, entry: DeferredObjectiveSettingsEntry, standing: DeferredObjectiveRescuePermissions | undefined,
) => { accepted: true; entry: DeferredObjectiveSettingsEntry }
  | { accepted: false; reason: Extract<ObjectiveWriteOutcome, { persisted: false }>['reason'] };

export type DeferredObjectiveDeviceWriteDeps = {
  store: UserObjectiveRepository;
  planHistoryRecorder: DeferredObjectivePlanHistoryRecorder;
  activePlanRecorder: DeferredObjectiveActivePlanRecorder;
  nowMs: number;
  hoursRemaining: Pick<DeferredObjectiveHoursRemainingTracker, 'forgetDevice'>;
  readCurrentTaskEvaluation: CurrentTaskEvaluationReader;
  // Main-home scope gate, wired by `buildDeferredObjectiveDeviceWriteDeps`
  // from the membership service. A separate-meter sub-home refuses as
  // `device_in_sub_home`; an active meter source refuses as
  // `device_not_planned`. Every write lane (widget create, settings-UI edit,
  // Flow cards, rescue) funnels through these deps, so this is the
  // defence-in-depth chokepoint.
  // Clearing is deliberately NOT gated — a user must always be able to clear a
  // task whose device was later moved to a sub-home.
  validateUserGoal: SmartTaskWriteCheck;
  resolveDeviceHomeScope: (deviceId: string) => SmartTaskHomeScope;
};

/** Capture against the old settings before a write can replace its obligation. */
const readPreviousEvaluation = (
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry | undefined,
): TaskEvaluation | undefined => {
  if (objective === undefined || !objective.enabled || objective.deadlineAtMs <= deps.nowMs) return undefined;
  return deps.readCurrentTaskEvaluation(deviceId, objective);
};

const emitObjectiveDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');
const stampGoal = (
  entry: DeferredObjectiveSettingsEntry, previous: StoredObjectiveEntry | undefined, nowMs: number,
): StoredObjectiveEntry => {
  const goalIdentity = resolveGoalIdentity(previous, entry, nowMs, randomUUID());
  return goalIdentity === undefined ? entry : { ...entry, goalIdentity };
};

const refuse = (
  deviceId: string,
  reason: 'untrusted_absence' | 'device_in_sub_home' | 'device_not_planned' | 'ownership_unavailable',
): ObjectiveWriteOutcome => {
  emitObjectiveDebug({ event: 'objective_write_refused', deviceId, reason });
  return { persisted: false, reason };
};

const notifyAndFlush = (
  deps: Pick<DeferredObjectiveDeviceWriteDeps, 'activePlanRecorder' | 'planHistoryRecorder'>,
  change: DeferredObjectiveChangeInput,
): void => {
  applyDeferredObjectiveChange(change, deps.planHistoryRecorder, deps.activePlanRecorder);
  deps.activePlanRecorder.flushIfDirty();
  deps.planHistoryRecorder.flushIfDirty();
};

const refuseForHomeScope = (
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
): ObjectiveWriteOutcome | null => {
  const homeScope = deps.resolveDeviceHomeScope(deviceId);
  if (homeScope === 'sub_home') return refuse(deviceId, 'device_in_sub_home');
  if (homeScope === 'source_device') return refuse(deviceId, 'device_not_planned');
  if (homeScope === 'unavailable') return refuse(deviceId, 'ownership_unavailable');
  return null;
};

type GoalDevice = { deviceId: string; deviceName: string | null };
type GoalSubmission = GoalDevice & {
  entry: DeferredObjectiveSettingsEntry;
  intent: 'fresh' | 'submit' | 'deadline';
};

/** Fresh and submitted goals carry the full desired permission set. Deadline
 * commands change only supplied grants and keep an omitted departure choice. */
function resolveSubmission(
  { intent, entry }: GoalSubmission, previous: StoredObjectiveEntry | undefined,
  standing: DeferredObjectiveRescuePermissions | undefined,
): DeferredObjectiveSettingsEntry {
  if (intent !== 'deadline') return entry;
  const rescue = entry.rescue ? applyTaskPermissionChanges(standing, entry.rescue) : standing;
  const goal = rescue ? { ...entry, rescue } : entry;
  if (goal.kind !== 'ev_soc' || previous?.kind !== 'ev_soc'
    || goal.departureMode !== undefined || previous.departureMode === undefined) return goal;
  return { ...goal, departureMode: previous.departureMode };
}

export function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps, command: GoalSubmission & { intent: 'submit' | 'deadline' },
): ObjectiveWriteOutcome;
export function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps, command: GoalSubmission,
): CreateObjectiveWriteOutcome;
export function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps, command: GoalSubmission,
): CreateObjectiveWriteOutcome {
  const { deviceId, deviceName } = command;
  const scopeRefusal = refuseForHomeScope(deps, deviceId);
  if (scopeRefusal !== null) return scopeRefusal;
  if (!isUserObjective(command.entry)) return { persisted: false, reason: 'invalid_candidate' };
  const stored = readObjectiveForDeviceState(deps.store, deviceId);
  if (stored.state === 'unavailable') return refuse(deviceId, 'untrusted_absence');
  const prevEntry = stored.state === 'present' ? stored.entry : undefined;
  if (command.intent === 'fresh' && resolveUserTaskState(stored, deps.nowMs).state !== 'none') {
    emitObjectiveDebug({ event: 'objective_write_refused', deviceId, reason: 'open_task_exists' });
    return { persisted: false, reason: 'open_task_exists' };
  }
  const edit = deps.store.editGoal(deviceId, stored, deps.nowMs);
  if (edit === 'unavailable') return refuse(deviceId, 'untrusted_absence');
  // A displaced grant is inherited only by a deadline command. A submitted
  // request must qualify for any grant that was absent from its preview.
  const standing = command.intent === 'deadline' ? edit.standing : prevEntry?.rescue;
  const candidate = resolveSubmission(command, prevEntry, standing);
  const checked = deps.validateUserGoal(deviceId, candidate, standing);
  if (!checked.accepted) return { persisted: false, reason: checked.reason };
  const previousEvaluation = readPreviousEvaluation(deps, deviceId, prevEntry);
  const nextEntry = stampGoal(checked.entry, prevEntry, deps.nowMs);
  if (!edit.replace(nextEntry)) {
    return refuse(deviceId, 'untrusted_absence');
  }
  notifyAndFlush(deps, { deviceId, deviceName, prevEntry, nextEntry, nowMs: deps.nowMs, previousEvaluation });
  return { persisted: true };
}

type Permission = keyof DeferredObjectiveRescuePermissions;

export type SmartTaskPermissionWriteOutcome = ObjectiveWriteOutcome
  | { persisted: false; reason: 'no_task' | 'grant_unavailable' };

/** Change permission on the stored goal. Revocation needs no live device evidence. */
export const updateUserObjectivePermission = (
  deps: DeferredObjectiveDeviceWriteDeps, deviceId: string,
  key: Permission, mode: DeferredObjectiveRescueMode | undefined,
): SmartTaskPermissionWriteOutcome => {
  const stored = readObjectiveForDeviceState(deps.store, deviceId);
  if (stored.state === 'unavailable') return refuse(deviceId, 'untrusted_absence');
  if (stored.state === 'none' || !isUserObjective(stored.entry)) return { persisted: false, reason: 'no_task' };

  const previous = stored.entry;
  const rescue = applyTaskPermissionChanges(previous.rescue, { [key]: mode ?? 'revoke' });
  let candidate: DeferredObjectiveSettingsEntry = { ...previous, rescue };
  if (mode !== undefined) {
    const scope = refuseForHomeScope(deps, deviceId);
    if (scope !== null) return scope;
    const checked = deps.validateUserGoal(deviceId, candidate, previous.rescue);
    if (!checked.accepted) return { persisted: false, reason: checked.reason };
    if (checked.entry.rescue?.[key] !== mode) return { persisted: false, reason: 'grant_unavailable' };
    candidate = checked.entry;
  }

  if (previous.rescue?.[key] === mode) return { persisted: true };
  const next = stampGoal(candidate, previous, deps.nowMs);
  if (!deps.store.writeGoal(deviceId, stored, next)) return refuse(deviceId, 'untrusted_absence');
  notifyAndFlush(deps, { deviceId, deviceName: null, prevEntry: previous, nextEntry: next, nowMs: deps.nowMs });
  return { persisted: true };
};

type GoalEndEffects = Pick<
  DeferredObjectiveDeviceWriteDeps, 'activePlanRecorder' | 'planHistoryRecorder' | 'hoursRemaining'
>;

const finishGoalChange = (deps: GoalEndEffects, change: DeferredObjectiveChangeInput): void => {
  const previous: StoredObjectiveEntry | undefined = change.prevEntry;
  if (previous?.goalIdentity) deps.hoursRemaining.forgetDevice(change.deviceId, previous.goalIdentity.id);
  else if (!previous?.preparation) deps.hoursRemaining.forgetDevice(change.deviceId);
  notifyAndFlush(deps, change);
};

type GoalExpiryWrite = GoalEndEffects & Pick<DeferredObjectiveDeviceWriteDeps, 'store' | 'nowMs'>;

/** Record expiry only if the evaluated user goal still occupies the slot. */
export function expireUserObjective(
  deps: GoalExpiryWrite, deviceId: string, expected: StoredObjectiveEntry,
): boolean {
  if (!deps.planHistoryRecorder.canFinalizeDeadline(expected.deadlineAtMs)) return false;
  const current = readObjectiveForDeviceState(deps.store, deviceId);
  if (current.state !== 'present' || !isEndingUserGoal(expected, current.entry, deps.nowMs)) return false;
  const previous = current.entry;
  const ended = stampGoal({ ...previous, enabled: false }, previous, deps.nowMs);
  if (!deps.store.writeGoal(deviceId, current, ended)) return false;
  finishGoalChange(deps, {
    deviceId, deviceName: null, prevEntry: previous, nextEntry: ended, nowMs: deps.nowMs,
  });
  return true;
}

type UserObjectiveClearResult = 'cleared' | 'not_found' | 'unavailable';

function clearHiddenGoal(
  deps: DeferredObjectiveDeviceWriteDeps, device: GoalDevice, slot: ObjectiveForDeviceRead,
): UserObjectiveClearResult {
  const result = deps.store.clearHiddenGoal(device.deviceId, slot);
  if (result === 'cleared') deps.hoursRemaining.forgetDevice(device.deviceId);
  if (result === 'none') return 'not_found';
  if (result !== 'damaged_key_removed') return result;
  finishGoalChange(deps, { ...device, prevEntry: undefined, nextEntry: undefined, nowMs: deps.nowMs });
  return 'cleared';
}

/** Only a Flow clear may reach a displaced goal. Both commands can remove a
 * confirmed damaged key when legacy preparation rules out ownership. */
function clearUserObjective(
  deps: DeferredObjectiveDeviceWriteDeps, device: GoalDevice, intent: 'cancel' | 'clear',
): UserObjectiveClearResult {
  const { deviceId } = device;
  const slot = deps.store.readGoal(deviceId);
  if (slot.state === 'none') return 'not_found';
  if (slot.state === 'unavailable') return clearHiddenGoal(deps, device, slot);
  if (!isUserObjective(slot.entry)) {
    return intent === 'cancel' ? 'not_found' : clearHiddenGoal(deps, device, slot);
  }
  const edit = deps.store.editGoal(deviceId, slot, deps.nowMs);
  if (edit === 'unavailable') return 'unavailable';
  const previousEvaluation = readPreviousEvaluation(deps, deviceId, slot.entry);
  if (!edit.clear()) return 'unavailable';
  finishGoalChange(deps, {
    ...device, prevEntry: slot.entry, nextEntry: undefined, nowMs: deps.nowMs, previousEvaluation,
  });
  return 'cleared';
}

export function clearUserObjectiveForDevice(deps: DeferredObjectiveDeviceWriteDeps, device: GoalDevice): void {
  if (clearUserObjective(deps, device, 'clear') === 'unavailable') {
    throw new Error('The Smart task could not be read. Try again.');
  }
}

export const cancelUserObjectiveForDevice = (
  deps: DeferredObjectiveDeviceWriteDeps, device: GoalDevice,
): UserObjectiveClearResult => clearUserObjective(deps, device, 'cancel');

/** A planned transition is conditional on the same trusted slot it was computed from. */
type PreparationObjectiveChange = {
  deviceId: string;
  deviceName: string | null;
  expected: Exclude<ObjectiveForDeviceRead, { state: 'unavailable' }>;
  nextEntry: DeferredObjectiveSettingsEntry | undefined;
};

const allowsPreparationTransition = (
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
  previous: DeferredObjectiveSettingsEntry | undefined,
  next: DeferredObjectiveSettingsEntry | undefined,
): boolean => {
  if (next?.preparation === undefined) return previous?.preparation !== undefined && next?.enabled !== true;
  if (isUserObjective(previous) && isSmartTaskOpen(previous, deps.nowMs)) return false;
  return refuseForHomeScope(deps, deviceId) === null;
};

export const reconcilePreparationObjective = (
  deps: DeferredObjectiveDeviceWriteDeps,
  { deviceId, deviceName, expected, nextEntry }: PreparationObjectiveChange,
): 'written' | 'unchanged' | 'refused' => {
  const current = readObjectiveForDeviceState(deps.store, deviceId);
  if (current.state === 'unavailable' || !sameJson(current, expected)) return 'refused';
  const prevEntry = current.state === 'present' ? current.entry : undefined;
  const normalized = normalizeStoredObjectiveEntry(nextEntry);
  if (nextEntry !== undefined && normalized === undefined) return 'refused';
  if (sameJson(prevEntry, normalized)) return 'unchanged';
  if (!allowsPreparationTransition(deps, deviceId, prevEntry, normalized)) return 'refused';
  const previousEvaluation = readPreviousEvaluation(deps, deviceId, prevEntry);
  const written = normalized === undefined ? deps.store.removeGoal(deviceId, current)
    : deps.store.writeGoal(deviceId, current, normalized);
  if (!written) return 'refused';
  notifyAndFlush(deps, {
    deviceId, deviceName, prevEntry, nextEntry: normalized, nowMs: deps.nowMs, previousEvaluation,
  });
  return 'written';
};

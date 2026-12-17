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
  clearObjectiveForDevice as clearObjectiveKey,
  isUserObjective,
  normalizeStoredObjectiveEntry,
  readObjectiveForDeviceState,
  writeObjectiveForDevice,
  type ObjectiveForDeviceRead,
  type ObjectiveGoalWriteSource,
  type TrustedObjectiveSlot,
} from './objectiveStore';
import type {
  DeferredObjectiveRescueMode, DeferredObjectiveRescuePermissions, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  isSmartTaskOpen,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { getDebugEmitter, getLogger } from '../../logging/logger';
import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import type { CurrentTaskEvaluationReader } from './currentTaskEvaluation';
import { normalizeError } from '../../utils/errorUtils';
import { sameJson } from '../../store/jsonRowTable';

// ─── Device-scoped operations (per-device-key storage) ───────────────────────
//
// Each device's objective is persisted under its OWN settings key (see
// `objectiveStore.ts`). Callers express device-level intent ("set this device's
// objective", "clear this device's objective"); they never touch a shared map.
// Because a per-key `set`/`unset` cannot drop a sibling device's entry, the
// whole-map clobber class is structurally dissolved — there is no
// read-modify-write to guard, so these ops cannot fail-as-clobber and have no
// refusal branch.

// The outcome of a device-scoped write. A write either PERSISTED, or REFUSED.
// Two refusal reasons are retryable (an absence the key list cannot confirm —
// see the guard below — or an unavailable home-scope read); both map to the
// same user-facing "couldn't save just now, retry" framing.
// `device_in_sub_home` and `device_not_planned` are hard scope rejections, NOT
// retryable: smart tasks are planned against the MAIN home's meter budget, and
// an active meter source is never a planned load. Callers surface these as
// durable device-scope outcomes, never transient write failures. The old
// `void` return hid refusals, so callers reported success while nothing was
// written.
export type ObjectiveWriteOutcome =
  | { persisted: true }
  | {
    persisted: false;
    reason: 'untrusted_absence' | 'device_in_sub_home' | 'device_not_planned' | 'ownership_unavailable'
      | 'device_not_eligible' | 'device_not_found' | 'device_unavailable' | 'invalid_candidate';
  };

/** `createObjectiveForDevice`'s outcome: an upsert's, plus the open-task refusal. */
export type CreateObjectiveWriteOutcome =
  | ObjectiveWriteOutcome
  | { persisted: false; reason: 'open_task_exists' };

export type SmartTaskWriteCheck = (
  deviceId: string, entry: DeferredObjectiveSettingsEntry, standing: DeferredObjectiveRescuePermissions | undefined,
) => { accepted: true; entry: DeferredObjectiveSettingsEntry }
  | { accepted: false; reason: Extract<ObjectiveWriteOutcome, { persisted: false }>['reason'] };

export type PreparedObjectiveTakeover = {
  rescue?: DeferredObjectiveRescuePermissions;
  commit(): void;
  rememberUncertain(): void;
};

export type PreparationObjectiveWrites = {
  preparePreparationTakeover?: (
    deviceId: string, nowMs: number, previousEntry: DeferredObjectiveSettingsEntry | undefined,
  ) => PreparedObjectiveTakeover | undefined;
  clearPreparationDisplacedUser?: (
    deviceId: string, slot: ObjectiveForDeviceRead,
  ) => 'cleared' | 'none' | 'unavailable';
};

export type DeferredObjectiveDeviceWriteDeps = PreparationObjectiveWrites & {
  store: ObjectiveGoalWriteSource;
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
const logger = getLogger('deferred_objectives');

const preparePreparationTakeover = (
  deps: DeferredObjectiveDeviceWriteDeps, deviceId: string, previousEntry: DeferredObjectiveSettingsEntry | undefined,
): PreparedObjectiveTakeover | undefined => {
  try {
    return deps.preparePreparationTakeover?.(deviceId, deps.nowMs, previousEntry);
  } catch (error) {
    logger.error({ event: 'mode_preparation_takeover_read_failed', deviceId, err: normalizeError(error) });
    return undefined;
  }
};

/** Settings listeners may throw after the write. Resolve the slot before treating it as a takeover. */
const checkTakeoverAfterThrow = (
  store: ObjectiveGoalWriteSource, deviceId: string, takeover: PreparedObjectiveTakeover | undefined,
  expected: StoredObjectiveEntry | undefined,
): void => {
  if (!takeover) return;
  const read = readObjectiveForDeviceState(store, deviceId);
  if (read.state === 'unavailable') takeover.rememberUncertain();
  else if (read.state === 'none' ? expected === undefined : sameJson(
    read.entry, normalizeStoredObjectiveEntry(expected),
  )) takeover.commit();
};

const stampGoal = (
  entry: DeferredObjectiveSettingsEntry, previous: StoredObjectiveEntry | undefined, nowMs: number,
): StoredObjectiveEntry => {
  const goalIdentity = resolveGoalIdentity(previous, entry, nowMs, randomUUID());
  return goalIdentity === undefined ? entry : { ...entry, goalIdentity };
};

const persistReplacement = (
  store: ObjectiveGoalWriteSource, deviceId: string, entry: StoredObjectiveEntry, expected: TrustedObjectiveSlot,
  takeover: PreparedObjectiveTakeover | undefined,
): boolean => {
  try {
    if (!writeObjectiveForDevice(store, deviceId, entry, expected)) return false;
  } catch (error) {
    checkTakeoverAfterThrow(store, deviceId, takeover, entry);
    throw error;
  }
  takeover?.commit();
  return true;
};

// Emit a topic-gated debug breadcrumb for a refused write and return the
// outcome. A refusal is a self-healing transient (the guards leave persisted
// state intact and the caller surfaces a retry), so it is a diagnostic payload
// — the `deferred_objectives` debug topic (info/error go through `getLogger`;
// structured debug goes here) is the right sink, NOT an error-sink log.
// Without this, a transient refusal was visible only as the user-facing card
// error and left no server-side trace to correlate against.
const refuse = (
  deviceId: string,
  reason: 'untrusted_absence' | 'device_in_sub_home' | 'device_not_planned' | 'ownership_unavailable',
): ObjectiveWriteOutcome => {
  emitObjectiveDebug({ event: 'objective_write_refused', deviceId, reason });
  return { persisted: false, reason };
};

// Notify both recorders and flush them. This is the single chokepoint every
// objective write funnels through so the active-plan hero and the plan-history
// audit trail stay consistent — there is no parallel notify/flush sequence to
// drift from. The planner reads the new objective at the next power reading that
// rebuilds; the write itself requests no rebuild.
const notifyAndFlush = (
  deps: Pick<DeferredObjectiveDeviceWriteDeps, 'activePlanRecorder' | 'planHistoryRecorder'>,
  change: DeferredObjectiveChangeInput,
): void => {
  applyDeferredObjectiveChange(change, deps.planHistoryRecorder, deps.activePlanRecorder);
  deps.activePlanRecorder.flushIfDirty();
  deps.planHistoryRecorder.flushIfDirty();
};

/**
 * Set (create or replace) a device's deferred objective.
 *
 * The caller is responsible for validating/normalising `entry` (e.g. via the
 * shared `normalizeDeferredObjectiveSettingsEntry`) before calling this.
 *
 * A pre-existing `prevEntry.rescue` is preserved by default (`rescue:
 * 'preserve'`): the rescue cards promise a standing permission sticks until the
 * user changes it or clears the task, and an `entry` rebuilt from a
 * goal/deadline alone (e.g. the create widget) would otherwise wipe it. Pass
 * `rescue: 'replace'` when the caller is authoritatively setting the rescue
 * field (e.g. the allow-rescue card, which can also CLEAR a permission) so its
 * `entry.rescue` — including `undefined` — is written verbatim.
 */
export const upsertObjectiveForDevice = (
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
  rescue: RescuePolicy = 'preserve',
  departure: DeparturePreferencePolicy = 'replace',
): ObjectiveWriteOutcome => writeObjective(deps, deviceId, deviceName, entry, rescue, 'replace', departure);

/**
 * Create a device's deferred objective, refusing while the device has an OPEN
 * one (`isSmartTaskOpen`): a create surface offers that task instead of
 * replacing it. The refusal is decided against the same trusted read of the
 * previous entry the write itself uses, so no gap between a separate check and
 * the write can let a create land over a task it did not see.
 */
export const createObjectiveForDevice = (
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
  rescue: 'preserve' | 'replace',
): CreateObjectiveWriteOutcome => writeObjective(deps, deviceId, deviceName, entry, rescue, 'refuse', 'replace');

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

export type RescuePolicy = 'preserve' | 'replace' | 'merge';

const resolveRescuePermissions = (
  policy: RescuePolicy,
  standing: DeferredObjectiveRescuePermissions | undefined,
  requested: DeferredObjectiveRescuePermissions | undefined,
): DeferredObjectiveRescuePermissions | undefined => {
  if (policy === 'merge' && requested) return applyTaskPermissionChanges(standing, requested);
  if (policy === 'replace') return requested;
  return requested ?? standing;
};
export type DeparturePreferencePolicy = 'preserve' | 'replace';

function retainDeparturePreference(
  entry: DeferredObjectiveSettingsEntry,
  previous: DeferredObjectiveSettingsEntry | undefined,
  policy: DeparturePreferencePolicy,
): DeferredObjectiveSettingsEntry {
  if (policy !== 'preserve' || entry.kind !== 'ev_soc' || previous?.kind !== 'ev_soc'
    || entry.departureMode !== undefined || previous.departureMode === undefined) return entry;
  return { ...entry, departureMode: previous.departureMode };
}

// One body for both writes; only `'refuse'` can answer `open_task_exists`, and
// the overloads say so, so an upsert's outcome never carries it.
function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps, deviceId: string, deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry, rescuePolicy: RescuePolicy, openTask: 'replace',
  departurePolicy: DeparturePreferencePolicy,
): ObjectiveWriteOutcome;
function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps, deviceId: string, deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry, rescuePolicy: RescuePolicy, openTask: 'refuse',
  departurePolicy: DeparturePreferencePolicy,
): CreateObjectiveWriteOutcome;
function writeObjective(
  deps: DeferredObjectiveDeviceWriteDeps,
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
  rescuePolicy: RescuePolicy,
  openTask: 'replace' | 'refuse',
  departurePolicy: DeparturePreferencePolicy,
): CreateObjectiveWriteOutcome {
  // v1 scope gate FIRST: a sub-home device's rejection is a hard, honest "not
  // available here", never the transient retry framing the guards below map to.
  // See the dep's doc — clear (`clearObjectiveForDevice`) is intentionally
  // ungated so a task on a relocated device can always be removed.
  const scopeRefusal = refuseForHomeScope(deps, deviceId);
  if (scopeRefusal !== null) return scopeRefusal;
  const stored = readObjectiveForDeviceState(deps.store, deviceId);
  if (stored.state === 'unavailable') return refuse(deviceId, 'untrusted_absence');
  const prevEntry = stored.state === 'present' ? stored.entry : undefined;
  if (openTask === 'refuse' && isUserObjective(prevEntry) && isSmartTaskOpen(prevEntry, deps.nowMs)) {
    emitObjectiveDebug({ event: 'objective_write_refused', deviceId, reason: 'open_task_exists' });
    return { persisted: false, reason: 'open_task_exists' };
  }
  // Preserve a standing rescue permission unless the caller is authoritative
  // about rescue or the new entry already sets its own.
  const takeover = entry.preparation === undefined ? preparePreparationTakeover(deps, deviceId, prevEntry) : undefined;
  const savedRescue = prevEntry?.rescue ?? takeover?.rescue;
  const rescue = resolveRescuePermissions(rescuePolicy, savedRescue, entry.rescue);
  const withRescue = rescue === undefined ? entry : { ...entry, rescue };

  const candidate = retainDeparturePreference(withRescue, prevEntry, departurePolicy);
  const checked = deps.validateUserGoal(deviceId, candidate, savedRescue);
  if (!checked.accepted) return { persisted: false, reason: checked.reason };
  const previousEvaluation = readPreviousEvaluation(deps, deviceId, prevEntry);
  const nextEntry = stampGoal(checked.entry, prevEntry, deps.nowMs);
  if (!persistReplacement(deps.store, deviceId, nextEntry, stored, takeover)) {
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
  if (!writeObjectiveForDevice(deps.store, deviceId, next, stored)) return refuse(deviceId, 'untrusted_absence');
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
  if (!writeObjectiveForDevice(deps.store, deviceId, ended, current)) return false;
  finishGoalChange(deps, {
    deviceId, deviceName: null, prevEntry: previous, nextEntry: ended, nowMs: deps.nowMs,
  });
  return true;
}

type GoalDevice = { deviceId: string; deviceName: string | null };

const clearCurrentObjective = (
  deps: DeferredObjectiveDeviceWriteDeps, { deviceId, deviceName }: GoalDevice,
  slot: ObjectiveForDeviceRead,
): boolean => {
  const prevEntry = slot.state === 'present' ? slot.entry : undefined;
  const previousEvaluation = readPreviousEvaluation(deps, deviceId, prevEntry);
  const takeover = isUserObjective(prevEntry) ? preparePreparationTakeover(deps, deviceId, prevEntry) : undefined;
  try {
    if (!clearObjectiveKey(deps.store, deviceId, slot.state === 'unavailable' ? undefined : slot)) return false;
  } catch (error) {
    checkTakeoverAfterThrow(deps.store, deviceId, takeover, undefined);
    throw error;
  }
  takeover?.commit();
  finishGoalChange(deps, {
    deviceId, deviceName, prevEntry, nextEntry: undefined, nowMs: deps.nowMs, previousEvaluation,
  });
  return true;
};

/** Clear a device's slot, including a listed entry that could not be decoded. */
export function clearObjectiveForDevice(deps: DeferredObjectiveDeviceWriteDeps, device: GoalDevice): void {
  const slot = readObjectiveForDeviceState(deps.store, device.deviceId);
  if (slot.state === 'none') return;
  clearCurrentObjective(deps, device, slot);
}

type UserObjectiveClearResult = 'cleared' | 'not_found' | 'unavailable';

const clearUserObjective = (
  deps: DeferredObjectiveDeviceWriteDeps,
  params: Parameters<typeof clearObjectiveForDevice>[1],
  policy: 'allow_displaced' | 'visible_only',
): UserObjectiveClearResult => {
  const slot = readObjectiveForDeviceState(deps.store, params.deviceId);
  if (slot.state === 'none') return 'not_found';
  if (slot.state === 'present' && isUserObjective(slot.entry)) {
    return clearCurrentObjective(deps, params, slot) ? 'cleared' : 'unavailable';
  }
  if (slot.state === 'present' && policy === 'visible_only') return 'not_found';
  const result = deps.clearPreparationDisplacedUser?.(params.deviceId, slot) ?? 'none';
  if (result === 'cleared') deps.hoursRemaining.forgetDevice(params.deviceId);
  if (result !== 'none') return result;
  if (slot.state === 'present') return 'not_found';
  return clearCurrentObjective(deps, params, slot) ? 'cleared' : 'unavailable';
};

export const clearUserObjectiveForDevice = (
  deps: DeferredObjectiveDeviceWriteDeps,
  params: Parameters<typeof clearObjectiveForDevice>[1],
): void => {
  if (clearUserObjective(deps, params, 'allow_displaced') === 'unavailable') {
    throw new Error('The Smart task could not be read. Try again.');
  }
};

export const cancelUserObjectiveForDevice = (
  deps: DeferredObjectiveDeviceWriteDeps,
  params: Parameters<typeof clearObjectiveForDevice>[1],
): UserObjectiveClearResult => clearUserObjective(deps, params, 'visible_only');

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
  const written = normalized === undefined ? clearObjectiveKey(deps.store, deviceId, current)
    : writeObjectiveForDevice(deps.store, deviceId, normalized, current);
  if (!written) return 'refused';
  notifyAndFlush(deps, {
    deviceId, deviceName, prevEntry, nextEntry: normalized, nowMs: deps.nowMs, previousEvaluation,
  });
  return 'written';
};

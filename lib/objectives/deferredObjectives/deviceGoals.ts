import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import type { ObjectiveDeviceInput } from '../types';
import type { StoredObjectiveEntry } from './goalIdentity';
import { readModePreparationHeatingRate } from './modePreparationLead';
import { planningGoalKey } from './deviceCommitment';
import type { StampedPreparationGoal, TaskAllocationSnapshot } from './taskEvaluationInputs';

/** Each device's goals in identity order, one or more. One rank and one turn for each device. */
export type DeviceGoalRoster = Readonly<Record<string, readonly StoredObjectiveEntry[]>>;

const byIdentity = (a: StoredObjectiveEntry, b: StoredObjectiveEntry): number => {
  const left = a.goalIdentity?.id ?? '';
  const right = b.goalIdentity?.id ?? '';
  return left < right ? -1 : Number(left > right);
};

/**
 * The goal with the latest deadline, the first in identity order on a tie. It bounds
 * the device plan: its storage, its signature and its planning turn.
 */
export function planGoal(goals: readonly StoredObjectiveEntry[]): StoredObjectiveEntry {
  let latest = goals[0]!;
  for (const goal of goals) if (goal.deadlineAtMs > latest.deadlineAtMs) latest = goal;
  return latest;
}

/** Each device with a user goal, holding that goal alone. */
export const userGoalRoster = (settings: DeferredObjectiveRoster): Record<string, readonly StoredObjectiveEntry[]> => (
  Object.fromEntries(Object.entries(settings.objectivesByDeviceId).map(([deviceId, goal]) => [deviceId, [goal]]))
);

function needsHeatingRate(
  goals: readonly StoredObjectiveEntry[], device: ObjectiveDeviceInput | undefined, snapshot: TaskAllocationSnapshot,
): boolean {
  if (device?.thermalDirection !== 'heating'
    || !goals.every(({ goalIdentity, kind }) => goalIdentity && kind === 'temperature')) return false;
  // Preserve a matching commitment while heater profiles are temporarily unavailable.
  const plan = snapshot.activePlans.plansByDeviceId[device.id];
  const keys = plan?.latest && !plan.pending ? plan.authority?.goals : undefined;
  if (keys?.length === goals.length && keys.every((key, index) => key === planningGoalKey(goals[index]!))) return false;
  return readModePreparationHeatingRate(snapshot.profiles, resolveObjectiveProfileSubject(device)) === null;
}

function selectLearningGoal(
  user: StoredObjectiveEntry | undefined, preparations: readonly StampedPreparationGoal[], nowMs: number,
): StoredObjectiveEntry | undefined {
  const userStart = user?.goalIdentity?.startsAtMs;
  if (userStart !== undefined && userStart <= nowMs) return user;
  return preparations.filter(({ goalIdentity }) => goalIdentity.startsAtMs <= nowMs)
    .sort((a, b) => a.deadlineAtMs - b.deadlineAtMs
      || a.goalIdentity.startsAtMs - b.goalIdentity.startsAtMs || byIdentity(a, b))[0];
}

function selectDeviceGoals(
  preparations: readonly StampedPreparationGoal[], user: StoredObjectiveEntry | undefined,
  device: ObjectiveDeviceInput | undefined, snapshot: TaskAllocationSnapshot,
): readonly StoredObjectiveEntry[] | undefined {
  const { nowMs } = snapshot;
  const active = preparations.filter((goal) => goal.enabled && goal.deadlineAtMs > nowMs);
  if (!active.length) return undefined;
  const openUser = user?.enabled && user.deadlineAtMs > nowMs ? user : undefined;
  if (!openUser && active.length === 1) {
    const only = active[0]!;
    return only.goalIdentity.startsAtMs <= nowMs ? [only] : undefined;
  }
  const goals = openUser ? Array<StoredObjectiveEntry>(openUser).concat(active) : active;
  const ordered = goals.slice().sort(byIdentity);
  if (needsHeatingRate(ordered, device, snapshot)) {
    const learner = selectLearningGoal(openUser, active, nowMs);
    return learner ? [learner] : undefined;
  }
  return ordered;
}

/** Every device with a goal: its user goal, joined by the preparations that are open on it. */
export function collectDeviceGoals(
  snapshot: TaskAllocationSnapshot, deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): DeviceGoalRoster {
  const { settings, preparationGoals } = snapshot;
  if (!preparationGoals?.size) return userGoalRoster(settings);
  const users = new Map(Object.entries(settings.objectivesByDeviceId));
  const roster = new Map(Object.entries(userGoalRoster(settings)));
  for (const [deviceId, preparations] of preparationGoals) {
    const goals = selectDeviceGoals(preparations, users.get(deviceId), deviceById.get(deviceId), snapshot);
    if (goals) roster.set(deviceId, goals);
  }
  return Object.fromEntries(roster);
}

import type {
  Schedule, ScheduleCommand, ScheduleModeCondition, ScheduleOverrideAction,
} from '../../../contracts/src/schedules';
import type { SmartTaskCandidateDevice } from '../../../contracts/src/smartTaskEdit';
import type { EvDepartureMode } from '../../../contracts/src/deferredObjectiveSettings';
import { isUnknownRecord } from '../recordGuards';
import { resolveSmartTaskCandidateGoal } from '../smartTaskCandidateGoal';
import { MAX_DEVICE_OVERRIDE_MINUTES } from './deviceOverrides';

/** Explicit opt-in to the next preparation preview on the devices read. */
export const MODE_PREPARATION_QUERY_PARAM = 'modePreparation';

export const MAX_SCHEDULES = 100;
export const SCHEDULE_DELETION = { deleted: true } as const;
export const isScheduleDeletion = (value: unknown): boolean => isUnknownRecord(value)
  && Object.keys(value).length === 1 && value.deleted === true;

export const isScheduleDate = (date: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const instant = Date.parse(`${date}T12:00:00Z`);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date;
};
export const scheduleWeekday = (date: string): number => new Date(`${date}T12:00:00Z`).getUTCDay() || 7;

const text = (value: unknown, max: number): string => (
  typeof value === 'string' && value.trim().length <= max ? value.trim() : ''
);
export const isScheduleId = (id: unknown): id is string => (
  typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)
);

const parseCondition = (raw: unknown): ScheduleModeCondition => {
  if (!isUnknownRecord(raw)) throw new Error('Choose a mode condition');
  if (raw.type === 'any') return { type: 'any' };
  if ((raw.type !== 'include' && raw.type !== 'exclude') || !Array.isArray(raw.modes)
    || raw.modes.length < 1 || raw.modes.length > 100
    || !raw.modes.every((mode) => typeof mode === 'string' && text(mode, 100))) {
    throw new Error('Choose the modes for this condition');
  }
  return { type: raw.type, modes: [...new Set(raw.modes as string[])] };
};

const parseRepeat = (raw: unknown): Schedule['repeat'] => {
  if (!isUnknownRecord(raw)) throw new Error('Choose valid schedule days');
  if (raw.type === 'once' && typeof raw.date === 'string' && isScheduleDate(raw.date)) {
    return { type: 'once', date: raw.date };
  }
  if (raw.type === 'weekly' && Array.isArray(raw.days) && raw.days.length > 0
    && raw.days.length <= 7 && raw.days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
    return { type: 'weekly', days: [...new Set(raw.days as number[])].sort((a, b) => a - b) };
  }
  throw new Error('Choose valid schedule days');
};

const isTaskKind = (kind: unknown): kind is SmartTaskCandidateDevice['kind'] => (
  kind === 'temperature' || kind === 'ev_soc' || kind === 'energy'
);
const isLocalTime = (value: unknown): value is string => typeof value === 'string'
  && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

// A stored preference, "Cheapest times" included, is what the schedule applies; none keeps the task's own.
const parseDepartureMode = (
  kind: SmartTaskCandidateDevice['kind'], mode: unknown,
): EvDepartureMode | undefined => {
  if (mode === undefined) return undefined;
  if (kind !== 'ev_soc' || (mode !== 'ordinary' && mode !== 'latest' && mode !== 'preheat')) {
    throw new Error('Invalid Smart task charging preference');
  }
  return mode;
};

const parseTask = (task: unknown): Extract<Schedule['action'], { type: 'task' }>['task'] => {
  if (!isUnknownRecord(task) || !text(task.deviceId, 200) || !isTaskKind(task.kind)
    || typeof task.target !== 'number' || !Number.isFinite(task.target)
    || !isLocalTime(task.readyByLocalTime) || task.deadlineAtMs !== undefined) throw new Error('Invalid Smart task');
  const permissions = ['exemptFromBudget', 'limitLowerPriorityDevices', 'pauseLowerPriorityDevices'];
  if (permissions.some((key) => task[key] !== undefined && typeof task[key] !== 'boolean')) {
    throw new Error('Invalid Smart task permissions');
  }
  const departureMode = parseDepartureMode(task.kind, task.departureMode);
  return {
    deviceId: text(task.deviceId, 200), kind: task.kind, target: task.target,
    readyByLocalTime: task.readyByLocalTime, exemptFromBudget: task.exemptFromBudget === true,
    limitLowerPriorityDevices: task.limitLowerPriorityDevices === true,
    pauseLowerPriorityDevices: task.pauseLowerPriorityDevices === true,
    ...(departureMode === undefined ? {} : { departureMode }),
  };
};

const parseOverride = (raw: Record<string, unknown>): ScheduleOverrideAction => {
  const { setting, minutes } = raw;
  if (!text(raw.deviceId, 200) || !isUnknownRecord(setting) || setting.type !== 'temperature'
    || typeof setting.targetC !== 'number' || !Number.isFinite(setting.targetC)
    || typeof minutes !== 'number' || !Number.isInteger(minutes)
    || minutes < 1 || minutes > MAX_DEVICE_OVERRIDE_MINUTES) throw new Error('Invalid override');
  return {
    type: 'override', deviceId: text(raw.deviceId, 200),
    setting: { type: 'temperature', targetC: setting.targetC }, minutes,
  };
};

/** The device a schedule's action is about; `null` for a mode change. */
export const scheduleActionDeviceId = (action: Schedule['action']): string | null => {
  if (action.type === 'task') return action.task.deviceId;
  return action.type === 'override' ? action.deviceId : null;
};

const parseAction = (raw: unknown): Schedule['action'] => {
  if (!isUnknownRecord(raw)) throw new Error('Choose a schedule action');
  if (raw.type === 'override') return parseOverride(raw);
  if (raw.type === 'mode' && text(raw.mode, 100)) {
    if (raw.prepare !== undefined && typeof raw.prepare !== 'boolean') throw new Error('Invalid mode preparation');
    return { type: 'mode', mode: text(raw.mode, 100), ...(raw.prepare === true ? { prepare: true } : {}) };
  }
  if (raw.type === 'task') return { type: 'task', task: parseTask(raw.task) };
  throw new Error('Choose a schedule action');
};

export const parseSchedule = (raw: unknown): Schedule => {
  if (!isUnknownRecord(raw) || !isScheduleId(raw.id) || !text(raw.name, 60)
    || typeof raw.enabled !== 'boolean' || !isLocalTime(raw.at)) throw new Error('Invalid schedule');
  return {
    id: raw.id, name: text(raw.name, 60), enabled: raw.enabled, at: raw.at,
    repeat: parseRepeat(raw.repeat), condition: parseCondition(raw.condition), action: parseAction(raw.action),
  };
};

export const parseScheduleCommand = (raw: unknown): ScheduleCommand => {
  if (!isUnknownRecord(raw)) throw new Error('Invalid schedule request');
  if (raw.type === 'save') return { type: 'save', schedule: parseSchedule(raw.schedule) };
  if (raw.type === 'delete' && isScheduleId(raw.id)) return { type: 'delete', id: raw.id };
  if (typeof raw.enabled !== 'boolean') throw new Error('Choose On or Off');
  if (raw.type === 'set_enabled' && isScheduleId(raw.id)) {
    return { type: 'set_enabled', id: raw.id, enabled: raw.enabled };
  }
  if (raw.type === 'set_mode_schedules_enabled') return { type: raw.type, enabled: raw.enabled };
  if (raw.type === 'set_device_schedules_enabled' && text(raw.deviceId, 200)) {
    return { type: raw.type, deviceId: text(raw.deviceId, 200), enabled: raw.enabled };
  }
  throw new Error('Invalid schedule request');
};

/** Why a saved schedule cannot run as it stands. */
export type ScheduleEligibilityIssue =
  | 'condition_mode_missing' | 'mode_missing' | 'device_unavailable' | 'target_out_of_range';

/** What the schedule row and a refused save say about each issue, in the present tense. */
export const SCHEDULE_ELIGIBILITY_REASONS: Record<ScheduleEligibilityIssue, string> = {
  condition_mode_missing: 'A mode in this condition is no longer available. Edit the schedule.',
  mode_missing: 'This mode is no longer available. Edit the schedule.',
  device_unavailable: 'This device is not available for this Smart task. Edit the schedule.',
  target_out_of_range: 'The target is outside this device’s range.',
};

/** The target a task or an override asks of its device, checked against the same range. */
const deviceActionTarget = (
  action: Exclude<Schedule['action'], { type: 'mode' }>,
): { deviceId: string; kind: SmartTaskCandidateDevice['kind']; target: number } => (
  action.type === 'task'
    ? { deviceId: action.task.deviceId, kind: action.task.kind, target: action.task.target }
    : { deviceId: action.deviceId, kind: 'temperature', target: action.setting.targetC }
);

export const scheduleEligibilityIssue = (
  schedule: Schedule,
  modes: readonly string[],
  devices: readonly SmartTaskCandidateDevice[],
): ScheduleEligibilityIssue | null => {
  if (schedule.condition.type !== 'any' && schedule.condition.modes.some((mode) => !modes.includes(mode))) {
    return 'condition_mode_missing';
  }
  if (schedule.action.type === 'mode') return modes.includes(schedule.action.mode) ? null : 'mode_missing';
  const asked = deviceActionTarget(schedule.action);
  const device = devices.find((entry) => entry.deviceId === asked.deviceId);
  const goal = device ? resolveSmartTaskCandidateGoal(device, asked.kind) : null;
  if (!goal || (schedule.action.type === 'override' && device?.overridable !== true)) return 'device_unavailable';
  if (asked.target < goal.goalMin || asked.target > goal.goalMax) return 'target_out_of_range';
  return null;
};

/** Eligibility wording names a Smart task; an override schedule reads it about its override. */
export const forScheduleAction = (action: Schedule['action'], wording: string): string => (
  action.type === 'override' ? wording.replace('this Smart task', 'this override') : wording
);

export const scheduleEligibilityReason = (
  schedule: Schedule,
  modes: readonly string[],
  devices: readonly SmartTaskCandidateDevice[],
): string => {
  const issue = scheduleEligibilityIssue(schedule, modes, devices);
  return issue === null ? '' : forScheduleAction(schedule.action, SCHEDULE_ELIGIBILITY_REASONS[issue]);
};

const repeatsOverlap = (left: Schedule['repeat'], right: Schedule['repeat']): boolean => {
  if (left.type === 'weekly' && right.type === 'weekly') return left.days.some((day) => right.days.includes(day));
  if (left.type === 'once' && right.type === 'once') return left.date === right.date;
  if (left.type === 'weekly' && right.type === 'once') return left.days.includes(scheduleWeekday(right.date));
  return left.type === 'once' && right.type === 'weekly' && right.days.includes(scheduleWeekday(left.date));
};

export const scheduleConflict = (
  schedule: Schedule,
  schedules: readonly Schedule[],
): boolean => schedules.some((other) => {
  if (schedule.id === other.id || !schedule.enabled || !other.enabled || schedule.at !== other.at) return false;
  const sameTarget = schedule.action.type === other.action.type
    && scheduleActionDeviceId(schedule.action) === scheduleActionDeviceId(other.action);
  return sameTarget && repeatsOverlap(schedule.repeat, other.repeat);
});

/** Conflict at one occurrence, so a future one-off never blocks unrelated earlier days. */
export const scheduleConflictOnDate = (schedule: Schedule, schedules: readonly Schedule[], date: string): boolean => {
  const onDate = (repeat: Schedule['repeat']): boolean => repeat.type === 'once'
    ? repeat.date === date : repeat.days.includes(scheduleWeekday(date));
  return scheduleConflict(schedule, schedules.filter((other) => onDate(other.repeat)));
};

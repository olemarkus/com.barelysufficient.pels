import type { Schedule } from '../../packages/contracts/src/schedules';
import type { ModePreparationChainLink, ModePreparationOccurrence } from '../ports/modePreparation';
import { dueScheduleOccurrence, nextScheduleOccurrence, type ScheduleOccurrence } from './scheduleTime';

export type ModeSchedule = Schedule & { action: Extract<Schedule['action'], { type: 'mode' }> };

export const isModeSchedule = (schedule: Schedule): schedule is ModeSchedule => schedule.action.type === 'mode';

export const matchesMode = (condition: Schedule['condition'], mode: string): boolean => (
  condition.type === 'any' || condition.modes.includes(mode) === (condition.type === 'include')
);

export const resolveModeCondition = (
  condition: Schedule['condition'],
  resolveName: (mode: string) => string,
): Schedule['condition'] => condition.type === 'any'
  ? condition
  : { ...condition, modes: [...new Set(condition.modes.map(resolveName))] };

export const resolveScheduleModes = (schedule: Schedule, resolveName: (mode: string) => string): Schedule => ({
  ...schedule,
  condition: resolveModeCondition(schedule.condition, resolveName),
  action: isModeSchedule(schedule) ? { ...schedule.action, mode: resolveName(schedule.action.mode) } : schedule.action,
});

export type ScheduledModeOccurrence = { schedule: ModeSchedule; occurrence: ScheduleOccurrence };

export const orderedModeOccurrences = (
  schedules: Iterable<Schedule>,
  nowMs: number,
  timeZone: string,
  maxLeadMs: number,
  readReceipt: (scheduleId: string) => string,
  armedSince: (scheduleId: string) => number,
  isEligible: (schedule: ModeSchedule, date: string) => boolean,
): ScheduledModeOccurrence[] => {
  const enabled = [...schedules].filter(isModeSchedule).filter((schedule) => schedule.enabled);
  if (!enabled.some((schedule) => schedule.action.prepare)) return [];
  const actions = enabled.flatMap((schedule) => {
    const consumed = readReceipt(schedule.id);
    // Within the six-hour chain window, one occurrence per schedule is enough.
    const occurrence = dueScheduleOccurrence(schedule, armedSince(schedule.id), nowMs, timeZone, consumed)
      ?? nextScheduleOccurrence(schedule, nowMs, timeZone, consumed);
    return occurrence && occurrence.atMs - nowMs <= maxLeadMs && isEligible(schedule, occurrence.key.slice(0, 10))
      ? [{ schedule, occurrence }] : [];
  });
  // eslint-disable-next-line functional/immutable-data -- The array is private to this read.
  return actions.sort((left, right) => left.occurrence.atMs - right.occurrence.atMs);
};

export const firstMatchingModeOccurrence = (
  actions: readonly ScheduledModeOccurrence[],
  modes: { currentMode(): string; resolveModeName(mode: string): string },
): ScheduledModeOccurrence | undefined => {
  let mode: string | undefined;
  return actions.find(({ schedule }) => {
    const condition = resolveModeCondition(schedule.condition, (name) => modes.resolveModeName(name));
    return condition.type === 'any' || matchesMode(condition, mode ??= modes.currentMode());
  });
};

export const toModePreparationOccurrence = (
  schedule: ModeSchedule,
  atMs: number,
  resolveName: (mode: string) => string,
): ModePreparationOccurrence => ({
  scheduleId: schedule.id, mode: resolveName(schedule.action.mode), at: schedule.at, atMs,
});

export const buildModePreparationChain = (
  actions: readonly ScheduledModeOccurrence[],
  currentMode: string,
  resolveName: (mode: string) => string,
): readonly ModePreparationChainLink[] => {
  const possibleModes = new Set([currentMode]);
  const chain: ModePreparationChainLink[] = [];
  for (const [index, { schedule, occurrence }] of actions.entries()) {
    const neighbor = actions[index - 1]?.occurrence.atMs === occurrence.atMs
      || actions[index + 1]?.occurrence.atMs === occurrence.atMs;
    const condition = resolveModeCondition(schedule.condition, resolveName);
    if (![...possibleModes].every((mode) => matchesMode(condition, mode))) {
      if (chain.length > 0) break;
      continue;
    }
    // At a shared instant there is no safe ordering to assume for the handoff.
    if (neighbor) break;
    const link = toModePreparationOccurrence(schedule, occurrence.atMs, resolveName);
    // eslint-disable-next-line functional/immutable-data -- Local accumulator owns this array.
    chain.push({ ...link, occurrenceKey: occurrence.key, prepare: schedule.action.prepare === true });
    possibleModes.add(link.mode);
  }
  return chain;
};

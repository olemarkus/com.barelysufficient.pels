import { scheduleInstant } from './scheduleTime';
import type { ModePreparationPlan, ModePreparationPlanDevice, Schedule } from '../../packages/contracts/src/schedules';
import type { ModePreparationOccurrence } from '../ports/modePreparation';
import {
  isModeSchedule, toModePreparationOccurrence, type ScheduledModeOccurrence,
} from './modePreparationOccurrences';

// Results stored by earlier versions read "Skipped: …" and "Could not run: …", and the
// two successes had no full stop. A row reads them in today's wording, so its
// "Last: … · …" line keeps one colon.
const LEGACY_RESULT_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['Skipped: ', 'Skipped because '], ['Could not run: ', 'Could not run. '],
];
const LEGACY_RESULTS: Readonly<Record<string, string>> = {
  'Mode changed': 'Mode changed.', 'Smart task created': 'Smart task created.',
  "Waiting for the device's current Smart task to end.": 'Skipped because this device already has a Smart task.',
};
export const currentResultWording = (result: string): string => {
  const legacy = LEGACY_RESULTS[result];
  if (legacy) return legacy;
  const prefix = LEGACY_RESULT_PREFIXES.find(([old]) => result.startsWith(old));
  return prefix ? `${prefix[1]}${result.slice(prefix[0].length)}` : result;
};

export const formatScheduleTime = (atMs: number, timeZone: string): string => new Intl.DateTimeFormat('en-GB', {
  timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(atMs));

export const occurrenceLabel = (localOccurrence: string, timeZone: string): string => {
  const [date, at] = localOccurrence.split('|');
  const atMs = date && at ? scheduleInstant(date, at, timeZone) : undefined;
  return atMs === undefined ? '' : formatScheduleTime(atMs, timeZone);
};

export const projectModePreparation = (
  next: ScheduledModeOccurrence | undefined,
  readCurrentMode: () => string,
  resolveName: (mode: string) => string,
  preview: (occurrence: ModePreparationOccurrence) => ModePreparationPlanDevice[],
): ModePreparationPlan => {
  if (!next) return { state: 'waiting', reason: 'No mode schedule that has devices ready runs in the current mode.' };
  const { schedule, occurrence } = next;
  if (!schedule.action.prepare) {
    return { state: 'waiting', reason: `Plans once "${schedule.name}" runs at ${schedule.at}.` };
  }
  const preparation = toModePreparationOccurrence(schedule, occurrence.atMs, resolveName);
  const currentMode = readCurrentMode();
  if (preparation.mode === currentMode) {
    return { state: 'waiting', reason: `${currentMode} is already the mode. PELS plans again after the mode changes.` };
  }
  return {
    state: 'ready', scheduleId: schedule.id, scheduleName: schedule.name,
    currentMode, destinationMode: preparation.mode, atMs: occurrence.atMs, devices: preview(preparation),
  };
};

export const preparationPreviewUnavailable = {
  state: 'unavailable', reason: 'Mode preparation is temporarily unavailable.',
} as const;

export const preparationPreviewAvailability = (
  schedules: Iterable<Schedule>,
  modeChangesEnabled: boolean,
  running: boolean,
): ModePreparationPlan | undefined => {
  const configured = [...schedules].filter(isModeSchedule).filter((schedule) => schedule.action.prepare);
  if (configured.length === 0) return { state: 'inactive' };
  if (!modeChangesEnabled) return { state: 'waiting', reason: 'Mode schedules are paused.' };
  if (!configured.some((schedule) => schedule.enabled)) {
    return { state: 'waiting', reason: 'Turn on a mode schedule that has devices ready to see its plan.' };
  }
  return running ? undefined : preparationPreviewUnavailable;
};

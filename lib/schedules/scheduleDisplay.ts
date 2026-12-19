import { nextScheduleOccurrence, scheduleInstant } from './scheduleTime';
import { formatHourMinute, formatWeekdayDayMonthShort } from '../../packages/shared-domain/src/utils/dateLabels';
import { getZonedParts } from '../../packages/shared-domain/src/utils/dateUtils';
import type {
  ModePreparationPlan, Schedule, ScheduleEntry,
} from '../../packages/contracts/src/schedules';
import type { SettingsUiSmartTaskDevicesResponse } from '../../packages/contracts/src/smartTaskEdit';
import { scheduleConflictOnDate, scheduleEligibilityReason } from '../../packages/shared-domain/src/settings/schedules';
import type {
  ModePreparationOccurrence, ModePreparationPreview, ModePreparationReadiness,
} from '../ports/modePreparation';
import type { ScheduleReceiptStore } from './scheduleReceipts';
import {
  isModeSchedule, resolveScheduleModes, toModePreparationOccurrence, type ScheduledModeOccurrence,
} from './modePreparationOccurrences';

/** The accepted catalog generation for a complete settings projection. */
export type ScheduleCatalog = { modes: string[]; taskDevices: SettingsUiSmartTaskDevicesResponse };

type ScheduleDisplayReads = {
  clock: { getTimezone(): string };
  receipts: Pick<ScheduleReceiptStore, 'read'>;
  getNowMs(): number;
  resolveModeName(mode: string): string;
};

const PAUSED_REASONS: Record<Schedule['action']['type'], string> = {
  mode: 'Scheduled mode changes are off',
  task: 'Scheduled Smart tasks for this device are off',
  override: 'Scheduled overrides for this device are off',
};

const modeReferences = (
  schedule: Schedule, modes: readonly string[], resolveName: (mode: string) => string,
): ScheduleEntry['modeReferences'] => {
  const conditions = schedule.condition.type === 'any' ? [] : schedule.condition.modes;
  const names = isModeSchedule(schedule) ? [...conditions, schedule.action.mode] : conditions;
  return [...new Set(names)].flatMap((stored) => {
    const resolved = resolveName(stored);
    return stored !== resolved && modes.includes(resolved) ? [{ stored, resolved }] : [];
  });
};

const catalogEligibility = (schedule: Schedule, catalog: ScheduleCatalog): string => {
  if (isModeSchedule(schedule)) return scheduleEligibilityReason(schedule, catalog.modes, []);
  return catalog.taskDevices.state === 'ready'
    ? scheduleEligibilityReason(schedule, catalog.modes, catalog.taskDevices.devices)
    : 'Device details are temporarily unavailable. Try again.';
};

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

// `Fri 18 Dec, 07:00`, built from the zoned fields so no `Intl` formatter is
// built in the app process (see `utils/dateLabels.ts`).
export const formatScheduleTime = (atMs: number, timeZone: string): string => {
  const parts = getZonedParts(new Date(atMs), timeZone);
  return `${formatWeekdayDayMonthShort(parts)}, ${formatHourMinute(parts)}`;
};

export const occurrenceLabel = (localOccurrence: string, timeZone: string): string => {
  const [date, at] = localOccurrence.split('|');
  const atMs = date && at ? scheduleInstant(date, at, timeZone) : undefined;
  return atMs === undefined ? '' : formatScheduleTime(atMs, timeZone);
};

export const projectScheduleEntry = (
  schedule: Schedule,
  catalog: ScheduleCatalog,
  schedules: Iterable<Schedule>,
  groupPaused: boolean,
  port: ScheduleDisplayReads,
): ScheduleEntry => {
  const now = port.getNowMs();
  const timeZone = port.clock.getTimezone();
  const receipt = port.receipts.read(schedule.id);
  const resolveName = (mode: string): string => port.resolveModeName(mode);
  const base = {
    schedule: structuredClone(schedule), modeReferences: modeReferences(schedule, catalog.modes, resolveName),
    nextAtMs: null, nextLabel: '', lastResult: receipt ? currentResultWording(receipt.lastResult) : '',
    lastLabel: receipt ? occurrenceLabel(receipt.localOccurrence, timeZone) : '',
  };
  if (!schedule.enabled) return { ...base, state: 'off', reason: 'No future triggers' };
  const next = nextScheduleOccurrence(schedule, now, timeZone, receipt?.localOccurrence);
  const invalid = catalogEligibility(resolveScheduleModes(schedule, resolveName), catalog);
  const conflict = next !== undefined && scheduleConflictOnDate(schedule, [...schedules], next.key.slice(0, 10));
  if (invalid || conflict) {
    const reason = invalid || 'Another enabled schedule has the same time and target.';
    return { ...base, state: 'invalid', reason };
  }
  if (!next) return { ...base, state: 'finished', reason: 'No future triggers' };
  if (groupPaused) return { ...base, state: 'paused', reason: PAUSED_REASONS[schedule.action.type] };
  return { ...base, state: 'on', reason: '', nextAtMs: next.atMs, nextLabel: formatScheduleTime(next.atMs, timeZone) };
};

export const projectModePreparation = (
  next: ScheduledModeOccurrence | undefined,
  readCurrentMode: () => string,
  resolveName: (mode: string) => string,
  preview: (occurrence: ModePreparationOccurrence) => ModePreparationPreview,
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
  const devices = preview(preparation);
  if (devices === 'paused') return preparationPausedWithSmartTasks;
  return {
    state: 'ready', scheduleId: schedule.id, scheduleName: schedule.name,
    currentMode, destinationMode: preparation.mode, atMs: occurrence.atMs, devices: [...devices],
  };
};

/** Mode preparation runs from Smart tasks, so it pauses while they are paused. */
export const preparationPausedWithSmartTasks = {
  state: 'unavailable', reason: 'Mode preparation waits until PELS can check its Smart tasks.',
} as const;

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

export const formatModePreparationReadiness = ({ ready, total }: ModePreparationReadiness): string => {
  if (total === 0) return '';
  if (total === 1) return ready ? 'The device was ready.' : 'The device was below its target.';
  return `${ready} of ${total} devices were ready.`;
};

const SUCCESS_RESULTS: Record<Schedule['action']['type'], string> = {
  mode: 'Mode changed.', task: 'Smart task created.', override: 'Override started.',
};

export const scheduleSuccessResult = (action: Schedule['action']['type'], readiness: string | undefined): string => {
  const result = SUCCESS_RESULTS[action];
  return readiness ? `${result} ${readiness}` : result;
};

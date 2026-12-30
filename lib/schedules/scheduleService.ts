import type {
  ModePreparationPlan, Schedule, ScheduleCommand, ScheduleControls, ScheduleEntry, SchedulesSnapshot,
} from '../../packages/contracts/src/schedules';
import type { SmartTaskCandidateDevice } from '../../packages/contracts/src/smartTaskEdit';
import {
  MAX_SCHEDULES, SCHEDULE_ELIGIBILITY_REASONS, forScheduleAction, isScheduleDeletion, isScheduleId, parseSchedule,
  parseScheduleCommand, scheduleActionDeviceId, scheduleConflict, scheduleConflictOnDate, scheduleEligibilityIssue,
  type ScheduleEligibilityIssue,
} from '../../packages/shared-domain/src/settings/schedules';
import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { SettingsPort } from '../ports/homeyRuntime';
import { getLogger } from '../logging/logger';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import type { TimerRegistry } from '../utils/timerRegistry';
import { traceRuntimeWork } from '../utils/runtimeTrace';
import {
  preparationPreviewAvailability, preparationPreviewUnavailable, projectModePreparation, projectScheduleEntry,
  scheduleSuccessResult, type ScheduleCatalog,
} from './scheduleDisplay';
import { flowModePreparationSchedule, isExpiredFlowModePreparation } from './flowModePreparation';
import { ModePreparationFlow } from './modePreparationFlow';
import { ScheduleSkip } from './scheduleSkip';
import type { ScheduleReceipt, ScheduleReceiptStore } from './scheduleReceipts';
import { dueScheduleOccurrence, nextScheduleOccurrence, scheduleInstant } from './scheduleTime';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink,
  type ModePreparationChainRead, type ModePreparationOccurrence, type ModePreparationOccurrenceState,
  type ModePreparationPreview, type ModePreparationRead, type NotifyModePreparation,
} from '../ports/modePreparation';
import {
  buildModePreparationChain, firstMatchingModeOccurrence, isModeSchedule, matchesMode,
  orderedModeOccurrences, resolveScheduleModes, toModePreparationOccurrence,
  type ModeSchedule, type ScheduledModeOccurrence,
} from './modePreparationOccurrences';

export const SCHEDULE_PREFIX = 'schedule.';
export const SCHEDULE_MODES_ENABLED = 'schedule_modes_enabled';
export const SCHEDULE_TASK_ENABLED_PREFIX = 'schedule_task_enabled.';
const logger = getLogger('schedules');
// What an occurrence records when its schedule could not run as saved.
const ELIGIBILITY_SKIP_RESULTS: Record<ScheduleEligibilityIssue, string> = {
  condition_mode_missing: 'Skipped because a mode in its condition was no longer available.',
  mode_missing: 'Skipped because the mode was no longer available.',
  device_unavailable: 'Skipped because the device was not available for this Smart task.',
  target_out_of_range: 'Skipped because the target was outside the device’s range.',
};

/** Complete runtime collaborators; the owner resolves every SDK/config read before execution. */
export type ScheduleRuntimePort = {
  settings: Pick<SettingsPort, 'get' | 'getKeys' | 'set' | 'unset'>;
  clock: { getTimezone(): string };
  timers: TimerRegistry;
  receipts: ScheduleReceiptStore;
  getNowMs(): number;
  listModes(): string[];
  resolveModeName(raw: string): string;
  currentMode(): string;
  listTaskDevices(): SmartTaskCandidateDevice[];
  execute(schedule: Schedule, scheduledAtMs: number): Promise<void>;
  previewPreparation(occurrence: ModePreparationOccurrence): ModePreparationPreview;
  preparationResult(occurrence: ModePreparationOccurrence): string;
  notifyPreparation: NotifyModePreparation;
};

const groupPaused = (schedule: Schedule, controls: ScheduleControls): boolean => {
  const deviceId = scheduleActionDeviceId(schedule.action);
  return deviceId === null ? !controls.modeChangesEnabled : controls.disabledTaskDeviceIds.includes(deviceId);
};

const controlBoolean = (settings: ScheduleRuntimePort['settings'], keys: readonly string[], key: string): boolean => {
  if (!keys.includes(key)) return true;
  const value = settings.get(key);
  if (typeof value !== 'boolean') throw new Error('Schedule controls are temporarily unavailable. Try again.');
  return value;
};

export class ScheduleService {
  private schedules = new Map<string, Schedule>();
  private controls: ScheduleControls = { modeChangesEnabled: true, disabledTaskDeviceIds: [] };
  private readonly armedAt = new Map<string, number>();
  private readonly preparationReceipts = new Map<string, string>();
  private executingModeOccurrence?: { scheduleId: string; occurrenceKey: string };
  private configurationTrusted = false;
  private lastCheckAt = 0;
  private latestTickAt = 0;
  private ticking = false;
  private running = false;
  private loading = false;
  private activeTick: Promise<void> = Promise.resolve();

  private readonly preparationFlow = new ModePreparationFlow(
    () => this.readModePreparationChain(), () => this.port.getNowMs(),
    (...args) => this.port.notifyPreparation(...args),
  );
  constructor(private readonly port: ScheduleRuntimePort) {}
  reportActivePreparation = this.preparationFlow.observe;
  isPreparingMode = (mode: string): boolean => this.preparationFlow.isPreparing(this.port.resolveModeName(mode));

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastCheckAt = this.port.getNowMs();
    this.latestTickAt = this.lastCheckAt;
    try { this.load(); } catch (error) { logger.error({ event: 'schedule_load_failed', err: error }); }
    this.port.timers.registerInterval('scheduleTriggers', setInterval(() => {
      void this.tick().catch((error: unknown) => logger.error({ event: 'schedule_tick_failed', err: error }));
    }, 15_000));
  }

  async stop(): Promise<void> {
    this.running = false;
    this.port.timers.clear('scheduleTriggers');
    try { await this.activeTick; } catch (error) {
      logger.error({ event: 'schedule_stop_drain_failed', err: error });
    }
    this.preparationReceipts.clear();
    this.preparationFlow.clear();
    this.configurationTrusted = false;
    this.lastCheckAt = 0;
    this.latestTickAt = 0;
  }

  onSettingsChanged(key: string): void {
    if (!key.startsWith(SCHEDULE_PREFIX) && key !== SCHEDULE_MODES_ENABLED
      && !key.startsWith(SCHEDULE_TASK_ENABLED_PREFIX)) return;
    this.preparationReceipts.clear();
    try { this.load(); } catch (error) { logger.error({ event: 'schedule_load_failed', err: error }); }
  }

  private load(): void {
    if (this.loading) return;
    this.loading = true;
    try {
      this.loadConfiguration();
      this.configurationTrusted = true;
    } catch (error) {
      this.configurationTrusted = false;
      throw error;
    } finally {
      this.loading = false;
    }
  }

  private loadConfiguration(): void {
    const keyList = readSettingsKeyList(this.port.settings);
    if (keyList.status === 'unavailable') throw new Error('Schedules are temporarily unavailable. Try again.');
    const { keys } = keyList;
    const next = new Map<string, Schedule>();
    const deleted: string[] = [];
    for (const key of keys.filter((entry) => entry.startsWith(SCHEDULE_PREFIX))) {
      const id = key.slice(SCHEDULE_PREFIX.length);
      if (!isScheduleId(id)) throw new Error('A saved schedule is unavailable. Try again.');
      const raw = this.port.settings.get(key);
      if (isScheduleDeletion(raw)) { deleted.push(id); continue; }
      const schedule = parseSchedule(raw);
      if (schedule.id !== id) throw new Error('A saved schedule is unavailable. Try again.');
      next.set(id, schedule);
    }
    if (next.size > MAX_SCHEDULES) throw new Error(`Use at most ${MAX_SCHEDULES} schedules.`);
    const controls: ScheduleControls = {
      modeChangesEnabled: controlBoolean(this.port.settings, keys, SCHEDULE_MODES_ENABLED),
      disabledTaskDeviceIds: keys.filter((key) => key.startsWith(SCHEDULE_TASK_ENABLED_PREFIX))
        .filter((key) => !controlBoolean(this.port.settings, keys, key))
        .map((key) => key.slice(SCHEDULE_TASK_ENABLED_PREFIX.length)),
    };
    this.acceptConfiguration(next, controls);
    for (const id of deleted) {
      this.port.receipts.delete(id);
      this.port.settings.unset(`${SCHEDULE_PREFIX}${id}`);
    }
    this.schedules = next;
    this.controls = controls;
  }

  private acceptConfiguration(next: Map<string, Schedule>, controls: ScheduleControls): void {
    const now = this.port.getNowMs();
    for (const schedule of next.values()) {
      const changed = JSON.stringify(this.schedules.get(schedule.id)) !== JSON.stringify(schedule);
      const resumed = groupPaused(schedule, this.controls) && !groupPaused(schedule, controls);
      if (changed || resumed) this.armedAt.set(schedule.id, now);
    }
    for (const id of this.schedules.keys()) {
      if (!next.has(id)) { this.armedAt.delete(id); this.port.receipts.delete(id); }
    }
  }

  /** Configuration-only reads for Flow selection and control; no eligibility or receipt projection. */
  definitions(): Schedule[] {
    this.load();
    return [...this.schedules.values()].map((schedule) => structuredClone(schedule));
  }

  lookup(id: string): Schedule {
    this.load();
    return structuredClone(this.requireSchedule(id));
  }

  listModes(): string[] {
    return this.port.listModes();
  }

  /**
   * Arm one future mode change from a Flow. Each destination mode and day keeps its own one-off
   * schedule, so requests for different modes coexist and a repeat for the same mode moves it.
   * Flow requests from earlier days are removed with the write.
   */
  prepareModeBy(mode: string, readyBy: string): void {
    this.load();
    const now = this.port.getNowMs();
    const timeZone = this.port.clock.getTimezone();
    const today = getDateKeyInTimeZone(new Date(now), timeZone);
    const todayAt = scheduleInstant(today, readyBy, timeZone);
    const date = todayAt !== undefined && todayAt > now ? today : shiftDateKey(today, 1);
    const expired = [...this.schedules.values()].filter((schedule) => isExpiredFlowModePreparation(schedule, today));
    this.write({
      type: 'save', schedule: flowModePreparationSchedule(mode, this.port.resolveModeName(mode), readyBy, date),
    });
    for (const schedule of expired) this.write({ type: 'delete', id: schedule.id });
  }

  read(includeModePreparation = false): SchedulesSnapshot {
    this.load();
    const schedules = [...this.schedules.values()];
    const catalog = this.readCatalog(schedules);
    return {
      timeZone: this.port.clock.getTimezone(), modes: [...catalog.modes], controls: structuredClone(this.controls),
      entries: schedules.map((schedule) => this.entry(schedule, catalog)),
      ...(includeModePreparation ? { preparationPlan: this.readPreparationPlan() } : {}),
    };
  }

  private readCatalog(schedules: readonly Schedule[]): ScheduleCatalog {
    const modes = this.listModes();
    if (!schedules.some((schedule) => schedule.enabled && schedule.action.type === 'task')) {
      return { modes, taskDevices: { state: 'ready', devices: [] } };
    }
    try {
      return { modes, taskDevices: { state: 'ready', devices: this.port.listTaskDevices() } };
    } catch (error) {
      logger.error({ event: 'schedule_task_catalog_unavailable', err: error });
      return { modes, taskDevices: { state: 'unavailable' } };
    }
  }

  private entry(schedule: Schedule, catalog: ScheduleCatalog): ScheduleEntry {
    try {
      return projectScheduleEntry(
        schedule, catalog, this.schedules.values(), groupPaused(schedule, this.controls), this.port,
      );
    } catch (error) {
      logger.error({ event: 'schedule_entry_unavailable', scheduleId: schedule.id, err: error });
      return {
        schedule: structuredClone(schedule), modeReferences: [],
        state: 'invalid', nextAtMs: null, nextLabel: '', lastResult: '', lastLabel: '',
        reason: 'Schedule details are temporarily unavailable. Try again.',
      };
    }
  }

  write(raw: unknown): void {
    const command = parseScheduleCommand(raw);
    this.load();
    if (command.type === 'save') this.save(command.schedule);
    else if (command.type === 'delete') {
      this.requireSchedule(command.id);
      this.port.settings.unset(`${SCHEDULE_PREFIX}${command.id}`);
      this.port.receipts.delete(command.id);
    } else if (command.type === 'set_enabled') {
      const schedule = { ...this.requireSchedule(command.id), enabled: command.enabled };
      if (command.enabled) this.save(schedule);
      else this.port.settings.set(`${SCHEDULE_PREFIX}${command.id}`, schedule);
    } else this.writeGroup(command);
  }

  private requireSchedule(id: string): Schedule {
    const schedule = this.schedules.get(id);
    if (!schedule) throw new Error('This schedule no longer exists.');
    return schedule;
  }

  private resolveModes(schedule: Schedule): Schedule {
    return resolveScheduleModes(schedule, (mode) => this.port.resolveModeName(mode));
  }

  private eligibility(schedule: Schedule): ScheduleEligibilityIssue | null {
    const devices = schedule.action.type === 'mode' ? [] : this.port.listTaskDevices();
    return scheduleEligibilityIssue(this.resolveModes(schedule), this.listModes(), devices);
  }

  private save(schedule: Schedule): void {
    const issue = this.eligibility(schedule);
    if (issue) throw new Error(SCHEDULE_ELIGIBILITY_REASONS[issue]);
    if (!this.schedules.has(schedule.id) && this.schedules.size >= MAX_SCHEDULES) {
      throw new Error(`Use at most ${MAX_SCHEDULES} schedules.`);
    }
    const future = [...this.schedules.values()].filter((other) => other.repeat.type !== 'once'
      || nextScheduleOccurrence(other, this.port.getNowMs(), this.port.clock.getTimezone()) !== undefined);
    if (scheduleConflict(schedule, future)) {
      throw new Error('Another enabled schedule has the same time and target. Choose a different time.');
    }
    if (schedule.repeat.type === 'once') {
      const at = scheduleInstant(schedule.repeat.date, schedule.at, this.port.clock.getTimezone());
      if (at === undefined || at <= this.port.getNowMs()) throw new Error('Choose a future date and time.');
    }
    this.port.settings.set(`${SCHEDULE_PREFIX}${schedule.id}`, schedule);
  }

  private writeGroup(command: Exclude<ScheduleCommand, { type: 'save' | 'delete' | 'set_enabled' }>): void {
    if (command.type === 'set_mode_schedules_enabled') {
      this.port.settings.set(SCHEDULE_MODES_ENABLED, command.enabled);
      return;
    }
    const known = [...this.schedules.values()].some((schedule) => (
      schedule.action.type === 'task' && schedule.action.task.deviceId === command.deviceId
    )) || this.port.listTaskDevices().some((device) => device.deviceId === command.deviceId);
    if (!known) throw new Error('This device is not available for scheduled Smart tasks.');
    this.port.settings.set(`${SCHEDULE_TASK_ENABLED_PREFIX}${command.deviceId}`, command.enabled);
  }

  tick(): Promise<void> {
    if (!this.running || this.ticking) return Promise.resolve();
    this.ticking = true;
    this.activeTick = traceRuntimeWork('schedule_tick', () => this.runTick()).finally(() => { this.ticking = false; });
    return this.activeTick;
  }

  private async runTick(): Promise<void> {
    this.preparationReceipts.clear();
    const now = this.port.getNowMs();
    const after = this.lastCheckAt;
    const latestTickAt = this.latestTickAt;
    this.latestTickAt = Math.max(latestTickAt, now);
    if (after === 0) { this.lastCheckAt = now; return; }
    if (now < latestTickAt) return;
    this.load();
    let inspectedAll = true;
    for (const schedule of this.dueSchedules(after, now)) {
      if (!this.running) break;
      try { await this.runDue(schedule, after); } catch (error) {
        inspectedAll = false;
        logger.error({ event: 'schedule_run_failed', scheduleId: schedule.id, err: error });
      }
    }
    // Keep unconsumed occurrences in the bounded catch-up window after a read
    // or receipt failure. Durable receipts prevent replay of inspected peers.
    if (inspectedAll) this.lastCheckAt = Math.max(this.lastCheckAt, now);
  }

  /** The earliest eligible mode action governs, including a mode action with preparation off. */
  readModePreparation(): ModePreparationRead {
    return this.readPreparation((actions) => {
      const next = firstMatchingModeOccurrence(actions, this.port);
      return next?.schedule.action.prepare
        ? this.preparationOccurrence(next.schedule, next.occurrence.atMs) : undefined;
    });
  }

  readModePreparationChain(): ModePreparationChainRead {
    if (!this.running || !this.configurationTrusted) return 'unavailable';
    return this.readPreparation((actions) => actions.length === 0 ? [] : buildModePreparationChain(
      actions, this.port.currentMode(), (mode) => this.port.resolveModeName(mode),
    )) ?? [];
  }

  readModePreparationOccurrence(link: ModePreparationChainLink, purpose?: 'handoff'): ModePreparationOccurrenceState {
    const now = this.port.getNowMs();
    if (!this.running || !this.configurationTrusted || now < this.latestTickAt) return 'unavailable';
    try {
      const executing = this.executingModeOccurrence;
      if (executing?.scheduleId === link.scheduleId && executing.occurrenceKey === link.occurrenceKey) return 'pending';
      if (this.readPreparationReceipt(link.scheduleId) >= link.occurrenceKey) return 'settled';
      const since = Math.max(this.lastCheckAt, this.armedAt.get(link.scheduleId) ?? now, now - SCHEDULE_CATCH_UP_MS);
      if (link.atMs <= since) return 'lapsed';
      return this.matchesPreparationLink(link, purpose) ? 'pending' : 'lapsed';
    } catch (error) {
      logger.error({ event: 'schedule_preparation_occurrence_unavailable', err: error });
      return 'unavailable';
    }
  }

  private matchesPreparationLink(link: ModePreparationChainLink, purpose?: 'handoff'): boolean {
    const schedule = this.schedules.get(link.scheduleId);
    if (!this.controls.modeChangesEnabled || !schedule?.enabled || !isModeSchedule(schedule)) return false;
    if (Boolean(schedule.action.prepare) !== link.prepare) return false;
    if (this.port.resolveModeName(schedule.action.mode) !== link.mode) return false;
    if (purpose === 'handoff' && this.skipReason(schedule, link.occurrenceKey.slice(0, 10))) return false;
    const occurrence = nextScheduleOccurrence(schedule, link.atMs - 1, this.port.clock.getTimezone());
    return occurrence?.key === link.occurrenceKey && occurrence.atMs === link.atMs;
  }

  private readPreparationPlan(): ModePreparationPlan {
    const availability = preparationPreviewAvailability(
      this.schedules.values(), this.controls.modeChangesEnabled, this.running,
    );
    if (availability) return availability;
    try {
      const actions = this.findModeActions(Infinity, (id) => this.port.receipts.read(id)?.localOccurrence ?? '');
      if (actions === 'unavailable') return preparationPreviewUnavailable;
      return projectModePreparation(
        firstMatchingModeOccurrence(actions, this.port), () => this.port.currentMode(),
        (mode) => this.port.resolveModeName(mode),
        (occurrence) => this.port.previewPreparation(occurrence),
      );
    } catch (error) {
      logger.error({ event: 'schedule_preparation_preview_unavailable', err: error });
      return preparationPreviewUnavailable;
    }
  }

  private preparationOccurrence(schedule: ModeSchedule, atMs: number): ModePreparationOccurrence {
    return toModePreparationOccurrence(schedule, atMs, (mode) => this.port.resolveModeName(mode));
  }

  private readPreparation<T>(
    select: (actions: readonly ScheduledModeOccurrence[]) => T,
  ): T | 'unavailable' | undefined {
    if (!this.running || !this.controls.modeChangesEnabled) return undefined;
    try {
      const actions = this.findModeActions(MAX_MODE_PREPARATION_LEAD_MS, (id) => this.readPreparationReceipt(id));
      return actions === 'unavailable' ? actions : select(actions);
    } catch (error) {
      logger.error({ event: 'schedule_preparation_unavailable', err: error });
      return 'unavailable';
    }
  }

  private findModeActions(
    maxLeadMs: number, readReceipt: (scheduleId: string) => string,
  ): ScheduledModeOccurrence[] | 'unavailable' {
    const now = this.port.getNowMs();
    if (now < this.latestTickAt) return 'unavailable';
    return orderedModeOccurrences(
      this.schedules.values(), now, this.port.clock.getTimezone(), maxLeadMs, readReceipt,
      (id) => Math.max(this.lastCheckAt, this.armedAt.get(id) ?? now),
      (entry, date) => !this.eligibilitySkipReason(entry, date),
    );
  }

  private readPreparationReceipt(scheduleId: string): string {
    const cached = this.preparationReceipts.get(scheduleId);
    if (cached !== undefined) return cached;
    const consumed = this.port.receipts.read(scheduleId)?.localOccurrence ?? '';
    this.preparationReceipts.set(scheduleId, consumed);
    return consumed;
  }

  private dueSchedules(after: number, now: number): Schedule[] {
    const timeZone = this.port.clock.getTimezone();
    return [...this.schedules.values()].flatMap((schedule) => {
      const occurrence = dueScheduleOccurrence(
        schedule, Math.max(after, this.armedAt.get(schedule.id) ?? now), now, timeZone,
      );
      return occurrence ? [{ schedule, occurrence }] : [];
    }).sort((a, b) => a.occurrence.atMs - b.occurrence.atMs).map(({ schedule }) => schedule);
  }

  private async runDue(schedule: Schedule, after: number): Promise<void> {
    // A prior action can await a transport while the UI or a Flow changes the configuration.
    if (!this.running) return;
    this.load();
    const current = this.schedules.get(schedule.id);
    if (JSON.stringify(current) !== JSON.stringify(schedule) || !schedule.enabled
      || groupPaused(schedule, this.controls)) return;
    const now = this.port.getNowMs();
    const receipt = this.port.receipts.read(schedule.id);
    const occurrence = dueScheduleOccurrence(
      schedule, Math.max(after, this.armedAt.get(schedule.id) ?? now), now,
      this.port.clock.getTimezone(), receipt?.localOccurrence,
    );
    if (!occurrence) return;
    const lastResult = this.skipResult(schedule, occurrence.key.slice(0, 10));
    const preparation = lastResult ? undefined : this.capturePreparation(schedule, occurrence.atMs);
    const consumed = {
      localOccurrence: occurrence.key, consumedAtMs: now, lastResult: lastResult || 'Trigger recorded.',
    };
    // Persist synchronous skips and read failures before yielding or attempting another settings read.
    this.port.receipts.write(schedule.id, consumed);
    this.preparationReceipts.delete(schedule.id);
    if (lastResult) return;
    this.executingModeOccurrence = isModeSchedule(schedule)
      ? { scheduleId: schedule.id, occurrenceKey: occurrence.key } : undefined;
    try {
      try {
        await this.port.execute(schedule, occurrence.atMs);
      } catch (error) {
        this.finalize(schedule, consumed, this.failureResult(schedule, error));
        return;
      }
      logger.info({ event: 'schedule_triggered', scheduleId: schedule.id, scheduledAtMs: occurrence.atMs });
      this.finalize(schedule, consumed, scheduleSuccessResult(schedule.action.type, preparation?.readiness));
    } finally {
      this.executingModeOccurrence = undefined;
    }
    this.preparationFlow.finish(preparation?.occurrence);
  }

  private finalize(schedule: Schedule, consumed: ScheduleReceipt, result: string): void {
    try {
      const keyList = readSettingsKeyList(this.port.settings);
      if (keyList.status === 'unavailable') throw new Error('Schedule settings are unavailable');
      const key = `${SCHEDULE_PREFIX}${schedule.id}`;
      if (!keyList.keys.includes(key)) return;
      const raw = this.port.settings.get(key);
      if (isScheduleDeletion(raw) || JSON.stringify(parseSchedule(raw)) !== JSON.stringify(schedule)) return;
      const receipt = this.port.receipts.read(schedule.id);
      if (!receipt || receipt.localOccurrence !== consumed.localOccurrence
        || receipt.consumedAtMs !== consumed.consumedAtMs) return;
      this.port.receipts.write(schedule.id, { ...consumed, lastResult: result });
    } catch (error) {
      // The pre-action receipt remains durable; failure here can never authorise a replay.
      logger.error({ event: 'schedule_finalize_failed', scheduleId: schedule.id, err: error });
    }
  }

  private skipResult(schedule: Schedule, date: string): string {
    try { return this.skipReason(schedule, date); } catch (error) {
      return this.failureResult(schedule, error);
    }
  }

  private eligibilitySkipReason(schedule: Schedule, date: string): string {
    const issue = this.eligibility(schedule);
    if (issue) return forScheduleAction(schedule.action, ELIGIBILITY_SKIP_RESULTS[issue]);
    if (scheduleConflictOnDate(schedule, [...this.schedules.values()], date)) {
      return 'Skipped because another schedule has the same time and target.';
    }
    return '';
  }

  private skipReason(schedule: Schedule, date: string): string {
    const issue = this.eligibilitySkipReason(schedule, date);
    if (issue) return issue;
    const { condition } = this.resolveModes(schedule);
    return condition.type === 'any' || matchesMode(condition, this.port.currentMode())
      ? '' : 'Skipped because the current mode did not match the schedule condition.';
  }

  private capturePreparation(
    schedule: Schedule, atMs: number,
  ): { occurrence: ModePreparationOccurrence; readiness: string } | undefined {
    if (!isModeSchedule(schedule) || !schedule.action.prepare) return undefined;
    let occurrence: ModePreparationOccurrence | undefined;
    try {
      occurrence = this.preparationOccurrence(schedule, atMs);
      return { occurrence, readiness: this.port.preparationResult(occurrence) };
    } catch (error) {
      logger.error({ event: 'schedule_preparation_result_unavailable', scheduleId: schedule.id, err: error });
      return occurrence && { occurrence, readiness: '' };
    }
  }

  private failureResult(schedule: Schedule, error: unknown): string {
    if (error instanceof ScheduleSkip) return error.message;
    logger.error({ event: 'schedule_run_failed', scheduleId: schedule.id, err: error });
    return error instanceof Error
      ? `Could not run. ${error.message}`.slice(0, 240) : 'Could not run this schedule.';
  }

}

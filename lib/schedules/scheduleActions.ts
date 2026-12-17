import { scheduleInstant } from '../../packages/shared-domain/src/scheduleTime';
import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { Schedule, ScheduleOverrideAction } from '../../packages/contracts/src/schedules';
import type { CreateSmartTaskCandidateDevicesRead } from '../../packages/contracts/src/widgetHostApi';
import type { SmartTaskCandidateDevice } from '../../packages/contracts/src/smartTaskEdit';
import type { SmartTaskHomeScope } from '../../packages/contracts/src/smartTaskHomeScope';
import {
  normalizeDeferredObjectiveSettingsEntry,
} from '../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { buildSmartTaskCandidateDevices } from '../objectives/deferredObjectives/smartTaskCandidateDevices';
import { ScheduleSkip } from './scheduleSkip';
import { readActiveDeviceOverride, startDeviceOverride } from '../overrides/deviceOverrides';
import type { SettingsPort } from '../ports/homeyRuntime';
import { rejectForSmartTaskHomeScope } from '../objectives/deferredObjectives/smartTaskCreateLane';
import {
  buildSmartTaskCandidateBase,
  resolveSmartTaskWriteDeadline,
} from '../objectives/deferredObjectives/smartTaskCandidateRequest';
import { setSmartTaskDeadline, type SmartTaskCommandPort } from '../objectives/deferredObjectives/smartTaskCommands';
import type {
  DeparturePreferencePolicy, ObjectiveWriteOutcome,
} from '../objectives/deferredObjectives/objectiveWrite';
import type { EvDepartureMode } from '../../packages/contracts/src/deferredObjectiveSettings';

// Like a Flow card, a schedule saved without a charging preference keeps the task's own.
const departurePolicy = (mode: EvDepartureMode | undefined): DeparturePreferencePolicy => (
  mode === undefined ? 'preserve' : 'replace'
);

const requireTaskWrite = (outcome: ObjectiveWriteOutcome): void => {
  if (outcome.persisted) return;
  const { reason } = outcome;
  switch (reason) {
    case 'device_not_planned': throw new Error('PELS does not manage this device.');
    case 'device_in_sub_home': throw new Error('This device is in a separately metered home.');
    case 'device_not_found': throw new Error('The device was not found.');
    case 'device_unavailable':
    case 'device_not_eligible':
    case 'invalid_candidate': throw new Error('The Smart task is unavailable for this device.');
    case 'untrusted_absence':
    case 'ownership_unavailable': throw new Error('The Smart task could not be saved.');
    default: {
      const exhaustive: never = reason;
      throw new Error(`Unexpected task write refusal: ${exhaustive}`);
    }
  }
};

export function requireScheduledTaskCandidates(read: CreateSmartTaskCandidateDevicesRead): SmartTaskCandidateDevice[] {
  if (read.state !== 'ready') throw new Error('Smart-task devices are temporarily unavailable.');
  return buildSmartTaskCandidateDevices(read.devices);
}

/** Commands shared with manual/Flow actions; this executor owns no device writes. */
type ScheduleActionHost = Pick<SmartTaskCommandPort, 'upsertDeferredObjectiveForDevice'> & {
  resolveSmartTaskHomeScope(deviceId: string): SmartTaskHomeScope;
  listTaskDevices(): SmartTaskCandidateDevice[];
  handleOperatingModeChange(mode: string): Promise<void>;
  settings: SettingsPort;
  getNowMs(): number;
};

export class ScheduleActionExecutor {
  constructor(private readonly host: ScheduleActionHost, private readonly clock: { getTimezone(): string }) {}

  async execute(schedule: Schedule, scheduledAtMs: number): Promise<void> {
    if (schedule.action.type === 'mode') {
      await this.host.handleOperatingModeChange(schedule.action.mode);
      return;
    }
    if (schedule.action.type === 'override') {
      this.startOverride(schedule.action, scheduledAtMs);
      return;
    }
    const request = schedule.action.task;
    const scope = rejectForSmartTaskHomeScope(this.host.resolveSmartTaskHomeScope(request.deviceId));
    if (scope === 'unavailable') throw new Error('The device is temporarily unavailable.');
    if (scope) throw new ScheduleSkip('Skipped because this device is not available for a scheduled Smart task.');
    // Resolve against the occurrence, not a late timer: a passed deadline never rolls a run into tomorrow.
    const timeZone = this.clock.getTimezone();
    const date = getDateKeyInTimeZone(new Date(scheduledAtMs), timeZone);
    const readyDate = request.readyByLocalTime <= schedule.at ? shiftDateKey(date, 1) : date;
    const deadlineAtMs = scheduleInstant(readyDate, request.readyByLocalTime, timeZone);
    if (deadlineAtMs === undefined) {
      throw new ScheduleSkip('Skipped because the ready-by time does not exist on this date.');
    }
    const deadline = resolveSmartTaskWriteDeadline({ ...request, deadlineAtMs }, timeZone, this.host.getNowMs());
    if (!deadline.ok) throw new ScheduleSkip('Skipped because the ready-by time had already passed.');
    const entry = normalizeDeferredObjectiveSettingsEntry({
      ...buildSmartTaskCandidateBase(request.kind, request.target, deadline.deadlineAtMs),
      departureMode: request.departureMode,
      enabled: true,
      // Unchecked options leave the standing grant alone.
      rescue: {
        ...(request.exemptFromBudget ? { exemptFromBudget: 'always' } : {}),
        ...(request.limitLowerPriorityDevices ? { limitLowerPriorityDevices: 'always' } : {}),
        ...(request.pauseLowerPriorityDevices ? { pauseLowerPriorityDevices: 'always' } : {}),
      },
      scheduleSource: { id: schedule.id, name: schedule.name },
    });
    if (!entry) throw new Error('The task target is invalid.');
    const device = this.host.listTaskDevices().find((candidate) => candidate.deviceId === request.deviceId);
    if (!device) throw new Error('The device was not found.');
    requireTaskWrite(setSmartTaskDeadline(
      this.host, request.deviceId, device.deviceName, entry, departurePolicy(request.departureMode),
    ));
  }

  /**
   * The override runs from the occurrence, not from a late timer, so it ends
   * when the schedule says. One already in force on the device is left alone:
   * a schedule starts an override, it never replaces one.
   */
  private startOverride(action: ScheduleOverrideAction, scheduledAtMs: number): void {
    const { settings } = this.host;
    const nowMs = this.host.getNowMs();
    if (scheduledAtMs + action.minutes * 60_000 <= nowMs) {
      throw new ScheduleSkip('Skipped because the override would already have ended.');
    }
    if (readActiveDeviceOverride(settings, action.deviceId, nowMs) !== null) {
      throw new ScheduleSkip('Skipped because this device already has an override.');
    }
    const outcome = startDeviceOverride(settings, action.deviceId, action, scheduledAtMs);
    if (outcome === 'temperature_control_off') {
      throw new ScheduleSkip('Skipped because the device is set to Keep the new temperature.');
    }
    if (outcome === 'unavailable') throw new Error('The override could not be saved.');
  }
}

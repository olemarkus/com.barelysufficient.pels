import type { ScheduleService } from '../lib/schedules/scheduleService';
import { getLogger } from '../lib/logging/logger';
import type { ModePreparationOccurrence } from '../lib/ports/modePreparation';
import type { FlowAutocompleteResult, FlowHomeyLike, FlowManagerLike } from '../lib/utils/types';
import type { Schedule } from '../packages/contracts/src/schedules';
import type {
  SettingsUiSmartTaskDevicesResponse, SmartTaskCandidateDevice,
} from '../packages/contracts/src/smartTaskEdit';
import { buildDeviceAutocompleteOptions } from './deviceArgs';
import { readFlowDeviceArg, readFlowRawArg, readFlowStringArg, validateReadyBy } from './flowArgParsers';
import { getModeOptions } from './modeArgs';
import { deadlineLabels } from '../packages/shared-domain/src/smartTaskCopy/deadlineLabels';
import { compareTextForDisplay } from '../packages/shared-domain/src/textOrder';

type ScheduleCardsOwner = Pick<
  ScheduleService, 'definitions' | 'lookup' | 'write' | 'listModes' | 'prepareModeBy' | 'isPreparingMode'
>;
type ScheduleOption = FlowAutocompleteResult & { description: string };

const PREPARATION_TRIGGER_IDS = {
  started: 'mode_preparation_started',
  finished: 'mode_preparation_finished',
} as const;

export function emitModePreparationFlow(
  flow: FlowManagerLike, transition: keyof typeof PREPARATION_TRIGGER_IDS, occurrence: ModePreparationOccurrence,
): void {
  const publish = async () => {
    const card = flow.getTriggerCard(PREPARATION_TRIGGER_IDS[transition]);
    await card.trigger?.({ mode: occurrence.mode });
  };
  void publish().catch((err: unknown) => getLogger('flow/mode-preparation').warn({
    event: 'mode_preparation_flow_trigger_failed', transition, mode: occurrence.mode, err,
  }));
}

function selectedSchedule(owner: ScheduleCardsOwner, args: unknown): Schedule {
  const id = readFlowStringArg(args, 'schedule');
  if (!id) throw new Error('Select a schedule.');
  return owner.lookup(id);
}

function scheduleDescription(schedule: Schedule, catalog: SettingsUiSmartTaskDevicesResponse): string {
  const { action } = schedule;
  if (action.type === 'mode') return `Change mode to ${action.mode} at ${schedule.at}`;
  const deviceId = action.type === 'task' ? action.task.deviceId : action.deviceId;
  const device = catalog.state === 'ready'
    ? catalog.devices.find((candidate) => candidate.deviceId === deviceId) : undefined;
  const name = device?.deviceName ?? (catalog.state === 'ready' ? 'Unavailable device' : 'Device details unavailable');
  if (action.type === 'override') return `${name} · Override ${action.setting.targetC}°C · Start at ${schedule.at}`;
  const goal = `${action.task.target}${deadlineLabels(action.task.kind).targetUnit}`;
  return `${name} · ${goal} · Create at ${schedule.at}`;
}

/** Flow controls use the same named schedules and enable flags as the settings UI. */
export function registerScheduleFlowCards(
  homey: FlowHomeyLike,
  schedules: ScheduleCardsOwner,
  getTaskDevices: () => readonly SmartTaskCandidateDevice[],
): void {
  const taskDeviceLabels = (): SettingsUiSmartTaskDevicesResponse => {
    try { return { state: 'ready', devices: [...getTaskDevices()] }; } catch { return { state: 'unavailable' }; }
  };
  const scheduleOptions = async (query: string): Promise<ScheduleOption[]> => {
    const definitions = schedules.definitions();
    const catalog: SettingsUiSmartTaskDevicesResponse = definitions.some((schedule) => schedule.action.type === 'task')
      ? taskDeviceLabels() : { state: 'ready', devices: [] };
    const search = query.trim().toLowerCase();
    return definitions.map((schedule) => ({
      id: schedule.id,
      name: schedule.name,
      description: scheduleDescription(schedule, catalog),
    })).filter((option) => `${option.name} ${option.description}`.toLowerCase().includes(search))
      .sort((a, b) => compareTextForDisplay(a.name, b.name));
  };

  for (const [id, enabled] of [['enable_schedule', true], ['disable_schedule', false]] as const) {
    const card = homey.flow.getActionCard(id);
    card.registerArgumentAutocompleteListener('schedule', scheduleOptions);
    card.registerRunListener(async (args: unknown) => {
      const schedule = selectedSchedule(schedules, args);
      schedules.write({ type: 'set_enabled', id: schedule.id, enabled });
      return true;
    });
  }

  for (const [id, enabled] of [['enable_mode_schedules', true], ['disable_mode_schedules', false]] as const) {
    homey.flow.getActionCard(id).registerRunListener(async () => {
      schedules.write({ type: 'set_mode_schedules_enabled', enabled });
      return true;
    });
  }

  const deviceOptions = async (query: string): Promise<FlowAutocompleteResult[]> => {
    const scheduled = new Set(schedules.definitions().flatMap((schedule) => (
      schedule.action.type === 'task' ? [schedule.action.task.deviceId] : []
    )));
    if (scheduled.size === 0) return [];
    const catalog = taskDeviceLabels();
    return buildDeviceAutocompleteOptions([...scheduled].map((id) => {
      const device = catalog.state === 'ready' ? catalog.devices.find((entry) => entry.deviceId === id) : undefined;
      return { id, name: device?.deviceName || `Device details unavailable · ${id}` };
    }), query);
  };
  for (const [id, enabled] of [
    ['enable_device_task_schedules', true], ['disable_device_task_schedules', false],
  ] as const) {
    const card = homey.flow.getActionCard(id);
    card.registerArgumentAutocompleteListener('device', deviceOptions);
    card.registerRunListener(async (args: unknown) => {
      const deviceId = readFlowDeviceArg(args);
      if (!deviceId) throw new Error('Select a device.');
      schedules.write({ type: 'set_device_schedules_enabled', deviceId, enabled });
      return true;
    });
  }

  const modeOptions = async (query: string): Promise<FlowAutocompleteResult[]> => (
    getModeOptions(schedules.listModes(), query)
  );

  const prepareMode = homey.flow.getActionCard('prepare_operating_mode');
  prepareMode.registerArgumentAutocompleteListener('mode', modeOptions);
  prepareMode.registerRunListener(async (args: unknown) => {
    const mode = readFlowStringArg(args, 'mode');
    if (!mode) throw new Error('Select a mode.');
    schedules.prepareModeBy(mode, validateReadyBy(readFlowRawArg(args, 'ready_by')));
    return true;
  });

  const preparingMode = homey.flow.getConditionCard('is_preparing_operating_mode');
  preparingMode.registerArgumentAutocompleteListener('mode', modeOptions);
  preparingMode.registerRunListener(async (args: unknown) => {
    const mode = readFlowStringArg(args, 'mode');
    if (!mode) throw new Error('Select a mode.');
    return schedules.isPreparingMode(mode);
  });

  const condition = homey.flow.getConditionCard('schedule_is_enabled');
  condition.registerArgumentAutocompleteListener('schedule', scheduleOptions);
  condition.registerRunListener(async (args: unknown) => selectedSchedule(schedules, args).enabled);
}

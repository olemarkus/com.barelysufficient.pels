import {
  ScheduleActionExecutor, ScheduleService, createScheduleReceiptStore, requireScheduledTaskCandidates,
  type ScheduleRuntimePort,
} from '../lib/schedules';
import { emitModePreparationFlow, registerScheduleFlowCards } from '../flowCards/scheduleCards';

import type { AppContext } from '../lib/app/appContext';
import type { ModePreparationResolver } from '../lib/thermostat/modePreparation';
import { createScheduledSmartTaskHost } from './appSmartTaskCommands';

type ScheduledModeCatalog = {
  getAllModes(): ReadonlySet<string>;
  resolveModeName(mode: string): string;
  getOperatingMode(): string;
};

export const createAppSchedules = (
  ctx: AppContext,
  modes: ScheduledModeCatalog,
  preparation: Pick<ModePreparationResolver, 'preview' | 'isPreparingMode' | 'startedFor'>,
  preparationResult: ScheduleRuntimePort['preparationResult'],
): ScheduleService => {
  const listTaskDevices = () => requireScheduledTaskCandidates(ctx.getCreateSmartTaskCandidateDevices());
  const executor = new ScheduleActionExecutor(createScheduledSmartTaskHost(ctx, listTaskDevices), ctx.homey.clock);
  const schedules = new ScheduleService({
    settings: ctx.homey.settings, clock: ctx.homey.clock, timers: ctx.timers,
    receipts: createScheduleReceiptStore(ctx.getUserdataDatabase()),
    getNowMs: () => ctx.getNow().getTime(),
    listModes: () => Array.from(modes.getAllModes()),
    resolveModeName: modes.resolveModeName,
    currentMode: modes.getOperatingMode,
    listTaskDevices,
    execute: (schedule, at) => executor.execute(schedule, at),
    previewPreparation: preparation.preview,
    isPreparationStarted: preparation.startedFor,
    preparationResult,
    preparationFinished: (occurrence) => emitModePreparationFlow(ctx.homey.flow, 'finished', occurrence),
  });
  registerScheduleFlowCards(ctx.homey, schedules, listTaskDevices, modes.resolveModeName, preparation.isPreparingMode);
  return schedules;
};

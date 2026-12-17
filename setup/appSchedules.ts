import {
  ScheduleActionExecutor, ScheduleService, createScheduleReceiptStore, requireScheduledTaskCandidates,
  type ScheduleRuntimePort,
} from '../lib/schedules';
import { emitModePreparationFlow, registerScheduleFlowCards } from '../flowCards/scheduleCards';

import type { SmartTaskAppContext } from './appInit/runtimeUserObjectives';
import { createScheduledSmartTaskHost } from './appSmartTaskCommands';

type ScheduledModeCatalog = {
  getAllModes(): ReadonlySet<string>;
  resolveModeName(mode: string): string;
  getOperatingMode(): string;
};

export const createAppSchedules = (
  ctx: SmartTaskAppContext,
  modes: ScheduledModeCatalog,
  previewPreparation: ScheduleRuntimePort['previewPreparation'],
  preparationResult: ScheduleRuntimePort['preparationResult'],
  preparationWrites?: Parameters<typeof createScheduledSmartTaskHost>[2],
): ScheduleService => {
  const listTaskDevices = () => requireScheduledTaskCandidates(ctx.getCreateSmartTaskCandidateDevices());
  const executor = new ScheduleActionExecutor(
    createScheduledSmartTaskHost(ctx, listTaskDevices, preparationWrites), ctx.homey.clock,
  );
  const schedules = new ScheduleService({
    settings: ctx.homey.settings, clock: ctx.homey.clock, timers: ctx.timers,
    receipts: createScheduleReceiptStore(ctx.getUserdataDatabase()),
    getNowMs: () => ctx.getNow().getTime(),
    listModes: () => Array.from(modes.getAllModes()),
    resolveModeName: modes.resolveModeName,
    currentMode: modes.getOperatingMode,
    listTaskDevices,
    execute: (schedule, at) => executor.execute(schedule, at),
    previewPreparation,
    preparationResult,
    notifyPreparation: (transition, occurrence) => emitModePreparationFlow(ctx.homey.flow, transition, occurrence),
  });
  registerScheduleFlowCards(ctx.homey, schedules, listTaskDevices);
  return schedules;
};

import type { AppContext } from '../../lib/app/appContext';
import {
  allowsModePreparationTemperature, ModePreparationDevicePlanner, readModePreparationReadiness,
  readSmartModePreparationPreview,
  type ModePreparationModeReads,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { ModePreparationLifecycle } from '../../lib/objectives/deferredObjectives/modePreparationLifecycle';
import {
  createModePreparationLifecycleStore,
} from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readDeferredObjectiveRoster, readSmartTaskOpen } from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  buildTaskEvaluationSnapshot, type TaskEvaluationSource,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import { resolveModePreparationLeadMs } from '../../lib/objectives/deferredObjectives/modePreparationLead';
import type { PlanInputSnapshotDevice } from '../../lib/planInput/runtimeDeviceRead';
import type { ModePreparationOccurrence, ModePreparationReadiness } from '../../lib/ports/modePreparation';
import type { ScheduleService } from '../../lib/schedules/scheduleService';
import { getMainDecisionMode, requirePlanService } from './contextGuards';
import { buildDeferredObjectiveDeviceWriteDeps, requireDeferredObjectiveActivePlanRecorder } from './deferredRecorders';
import { bindModePreparationResolver } from './temperatureSetpointsSeam';
import { createAppSchedules } from '../appSchedules';
import type { AppRuntimeHandles } from '../appRuntimeHandles';
import { formatModePreparationReadiness } from '../../lib/schedules/scheduleDisplay';

const createModePreparationLifecycleForApp = (
  ctx: AppContext,
  modes: ModePreparationModeReads,
  schedules: ScheduleService,
  source: TaskEvaluationSource,
): ModePreparationLifecycle => {
  const planner = new ModePreparationDevicePlanner(source);
  return new ModePreparationLifecycle({
    store: createModePreparationLifecycleStore(ctx.getUserdataDatabase()),
    readChain: () => schedules.readModePreparationChain(),
    readOccurrence: (link) => schedules.readModePreparationOccurrence(link),
    plan: (links, nowMs) => {
      const roster = readDeferredObjectiveRoster(ctx.homey.settings);
      const operating = source.getOperatingMode?.();
      if (roster.status === 'unavailable' || operating === null) return 'unavailable';
      const devices = requirePlanService(ctx).getPlanDevices();
      const budget = operating?.mode === 'price_only' ? null : ctx.dailyBudgetService?.getSnapshot() ?? null;
      const snapshot = buildTaskEvaluationSnapshot(source, nowMs, devices, roster.settings, budget, {
        kind: 'preview', candidateDeviceId: '',
      }, operating);
      return planner.plan(
        snapshot, devices, links, modes.currentMode(), modes.modeTargets(),
        (id) => ctx.observedTemperatureModeUpdates.allowsLimiting(id) && allowsOrdinaryTemperature(ctx, id),
        source.getNativeTaskPriceRevision?.(),
      );
    },
    objectiveWrites: (nowMs) => buildDeferredObjectiveDeviceWriteDeps(ctx, nowMs),
  });
};

const allowsOrdinaryTemperature = (ctx: AppContext, deviceId: string): boolean => {
  return allowsModePreparationTemperature(
    getMainDecisionMode(ctx), ctx.priceOptimizationSettings[deviceId]?.enabled === true,
  );
};

export const bindAppModePreparation = (
  ctx: AppContext,
  modes: ModePreparationModeReads,
  readSchedules: () => ScheduleService | undefined,
  readDevice: (deviceId: string) => PlanInputSnapshotDevice | undefined,
  readDevices: () => readonly PlanInputSnapshotDevice[],
) => bindModePreparationResolver(
  ctx, modes, () => readSchedules()?.readModePreparation(), readDevice, readDevices, {
    usesFixedStart: (device) => allowsOrdinaryTemperature(ctx, device.id)
      && (!ctx.priceCoordinator?.getPriceOptimizationEnabled()
        || !('currentDrawKw' in device && typeof device.currentDrawKw === 'number')),
    smartTaskState: (id) => readSmartTaskOpen(ctx.homey.settings, id, ctx.getNow().getTime()),
    leadMs: (device, fromC, targetC) => resolveModePreparationLeadMs(ctx.powerTracker, device, fromC, targetC),
    readChain: () => readSchedules()?.readModePreparationChain() ?? 'unavailable',
  },
);

const readSmartModePreparationReadiness = (
  ctx: AppContext, lifecycle: ModePreparationLifecycle | undefined, occurrence: ModePreparationOccurrence,
): ModePreparationReadiness => readModePreparationReadiness(
  lifecycle?.readReadinessTargets(occurrence) ?? [],
  (deviceId) => {
    const temperature = ctx.observer.getObservedTemperature(deviceId);
    return temperature.kind === 'observed' ? temperature.value.currentTemperature : undefined;
  },
);

export const createAppModePreparationSchedules = (
  ctx: AppContext,
  catalog: Parameters<typeof createAppSchedules>[1] & { getModeDeviceTargets: ModePreparationModeReads['modeTargets'] },
  fixedStart: ReturnType<typeof bindModePreparationResolver>,
  source: TaskEvaluationSource,
  recordTakeover: NonNullable<Parameters<typeof createAppSchedules>[4]>,
) => {
  const preview: typeof fixedStart.preview = (occurrence) => [
    ...fixedStart.preview(occurrence),
    ...readSmartModePreparationPreview(
      lifecycle.readPreviewParticipants(occurrence), occurrence,
      requireDeferredObjectiveActivePlanRecorder(ctx).getActivePlansSnapshot(),
      catalog.getModeDeviceTargets()[catalog.getOperatingMode()] ?? {}, ctx.getNow().getTime(),
    ),
  ];
  const schedules = createAppSchedules(ctx, catalog, preview, (occurrence) => formatModePreparationReadiness(
    fixedStart.readiness(requirePlanService(ctx).getPlanDevices(), occurrence),
    readSmartModePreparationReadiness(ctx, lifecycle, occurrence),
  ), recordTakeover);
  const lifecycle = createModePreparationLifecycleForApp(ctx, {
    currentMode: catalog.getOperatingMode, modeTargets: catalog.getModeDeviceTargets,
  }, schedules, source);
  return { schedules, lifecycle };
};

export const bindPreparationTakeover = (
  readHandles: () => AppRuntimeHandles,
): ModePreparationLifecycle['recordUserTakeover'] => (
  (...args) => readHandles().modePreparationLifecycle?.recordUserTakeover(...args)
);

export const bindPreparedTemperatureAuthorization = (
  ctx: AppContext,
  readClaim: (deviceId: string, nowMs: number) => number | null,
  fixedStart: (deviceId: string) => number | null,
) => (deviceId: string): number | null => (
  readClaim(deviceId, ctx.getNow().getTime()) ?? fixedStart(deviceId)
);

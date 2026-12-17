import type { AppContext } from '../../lib/app/appContext';
import {
  applySmartPreparationTemperatureHolds, readModePreparationReadiness, readSmartModePreparationPreview,
  type ModePreparationModeReads,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import {
  bindFixedStartPreparation, bindModePreparationPlanning, bindPreparationTemperatureRead,
} from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import { ModePreparationLifecycle } from '../../lib/objectives/deferredObjectives/modePreparationLifecycle';
import {
  createModePreparationLifecycleStore,
} from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readSmartTaskOpen } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { refreshUserGoalShadow } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import type { TaskEvaluationSource } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { PreparationObjectiveWrites } from '../../lib/objectives/deferredObjectives/objectiveWrite';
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

export const bindAppModePreparation = (
  ctx: AppContext,
  modes: ModePreparationModeReads,
  readSchedules: () => ScheduleService | undefined,
  readDevice: (deviceId: string) => PlanInputSnapshotDevice | undefined,
  readDevices: () => readonly PlanInputSnapshotDevice[],
) => bindModePreparationResolver(
  ctx, modes, () => readSchedules()?.readModePreparation(), readDevice, readDevices, {
    usesFixedStart: bindFixedStartPreparation({
      getOperatingMode: () => getMainDecisionMode(ctx),
      getPriceOptimizationEnabled: () => ctx.priceCoordinator?.getPriceOptimizationEnabled(),
      getPriceSettings: (id) => ctx.priceOptimizationSettings[id],
    }),
    smartTaskState: (id) => readSmartTaskOpen(ctx.homey.settings, id, ctx.getNow().getTime()),
    leadMs: (device, fromC, targetC, nowMs) => (
      resolveModePreparationLeadMs(ctx.powerTracker, device, fromC, targetC, nowMs)
    ),
    readChain: () => readSchedules()?.readModePreparationChain() ?? 'unavailable',
  },
);

const readSmartModePreparationReadiness = (
  ctx: AppContext, lifecycle: ModePreparationLifecycle | undefined, occurrence: ModePreparationOccurrence,
): ModePreparationReadiness => readModePreparationReadiness(
  lifecycle?.readReadinessTargets(occurrence) ?? [],
  bindPreparationTemperatureRead((id) => ctx.observer.getObservedTemperature(id)),
);

export const createAppModePreparationSchedules = (
  ctx: AppContext,
  catalog: Parameters<typeof createAppSchedules>[1] & { getModeDeviceTargets: ModePreparationModeReads['modeTargets'] },
  fixedStart: ReturnType<typeof bindModePreparationResolver>,
  source: TaskEvaluationSource,
  preparationWrites: PreparationObjectiveWrites,
) => {
  const planning = bindModePreparationPlanning(source, {
    currentMode: catalog.getOperatingMode,
    modeTargets: catalog.getModeDeviceTargets,
    settings: ctx.homey.settings,
    readDevices: () => requirePlanService(ctx).getPlanDevices(),
    readChain: () => schedules.readModePreparationChain(),
    readBudget: () => ctx.dailyBudgetService?.getSnapshot() ?? null,
    getPriceSettings: (id) => ctx.priceOptimizationSettings[id],
    allowsLimiting: (id) => ctx.observedTemperatureModeUpdates.allowsLimiting(id),
  });
  const preview: typeof fixedStart.preview = (occurrence) => {
    const nowMs = ctx.getNow().getTime();
    const accepted = readSmartModePreparationPreview(
      lifecycle.readPreviewParticipants(occurrence), occurrence,
      requireDeferredObjectiveActivePlanRecorder(ctx).getActivePlansSnapshot(),
      catalog.getModeDeviceTargets()[catalog.getOperatingMode()] ?? {}, nowMs,
    );
    const pending = planning.preview(
      occurrence, nowMs, lifecycle.readBlockedPreviewDevices(occurrence, nowMs), accepted,
    );
    const smart = applySmartPreparationTemperatureHolds([...accepted, ...pending], fixedStart.readTemperatureHold);
    return [...fixedStart.preview(occurrence), ...smart];
  };
  const schedules = createAppSchedules(ctx, catalog, preview, (occurrence) => formatModePreparationReadiness(
    fixedStart.readiness(requirePlanService(ctx).getPlanDevices(), occurrence),
    readSmartModePreparationReadiness(ctx, lifecycle, occurrence),
  ), preparationWrites);
  const database = ctx.getUserdataDatabase();
  const store = createModePreparationLifecycleStore(database);
  refreshUserGoalShadow(database, ctx.homey.settings, store, ctx.getNow().getTime());
  const lifecycle = new ModePreparationLifecycle({
    store,
    readChain: () => schedules.readModePreparationChain(),
    readOccurrence: (link) => schedules.readModePreparationOccurrence(link),
    plan: planning.plan,
    objectiveWrites: (nowMs) => buildDeferredObjectiveDeviceWriteDeps(ctx, nowMs),
  });
  return { schedules, lifecycle };
};

export const bindPreparationObjectiveWrites = (
  readHandles: () => AppRuntimeHandles,
): PreparationObjectiveWrites => ({
  preparePreparationTakeover: (...args) => readHandles().modePreparationLifecycle?.prepareUserTakeover(...args),
  clearPreparationDisplacedUser: (...args) => (
    readHandles().modePreparationLifecycle?.clearDisplacedUser(...args) ?? 'unavailable'
  ),
});

export const bindPreparedTemperatureAuthorization = (
  ctx: AppContext,
  readClaim: (deviceId: string, nowMs: number) => number | null,
  fixedStart: (deviceId: string) => number | null,
) => (deviceId: string): number | null => (
  readClaim(deviceId, ctx.getNow().getTime()) ?? fixedStart(deviceId)
);

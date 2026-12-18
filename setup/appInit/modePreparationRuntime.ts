import type { SmartTaskAppContext } from './runtimeUserObjectives';
import type { AppServiceWiringDeps } from '../appServiceWiring';
import type { AppContext } from '../../lib/app/appContext';
import {
  applySmartPreparationTemperatureHolds, readModePreparationReadiness, readSmartModePreparationPreview,
  type ModePreparationModeReads,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import {
  bindFixedStartPreparation, bindModePreparationGoalCandidates, bindModePreparationPlanning,
  bindPreparationTemperatureRead,
} from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import {
  ModePreparationGoalProducer, type PreparationGoalProducerDeps,
} from '../../lib/objectives/deferredObjectives/modePreparationGoalProducer';
import { createModePreparationGoalStore } from '../../lib/objectives/deferredObjectives/modePreparationGoalStore';
import { ModePreparationLifecycle } from '../../lib/objectives/deferredObjectives/modePreparationLifecycle';
import {
  createModePreparationLifecycleStore,
} from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readSmartTaskOpen } from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { TaskEvaluationSource } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { UserGoalAuthority } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import type { PreparationObjectiveWrites } from '../../lib/objectives/deferredObjectives/objectiveWrite';
import { resolveModePreparationLeadMs } from '../../lib/objectives/deferredObjectives/modePreparationLead';
import type { PlanInputSnapshotDevice } from '../../lib/planInput/runtimeDeviceRead';
import type { ModePreparationOccurrence, ModePreparationReadiness } from '../../lib/ports/modePreparation';
import type { ScheduleService } from '../../lib/schedules/scheduleService';
import { getMainDecisionMode, readAcceptedFixedPreparation, requirePlanService } from './contextGuards';
import { buildDeferredObjectiveSlotWriteDeps, requireDeferredObjectiveActivePlanRecorder } from './deferredRecorders';
import { bindModePreparationResolver } from './temperatureSetpointsSeam';
import { createAppSchedules } from '../appSchedules';
import type { AppRuntimeHandles } from '../appRuntimeHandles';
import { formatModePreparationReadiness } from '../../lib/schedules/scheduleDisplay';

export const bindAppModePreparation = (
  ctx: SmartTaskAppContext,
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
    smartTaskState: (id) => readSmartTaskOpen(ctx.readUserObjectiveStore(), id, ctx.getNow().getTime()),
    leadMs: (device, fromC, targetC, nowMs) => (
      resolveModePreparationLeadMs(ctx.powerTracker, device, fromC, targetC, nowMs)
    ),
    readChain: () => readSchedules()?.readModePreparationChain() ?? 'unavailable',
  },
);

const readSmartModePreparationReadiness = (
  ctx: AppContext,
  lifecycle: Pick<ModePreparationLifecycle, 'readReadinessTargets'> | undefined,
  occurrence: ModePreparationOccurrence,
): ModePreparationReadiness => readModePreparationReadiness(
  lifecycle?.readReadinessTargets(occurrence) ?? [],
  bindPreparationTemperatureRead((id) => ctx.observer.getObservedTemperature(id)),
);

export const createAppModePreparationSchedules = (
  ctx: SmartTaskAppContext,
  catalog: Parameters<typeof createAppSchedules>[1] & { getModeDeviceTargets: ModePreparationModeReads['modeTargets'] },
  fixedStart: ReturnType<typeof bindModePreparationResolver>,
  source: TaskEvaluationSource,
  preparationWrites: PreparationObjectiveWrites,
  authority: UserGoalAuthority['kind'],
) => {
  const planning = bindModePreparationPlanning(source, {
    currentMode: catalog.getOperatingMode,
    modeTargets: catalog.getModeDeviceTargets,
    settings: ctx.readUserObjectiveStore(),
    readDevices: () => requirePlanService(ctx).getPlanDevices(),
    readChain: () => schedules.readModePreparationChain(),
    readBudget: () => ctx.dailyBudgetService?.getSnapshot() ?? null,
    getPriceSettings: (id) => ctx.priceOptimizationSettings[id],
    allowsLimiting: (id) => ctx.observedTemperatureModeUpdates.allowsLimiting(id),
  });
  const preview: typeof fixedStart.preview = (occurrence) => {
    const nowMs = ctx.getNow().getTime();
    if (goals) {
      const smart = readSmartModePreparationPreview(
        goals.readPreviewParticipants(occurrence, nowMs), occurrence,
        requireDeferredObjectiveActivePlanRecorder(ctx).getPlanningSnapshot(),
        catalog.getModeDeviceTargets()[catalog.getOperatingMode()] ?? {}, nowMs,
      );
      return [...goals.readFixedStartPreview(occurrence, nowMs),
        ...applySmartPreparationTemperatureHolds(smart, fixedStart.readTemperatureHold)];
    }
    if (!lifecycle) return [];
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
    lifecycle ? fixedStart.readiness(requirePlanService(ctx).getPlanDevices(), occurrence) : { ready: 0, total: 0 },
    readSmartModePreparationReadiness(ctx, goals ?? lifecycle, occurrence),
  ), preparationWrites);
  const legacy = authority === 'unavailable' ? undefined
    : createModePreparationLifecycleStore(ctx.getUserdataDatabase());
  const lifecycle = authority === 'legacy' && legacy ? new ModePreparationLifecycle({
    store: legacy,
    readChain: () => schedules.readModePreparationChain(),
    readOccurrence: (link) => schedules.readModePreparationOccurrence(link),
    plan: planning.plan,
    objectiveWrites: (nowMs) => buildDeferredObjectiveSlotWriteDeps(ctx, nowMs),
  }) : undefined;
  const goals = authority === 'canonical' && legacy ? bindAppPreparationGoalProducer(ctx, {
    currentMode: catalog.getOperatingMode, modeTargets: catalog.getModeDeviceTargets,
  }, schedules, source, fixedStart.readTemperatureHold, legacy) : undefined;
  return { schedules, lifecycle, goals };
};

/** Bind the occurrence producer for the accepted user-goal authority path. */
export const bindAppPreparationGoalProducer = (
  ctx: AppContext,
  modes: ModePreparationModeReads,
  schedules: Pick<ScheduleService, 'readModePreparationChain' | 'readModePreparationOccurrence'>,
  source: TaskEvaluationSource,
  readHold: PreparationGoalProducerDeps['readHold'],
  legacy: ReturnType<typeof createModePreparationLifecycleStore>,
): ModePreparationGoalProducer => new ModePreparationGoalProducer({
  store: createModePreparationGoalStore(ctx.getUserdataDatabase(), legacy),
  readChain: () => schedules.readModePreparationChain(),
  readOccurrence: (link) => schedules.readModePreparationOccurrence(link),
  awaitsHandoff: (link) => schedules.readModePreparationOccurrence(link, 'handoff') === 'pending',
  readAcceptedFixedTargets: () => readAcceptedFixedPreparation(ctx),
  project: bindModePreparationGoalCandidates(source, {
    ...modes,
    readDevices: () => requirePlanService(ctx).getPlanDevices(),
    getPriceSettings: (id) => ctx.priceOptimizationSettings[id],
    allowsLimiting: (id) => ctx.observedTemperatureModeUpdates.allowsLimiting(id),
  }),
  readHold,
});

export const bindPreparationObjectiveWrites = (
  readHandles: () => AppRuntimeHandles,
): PreparationObjectiveWrites => ({
  preparePreparationTakeover: (...args) => readHandles().modePreparationLifecycle?.prepareUserTakeover(...args),
  // Only legacy preparation can displace a user goal. Until its owner can
  // check the unreadable slot, the caller cannot confirm a displaced goal.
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

export const bindCurrentPreparedModeTargets = (
  { ctx, handles, getPreparedModeTargets }: Pick<AppServiceWiringDeps, 'ctx' | 'handles' | 'getPreparedModeTargets'>,
): AppServiceWiringDeps['getPreparedModeTargets'] => (devices, holds) => (
  handles.userObjectives?.kind === 'legacy' ? getPreparedModeTargets(devices, holds)
    : handles.modePreparationGoals?.readFixedStartTargets(ctx.getNow().getTime(), holds) ?? new Map()
);

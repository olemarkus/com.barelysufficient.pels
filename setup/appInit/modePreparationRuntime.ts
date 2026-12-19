import type { SmartTaskAppContext } from './runtimeUserObjectives';
import type { AppServiceWiringDeps } from '../appServiceWiring';
import type { AppContext } from '../../lib/app/appContext';
import {
  applySmartPreparationTemperatureHolds, readModePreparationReadiness, readSmartModePreparationPreview,
  type ModePreparationModeReads,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import {
  bindModePreparationGoalCandidates, bindPreparationTemperatureHold, bindPreparationTemperatureRead,
} from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import {
  ModePreparationGoalProducer, type PreparationGoalProducerDeps,
} from '../../lib/objectives/deferredObjectives/modePreparationGoalProducer';
import { createModePreparationGoalStore } from '../../lib/objectives/deferredObjectives/modePreparationGoalStore';
import {
  createModePreparationLifecycleStore,
} from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import type { TaskEvaluationSource } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { UserGoalAuthorityOwner } from '../../lib/objectives/deferredObjectives/userGoalAuthorityOwner';
import type { ModePreparationOccurrence } from '../../lib/ports/modePreparation';
import type { ScheduleService } from '../../lib/schedules/scheduleService';
import type { ModePreparationPlanDevice } from '../../packages/contracts/src/schedules';
import { readAcceptedFixedPreparation, requirePlanService } from './contextGuards';
import { requireDeferredObjectiveActivePlanRecorder } from './deferredRecorders';
import { bindTemporaryTemperatureRead } from './temperatureSetpointsSeam';
import { createAppSchedules } from '../appSchedules';
import type { CreatePlanEngineOptions } from './createPlanEngine';
import { formatModePreparationReadiness } from '../../lib/schedules/scheduleDisplay';

/** Which temperature hold, if any, keeps a device off its preparation target right now. */
export const bindAppPreparationTemperatureHold = (ctx: AppContext) => bindPreparationTemperatureHold({
  temporaryTemperatureC: bindTemporaryTemperatureRead(ctx),
  hasManualTemperatureHold: (deviceId) => ctx.observedTemperatureModeUpdates.hasManualTemperatureHold(deviceId),
});

export const createAppModePreparationSchedules = (
  ctx: SmartTaskAppContext,
  catalog: Parameters<typeof createAppSchedules>[1] & { getModeDeviceTargets: ModePreparationModeReads['modeTargets'] },
  readHold: PreparationGoalProducerDeps['readHold'],
  source: TaskEvaluationSource,
  userGoals: UserGoalAuthorityOwner | undefined,
): ScheduleService => {
  const preview = (occurrence: ModePreparationOccurrence): ModePreparationPlanDevice[] => {
    const goals = userGoals?.readPreparationGoals();
    if (!goals) return [];
    const nowMs = ctx.getNow().getTime();
    const smart = readSmartModePreparationPreview(
      goals.readPreviewParticipants(occurrence, nowMs), occurrence,
      requireDeferredObjectiveActivePlanRecorder(ctx).getPlanningSnapshot(),
      catalog.getModeDeviceTargets()[catalog.getOperatingMode()] ?? {}, nowMs,
    );
    return [...goals.readFixedStartPreview(occurrence, nowMs),
      ...applySmartPreparationTemperatureHolds(smart, readHold)];
  };
  const schedules = createAppSchedules(ctx, catalog, preview, (occurrence) => formatModePreparationReadiness(
    readModePreparationReadiness(
      userGoals?.readPreparationGoals()?.readReadinessTargets(occurrence) ?? [],
      bindPreparationTemperatureRead((id) => ctx.observer.getObservedTemperature(id)),
    ),
  ));
  // Built now when user goals are canonical, otherwise once their import completes.
  userGoals?.attachPreparation(() => bindAppPreparationGoalProducer(ctx, {
    currentMode: catalog.getOperatingMode, modeTargets: catalog.getModeDeviceTargets,
  }, schedules, source, readHold, createModePreparationLifecycleStore(ctx.getUserdataDatabase())));
  return schedules;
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

export const bindPreparedTemperatureAuthorization = (
  ctx: AppContext,
  readClaim: (deviceId: string, nowMs: number) => number | null,
  fixedStart: (deviceId: string) => number | null,
) => (deviceId: string): number | null => (
  readClaim(deviceId, ctx.getNow().getTime()) ?? fixedStart(deviceId)
);

export const bindCurrentPreparedModeTargets = (
  { ctx, handles }: Pick<AppServiceWiringDeps, 'ctx' | 'handles'>,
): CreatePlanEngineOptions['getPreparedModeTargets'] => (_devices, holds) => (
  handles.userGoals?.readPreparationGoals()?.readFixedStartTargets(ctx.getNow().getTime(), holds) ?? new Map()
);

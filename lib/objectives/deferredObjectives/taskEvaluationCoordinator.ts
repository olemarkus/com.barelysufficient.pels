import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { TaskAllocationRoster } from './taskAllocationRoster';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { MAX_MODE_PREPARATION_LEAD_MS } from '../../ports/modePreparation';
import { taskPermissionsForObjective } from './taskEvaluationProducer';
import { NO_TASK_PERMISSIONS } from './taskEvaluation';
import { preserveOtherTaskBookings, resolveTaskAllocationReport } from './energyIdlePlanning';
import type { PowerTrackerState } from '../../power/tracker';
import type { ObjectiveDeviceInput, TaskAddsModeDemand } from '../../objectives/types';
import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeferredObjectivePriorityReservation } from './types';
import {
  withTaskAllocationContexts, HigherRankedLoad, withReservationTopology,
  orderDeferredObjectives,
  type ContextualDeferredObjective, type CoordinatedDeferredObjective,
  type OrderedDeferredObjective,
} from './priorityAllocation';
import { DevicePowerReserves } from './devicePowerReserve';
import { resolveLowerRankedPower } from './lowerRankedPower';
import {
  buildObjectiveDeviceExclusionPredicate,
  OBJECTIVE_EXCLUSION_REASON_CODES,
  type ResolveObjectiveDeviceExclusion,
} from './deviceExclusion';
import type { DeferredObjectiveDiagnostic, TaskPriceBasis } from './diagnosticTypes';
import { buildDiagnosticBase, withUnavailableTrajectory } from './diagnosticFields';
import type { RecordedDevicePlans } from './deviceCommitment';
import { planDeviceGoals } from './deviceGoalPlanning';
import { resolveDeviceClaims } from './deviceClaims';
import { collectDeviceGoals } from './deviceGoals';
import type {
  TaskAllocationSnapshot, TaskEvaluationReaders, TaskEvaluationSnapshot,
} from './taskEvaluationInputs';
import { mapDeviceDiagnostic, type TaskEvaluationReport } from './taskEvaluationReport';
import { resolveContinuousHeating } from './continuousHeating';
import { CurrentPeriodNeedChecks } from './currentPeriodNeed';
import {
  isFreshTaskEvaluation, type TaskAllocationMode, type TaskPlanningTurns,
} from './taskPlanningTurns';
import { hasNewTaskPrices } from './taskPricePlanning';

export type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
/** The home owns these observations and cached period answers independently of its readers. */
export type TaskEvaluationState = Readonly<{
  allocationRoster: TaskAllocationRoster;
  currentPeriodNeedChecks: CurrentPeriodNeedChecks;
}>;

// Everything one home's task evaluations read, bound once by the wiring layer:
// the readers each evaluation consults, and the live household facts a cycle's
// snapshot captures. The decoration lane, the lifecycle clock and the
// create-task preview all evaluate through it, so they differ only in the
// per-cycle inputs they hand `captureTaskInputs`.
export type TaskEvaluationSource = TaskEvaluationReaders & {
  evSmartTaskSettings: (deviceId: string) => EvSmartTaskSettings | undefined;
  readPreparationGoals: (nowMs: number) => TaskEvaluationSnapshot['preparationGoals'];
  isCurrentPreparation: (
    origin: import('../../../packages/contracts/src/deferredObjectiveSettings').DeferredObjectivePreparationOrigin,
  ) => boolean;
  getNativeTaskPriceRevision: (basis?: TaskPriceBasis) => string;
  getOperatingMode: () => import('../../../packages/contracts/src/homeOperatingMode').HomeOperatingModeState | null;
  /** The phase owner's future permission, independent of its currently observed physical ladder. */
  getChargingPhaseEnvelopes: (nowMs: number) => ReadonlyMap<string,
    readonly import('../../../packages/planner-types/src/chargingPhases').ChargingPhaseEnvelope[]>;
  getChargingPhaseControl: (deviceId: string) => NonNullable<ObjectiveDeviceInput['chargingPhaseControl']>;
  readonly state: TaskEvaluationState;
  getTimeZone: () => string;
  getThermalDirection: (deviceId: string) => ThermalDirection;
  taskAddsModeDemand: TaskAddsModeDemand;
  getPowerTracker: () => PowerTrackerState;
  getPriceOptimizationEnabled: () => boolean;
  getDeferredObjectiveActivePlans: () => RecordedDevicePlans;
  // The power owner's configured limits and any active month-end override.
  getCapacitySettings: (nowMs: number) => ScheduledPowerLimits;
  getGrossBackgroundKwh: (hourOfDay: number) => number | undefined;
  // Whether the home has solar production (a role-detected PV device): export can
  // lift live grid headroom past the grid import target, so the plan is not cut
  // at that target in a PV home.
  hasSolarProduction: () => boolean;
};

// A preview walks through its candidate in priority order.
type LiveLane = { kind: 'serving' } | { kind: 'scheduled'; turns: TaskPlanningTurns };
type PreviewLane = { kind: 'preview'; candidateDeviceId: string };
export type TaskEvaluationLane = LiveLane | PreviewLane;
export type TaskEvaluationTurn = (LiveLane & { needChecks: CurrentPeriodNeedChecks }) | PreviewLane;

const resolvePriorityReservationEnd = (ordered: readonly OrderedDeferredObjective[], nowMs: number): number => {
  let endMs = nowMs + MAX_MODE_PREPARATION_LEAD_MS;
  for (const { objective } of ordered) endMs = Math.max(endMs, objective.deadlineAtMs);
  return endMs;
};

export const orderTasksForEvaluation = (
  snapshot: TaskAllocationSnapshot,
  readers: Pick<TaskEvaluationReaders, 'getPrioritiesForDevices' | 'resolveDeviceExclusion'>,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): ContextualDeferredObjective[] => {
  const isDeviceExcluded = buildObjectiveDeviceExclusionPredicate(readers.resolveDeviceExclusion);
  const ordered = orderDeferredObjectives(
    collectDeviceGoals(snapshot, deviceById),
    deviceById,
    isDeviceExcluded,
    snapshot.allocationRoster,
    snapshot.activePlans,
    readers.getPrioritiesForDevices,
  );
  return withTaskAllocationContexts(
    ordered, snapshot.activePlans, snapshot.operatingGeneration, snapshot.nativePriceRevision, snapshot.powerLimits,
  );
};

/** Reporting consumes task results; operational decisions were already established. */
export const buildDeferredObjectiveDiagnostics = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  lane: TaskEvaluationTurn,
): DeferredObjectiveDiagnostic[] => buildDeferredObjectiveTaskResults(snapshot, readers, lane)
  .map((result) => result.diagnostic);

export function buildDeferredObjectiveTaskResults(
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  lane: TaskEvaluationTurn,
): TaskEvaluationReport[] {
  const bounded = lane.kind === 'scheduled' || lane.kind === 'serving';
  const needChecks = bounded ? lane.needChecks : new CurrentPeriodNeedChecks();
  const { nowMs, activePlans } = snapshot;
  const deviceById = new Map(snapshot.devices.map((device) => [device.id, device]));
  const ordered = orderTasksForEvaluation(snapshot, readers, deviceById);
  // Only scheduled turns can issue a new persistent allocation.
  const selected = lane.kind === 'scheduled'
    ? lane.turns.begin(ordered, snapshot, (task) => hasNewTaskPrices(task, snapshot, readers.buildPriceHorizon))
    : new Set<string>();
  const reservations: DeferredObjectivePriorityReservation[] = [];
  const reservationEndMs = resolvePriorityReservationEnd(ordered, nowMs);
  const serveLiveRelease = lane.kind === 'serving';
  let higherTaskBootstrapped = false;
  const knownLoadHigherDeviceIds = new Set<string>();
  const reserves = new DevicePowerReserves(deviceById, readers.deviceHourlyEnergy, nowMs);
  const higherLoad = new HigherRankedLoad(reserves);
  // Every device goes through this one evaluation; only `planDeviceGoals` tells one goal from several.
  const evaluate = (
    task: CoordinatedDeferredObjective, taskIndex: number, isCandidate: boolean,
  ): TaskEvaluationReport => {
    const { deviceId } = task;
    const hasTurn = selected.has(deviceId);
    // Lower-priority edits cannot churn an already-committed higher task.
    const allocationContext = bounded
      ? task.allocationContext : withReservationTopology(task.allocationContext, reservations);
    const latestContext = activePlans.plansByDeviceId[deviceId]?.latest?.allocationContext;
    const allocation = bounded
      ? liveAllocationMode(hasTurn)
      : previewAllocationMode(isCandidate, higherTaskBootstrapped, latestContext === undefined, reservations);
    const planner = planDeviceGoals(task, snapshot, readers, bounded);
    const planned = resolveTaskAllocationReport(
      task, planner, allocation, planner.energyIdle(hasTurn), hasTurn, reservations,
      () => preserveOtherTaskBookings(
        snapshot, ordered.slice(taskIndex + 1), readers.isReservationSuppressed, readers.getEnergyIdleState,
      ),
    );
    const recovered = planner.adjustCurrentPeriod(planned, needChecks, reservations);
    const fresh = isFreshTaskEvaluation(recovered.diagnostic.evaluation);
    const { recording, bookings } = planner.settle(recovered, reservations, hasTurn);
    const report = mapDeviceDiagnostic(recovered, (diagnostic) => ({
      ...diagnostic, allocationContext: bounded && !fresh ? latestContext : allocationContext, ...recording,
    }));
    return bookings ? { ...report, bookings } : report;
  };

  const coordinate = (orderedTask: ContextualDeferredObjective) => ({
    ...orderedTask,
    ...higherLoad.advance(orderedTask, knownLoadHigherDeviceIds),
    lowerRankedPower: resolveLowerRankedPower(orderedTask, reserves),
    rescuePermissions: taskPermissionsForObjective(orderedTask.objective),
    continuousHeating: resolveContinuousHeating(orderedTask, orderedTask.objective, readers),
  });
  const reserveForLowerTasks = (task: CoordinatedDeferredObjective, report: TaskEvaluationReport) => {
    const claims = resolveDeviceClaims(report, task, readers, snapshot, reservationEndMs, serveLiveRelease);
    reservations.push(...claims.reservations);
    if (claims.unbookedLoad === 'none') knownLoadHigherDeviceIds.add(task.deviceId);
    if (claims.unbookedLoad === 'maximum') reserves.holdMaximum(task.deviceId);
    if (claims.reservations.length > 0 && isFreshTaskEvaluation(report.diagnostic.evaluation)) {
      higherTaskBootstrapped = true;
    }
  };
  // The evaluator keeps the full ordered tail to protect lower commitments on idle recovery.
  const reports: TaskEvaluationReport[] = [];
  for (const [taskIndex, orderedTask] of ordered.entries()) {
    const task = coordinate(orderedTask);
    const isCandidate = !bounded && lane.candidateDeviceId === task.deviceId;
    const report = evaluate(task, taskIndex, isCandidate);
    reports.push(report);
    if (isCandidate) return reports;
    if (taskIndex === ordered.length - 1) break;
    // Only the tasks still to come consume this device's load and bookings.
    reserveForLowerTasks(task, report);
  }
  reports.push(...buildExcludedObjectiveDiagnostics(snapshot, readers.resolveDeviceExclusion, deviceById));
  if (lane.kind === 'scheduled') lane.turns.complete(selected, reports);
  return reports;
}

// Excluded objectives (sub-home device, or a device the owner no longer
// manages) remain visible as explicit unknown diagnostics but do not
// participate in the main home's allocation context or reservation ledger.
const buildExcludedObjectiveDiagnostics = (
  snapshot: TaskEvaluationSnapshot,
  resolveDeviceExclusion: ResolveObjectiveDeviceExclusion,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): TaskEvaluationReport[] => (
  Object.entries(snapshot.settings.objectivesByDeviceId).flatMap(([deviceId, objective]) => {
    const exclusion = objective.enabled ? resolveDeviceExclusion(deviceId) : null;
    const device = deviceById.get(deviceId);
    // The device may well be present (or planner scoping may have dropped it)
    // — either way the honest story is the exclusion itself ("out of the main
    // home's meter scope", "not managed"), never "missing device".
    if (exclusion === null) return [];
    const diagnostic = buildDiagnosticBase(deviceId, device, objective, snapshot);
    const excluded = withUnavailableTrajectory({
      ...diagnostic, evaluation: { ...diagnostic.evaluation, permissions: NO_TASK_PERMISSIONS },
    }, OBJECTIVE_EXCLUSION_REASON_CODES[exclusion]);
    return [{ diagnostic: excluded, goals: [{ objective, diagnostic: excluded }] }];
  })
);
/* eslint-enable functional/immutable-data */

const liveAllocationMode = (selected: boolean) => selected ? 'fresh' : 'serve';

const previewAllocationMode = (
  candidate: boolean, higherTaskBootstrapped: boolean, lacksContext: boolean,
  reservations: readonly DeferredObjectivePriorityReservation[],
): TaskAllocationMode => (
  candidate || higherTaskBootstrapped || (lacksContext && reservations.length > 0)
) ? 'fresh' : 'ordinary';

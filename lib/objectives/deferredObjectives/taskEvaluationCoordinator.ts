import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { TaskAllocationRoster, TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { MAX_MODE_PREPARATION_LEAD_MS } from '../../ports/modePreparation';
import {
  captureTaskProgress, taskPermissionsForObjective, withDeadlineRecovery,
} from './taskEvaluationProducer';
import { allocatedTaskPlan, NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { isTaskSatisfied, type AssessedTaskProgress } from './taskCompletion';
import type { TaskReservationReader } from './taskDeliveryState';
import {
  preserveOtherTaskBookings, resolveEnergyIdlePlanning, resolveTaskAllocationDiagnostic, type EnergyTaskIdleReader,
} from './energyIdlePlanning';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type { PowerTrackerState } from '../../power/tracker';
import type { ObjectiveProfiles } from '../profileLadder';
import type { BudgetOverlay } from './taskBudgetOverlay';
import type { ObjectiveDeviceInput } from '../../objectives/types';
import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeliveredEnergyReader } from './energyDelivery';
import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';
import type {
  DeferredObjectivePriorityReservation, PriceHorizonEntry, TariffBackgroundForecast,
} from './policyHorizon';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  withTaskAllocationContexts, HigherRankedLoad, resolveLowerRankedPowerKw,
  buildPreparationOrdinaryLoad, buildPriorityReservations, resolvePreparationOrdinaryPower,
  withReservationTopology,
  orderDeferredObjectives, withChargingContinuity,
  type ContextualDeferredObjective, type CoordinatedDeferredObjective,
  type OrderedDeferredObjective, type ChargingContinuityPreference, type ChargingContinuityAllowance,
} from './priorityAllocation';
import {
  buildObjectiveDeviceExclusionPredicate,
  OBJECTIVE_EXCLUSION_REASON_CODES,
  type ResolveObjectiveDeviceExclusion,
} from './deviceExclusion';
import {
  type BuildPriceHorizon, type TaskPriceBasis,
  type DeferredObjectiveStallClassificationReader,
  type DeferredObjectiveDiagnostic,
} from './diagnosticTypes';
import {
  applySatisfiedTaskControl, buildBatteryLevelWaitDiagnostic, resolveBatteryLevelWaitReason,
  buildDiagnosticBase, buildWaitingForPlanDiagnostic,
  withUnavailableTrajectory,
} from './diagnosticFields';
import {
  buildDiagnosticWithPolicyHorizon, buildSatisfiedDiagnostic, buildSavedSatisfiedDiagnostic,
} from './allocationDiagnostic';
import { singletonAllocation, type RecordedDevicePlans } from './deviceCommitment';
import {
  collectDeviceGoals, evaluateGroupedTask, groupedDeviceClaims, type GroupedDeviceReport, type StampedPreparationGoal,
} from './groupedTaskEvaluation';

export type {
  CurrentDeviceAction, GroupedDeviceReport, GroupedGoalReport, StampedPreparationGoal,
} from './groupedTaskEvaluation';
import { resolveContinuousHeating } from './continuousHeating';
import { CurrentPeriodNeedChecks } from './currentPeriodNeed';
import {
  buildHorizonUnavailableDiagnostic, withAwaitingPricesPlanning,
} from './freshDiagnostic';
import {
  isFreshTaskEvaluation, taskReplanRequested,
  resolveTaskPlanningFallback,
  type TaskAllocationMode, type TaskPlanningTurns,
} from './taskPlanningTurns';
import { buildTaskPolicyHorizonInputs, hasNewTaskPrices, resolveTaskPricePlanning } from './taskPricePlanning';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';

export type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export type TaskEvaluationReport = {
  diagnostic: DeferredObjectiveDiagnostic;
  grouped?: GroupedDeviceReport;
};

const shouldReplaceCommitment = (
  diagnostic: DeferredObjectiveDiagnostic, fresh: boolean, contextChanged: boolean, higherPriorityLoad: boolean,
): boolean => (
  fresh && (contextChanged || higherPriorityLoad
    || diagnostic.restoresIdleBookings === true || diagnostic.releasesIdleBookings === true)
);

// Any higher-priority load, booked or held at a device's maximum step, can move
// under a frozen commitment, so a fresh allocation then replaces it.
const holdsHigherPriorityLoad = (
  task: CoordinatedDeferredObjective,
  reservations: readonly DeferredObjectivePriorityReservation[],
): boolean => reservations.length > 0 || task.higherPriorityUnbookedPowerKw > 0;

/** The shared facts used to order goals and validate their committed actions. */
export type TaskAllocationSnapshot = {
  operatingGeneration?: number;
  nativePriceRevision?: string;
  allocationRoster: TaskAllocationRosterSnapshot;
  nowMs: number;
  devices: ObjectiveDeviceInput[];
  settings: DeferredObjectiveRoster;
  preparationGoals?: ReadonlyMap<string, readonly StampedPreparationGoal[]>;
  profiles: ObjectiveProfiles;
  activePlans: RecordedDevicePlans;
  // Configured limits and the active month-end override used by the policy
  // horizon and reservation ledger.
  powerLimits: ScheduledPowerLimits;
};

// What one evaluation cycle observed, shared by every task evaluated in it.
export type TaskEvaluationSnapshot = TaskAllocationSnapshot & {
  priceBasis: TaskPriceBasis;
  timeZone: string;
  budgetOverlays: readonly BudgetOverlay[];
  tariffBackground?: TariffBackgroundForecast;
  priceOptimizationEnabled: boolean;
  // Whether the home has solar production; see `DeferredObjectivePolicyHorizonInputs`.
  hasSolarProduction: boolean;
};

// The readers an evaluation consults, supplied once by the lane that owns them.
export type TaskEvaluationReaders = {
  prefersContinuousCharging: (deviceId: string) => ChargingContinuityPreference;
  getPlanPriceCostDisplay: () => ChargingContinuityAllowance['costDisplay'];
  // Price-layer source for the allocation horizon (price + grid). The snapshot's
  // daily budget is only the optional budget overlay.
  buildPriceHorizon: BuildPriceHorizon;
  // Current mode-catalog priority producer. The batch allocator projects its
  // complete visible-plus-grace roster to unique relative ranks on every read.
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder;
  // Idle-classifier reader. A task whose device is parked at its target holds
  // no timed task booking; the device returns to ordinary control, where its
  // maximum known step is reserved for lower-priority tasks. Every allocation
  // path passes the reader so lifecycle, decoration and preview agree on that
  // transition. Reporting projects the resolved completion separately.
  getStallClassification: DeferredObjectiveStallClassificationReader;
  // History has observed this exact obligation, whether or not prices permitted allocation.
  hasObservedTask: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
  // The goal has claimed a period, so its heating has started (`continuousHeating.ts`).
  hasClaimedPeriod: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
  // Durable device-exclusion resolver (this leafward subsystem reads neither
  // home membership nor the managed-device map itself). A non-null answer
  // short-circuits the diagnostic to `unknown` with that exclusion's dedicated
  // code (see `deviceExclusion.ts`); answering `null` everywhere changes nothing.
  resolveDeviceExclusion: ResolveObjectiveDeviceExclusion;
  getDeliveredEnergyKWh: DeliveredEnergyReader;
  isReservationSuppressed: TaskReservationReader;
  getEnergyIdleState: EnergyTaskIdleReader;
};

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

// A task holds its bookings against the tasks below while it may reserve, has not
// been accepted as finished at its target, and its reservations are not
// suppressed.
const holdsItsBookings = (
  task: OrderedDeferredObjective,
  completion: TaskEvaluation['completion'],
  reservationSuppressed: boolean,
): boolean => task.reservationEligible && completion.kind !== 'accepted_near_target'
  && !reservationSuppressed;

const suppressesReservations = (
  evaluation: TaskEvaluation,
  task: OrderedDeferredObjective,
  readers: TaskEvaluationReaders,
): boolean => evaluation.usesAvailablePower === true
  || readers.isReservationSuppressed(
    task.deviceId, task.objective.deadlineAtMs, task.objective.preparation, task.objective.goalIdentity,
  );

// A task that no longer governs its device reaches the tasks below as the
// device's maximum step, not also as the bookings it settled. Only a device with
// no known maximum (one missing through grace) keeps its settled bookings.
const reservesItsBookings = (
  holdsBookings: boolean,
  governs: boolean,
  device: ObjectiveDeviceInput | undefined,
): boolean => governs || (holdsBookings && (device === undefined
  || resolveHighestObjectiveAdmissionPowerKw(device) === null));

// A task governs its bookings while allocated and before its deadline. Only
// ordinary Smart tasks hold the device off in hours they release.
const governsItsDevice = (
  task: OrderedDeferredObjective,
  evaluation: TaskEvaluation,
  nowMs: number,
): boolean => task.objective.deadlineAtMs > nowMs
  && evaluation.planning.kind === 'allocated';

const resolvePriorityReservationEnd = (ordered: readonly OrderedDeferredObjective[], nowMs: number): number => {
  let endMs = nowMs + MAX_MODE_PREPARATION_LEAD_MS;
  for (const { objective } of ordered) endMs = Math.max(endMs, objective.deadlineAtMs);
  return endMs;
};

const accountHigherPriorityTask = (
  task: CoordinatedDeferredObjective,
  report: TaskEvaluationReport,
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  reservationEndMs: number,
  serveLiveRelease: boolean,
): { reservations: DeferredObjectivePriorityReservation[]; loadAccountedFor: boolean } => {
  const { objective, device } = task;
  const { nowMs, powerLimits } = snapshot;
  if (task.groupedGoals) return groupedDeviceClaims(report, task, readers, nowMs, reservationEndMs);
  const { evaluation, learnedHeatingDeliveryKw } = report.diagnostic;
  const suppressed = suppressesReservations(evaluation, task, readers);
  const holdsBookings = holdsItsBookings(task, evaluation.completion, suppressed);
  const governs = holdsBookings && governsItsDevice(task, evaluation, nowMs);
  const keepBookings = (isFreshTaskEvaluation(evaluation) || task.commitment.kind === 'accepted')
    && evaluation.planning.kind !== 'awaiting_plan' && reservesItsBookings(holdsBookings, governs, device);
  const bookings = keepBookings
    ? buildPriorityReservations(evaluation, task, powerLimits, nowMs, learnedHeatingDeliveryKw) : [];
  const ordinaryPreparationKw = resolvePreparationOrdinaryPower(task, governs, bookings);
  const ordinary = ordinaryPreparationKw === null ? [] : buildPreparationOrdinaryLoad(
    evaluation, bookings, ordinaryPreparationKw, nowMs, reservationEndMs, serveLiveRelease,
  );
  return {
    reservations: [...bookings, ...ordinary],
    loadAccountedFor: ordinaryPreparationKw !== null || (!objective.preparation && (suppressed || governs)),
  };
};

export const orderTasksForEvaluation = (
  snapshot: TaskAllocationSnapshot,
  readers: Pick<TaskEvaluationReaders, 'getPrioritiesForDevices' | 'resolveDeviceExclusion'>,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): ContextualDeferredObjective[] => {
  const isDeviceExcluded = buildObjectiveDeviceExclusionPredicate(readers.resolveDeviceExclusion);
  const { roster, groups } = collectDeviceGoals(snapshot, deviceById);
  const ordered = orderDeferredObjectives(
    roster,
    deviceById,
    isDeviceExcluded,
    snapshot.allocationRoster,
    snapshot.activePlans,
    readers.getPrioritiesForDevices,
  );
  return withTaskAllocationContexts(
    ordered.map((entry) => groups.has(entry.deviceId) ? { ...entry, groupedGoals: groups.get(entry.deviceId) } : entry),
    snapshot.activePlans, snapshot.operatingGeneration, snapshot.nativePriceRevision, snapshot.powerLimits,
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
  const higherLoad = new HigherRankedLoad(deviceById);
  const evaluateGroup = (task: CoordinatedDeferredObjective, isCandidate: boolean): TaskEvaluationReport => {
    const turn = liveAllocationMode(selected.has(task.deviceId));
    const preview = isCandidate || higherTaskBootstrapped
      || taskReplanRequested('ordinary', task.commitment.kind === 'accepted', nowMs);
    const quote = preview ? 'preview' : 'preview_frozen';
    return evaluateGroupedTask(task, snapshot, readers, reservations, bounded ? turn : quote);
  };
  const evaluate = (
    task: CoordinatedDeferredObjective, taskIndex: number, isCandidate: boolean,
  ): TaskEvaluationReport => {
    const { deviceId } = task;
    const hasTurn = selected.has(deviceId);
    if (task.groupedGoals) return evaluateGroup(task, isCandidate);
    const energyIdle = resolveEnergyIdlePlanning(task, snapshot, readers.getEnergyIdleState, hasTurn);
    // Lower-priority edits cannot churn an already-committed higher task.
    const allocationContext = bounded
      ? task.allocationContext : withReservationTopology(task.allocationContext, reservations);
    const latestContext = activePlans.plansByDeviceId[deviceId]?.latest?.allocationContext;
    const allocationContextChanged = task.commitment.kind === 'waiting';
    const allocation = bounded
      ? liveAllocationMode(hasTurn)
      : previewAllocationMode(isCandidate, higherTaskBootstrapped, latestContext === undefined, reservations);
    const progress = captureTaskProgress(task, readers);
    const planned = resolveTaskAllocationDiagnostic(
      task,
      (allocationTask, claims, mode) => (
        buildDeferredObjectiveDiagnostic(snapshot, readers, allocationTask, claims, mode, progress)
      ),
      allocation, energyIdle, hasTurn, reservations,
      () => preserveOtherTaskBookings(
        snapshot, ordered.slice(taskIndex + 1), readers.isReservationSuppressed, readers.getEnergyIdleState,
      ),
    );
    const diagnostic = needChecks.apply(planned, task, snapshot, readers, reservations);
    const { evaluation } = diagnostic;
    const freshAllocation = isFreshTaskEvaluation(evaluation);
    const coordinated: DeferredObjectiveDiagnostic = {
      ...diagnostic,
      allocationContext: bounded && !freshAllocation ? latestContext : allocationContext,
      ...(hasTurn && freshAllocation
        ? { scheduledReplan: true as const, allocation: singletonAllocation(
          task.objective, task.allocationContext, allocatedTaskPlan(evaluation).plannedBuckets,
        ) } : {}),
      ...(shouldReplaceCommitment(
        diagnostic, freshAllocation, allocationContextChanged, holdsHigherPriorityLoad(task, reservations),
      )
        ? { replaceCommitment: true as const }
        : {}),
    };
    return { diagnostic: withDeadlineRecovery(coordinated, nowMs) };
  };

  const coordinate = (orderedTask: ContextualDeferredObjective) => ({
    ...orderedTask,
    ...higherLoad.advance(orderedTask, knownLoadHigherDeviceIds),
    lowerRankedPowerKw: resolveLowerRankedPowerKw(orderedTask, deviceById),
    rescuePermissions: taskPermissionsForObjective(orderedTask.objective),
    continuousHeating: resolveContinuousHeating(orderedTask, orderedTask.objective, readers),
  });
  const reserveForLowerTasks = (task: CoordinatedDeferredObjective, report: TaskEvaluationReport) => {
    const claims = accountHigherPriorityTask(task, report, snapshot, readers, reservationEndMs, serveLiveRelease);
    reservations.push(...claims.reservations);
    if (claims.loadAccountedFor) knownLoadHigherDeviceIds.add(task.deviceId);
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
  reports.push(...buildExcludedObjectiveDiagnostics(
    snapshot, readers.resolveDeviceExclusion, deviceById,
  ).map((diagnostic) => ({ diagnostic })));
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
): DeferredObjectiveDiagnostic[] => (
  Object.entries(snapshot.settings.objectivesByDeviceId).flatMap(([deviceId, objective]) => {
    const exclusion = objective.enabled ? resolveDeviceExclusion(deviceId) : null;
    const device = deviceById.get(deviceId);
    // The device may well be present (or planner scoping may have dropped it)
    // — either way the honest story is the exclusion itself ("out of the main
    // home's meter scope", "not managed"), never "missing device".
    if (exclusion === null) return [];
    const diagnostic = buildDiagnosticBase(deviceId, device, objective, snapshot);
    return [withUnavailableTrajectory({
      ...diagnostic, evaluation: { ...diagnostic.evaluation, permissions: NO_TASK_PERMISSIONS },
    }, OBJECTIVE_EXCLUSION_REASON_CODES[exclusion])];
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

// A task whose device is in this cycle's roster.
type PresentDeferredObjective = CoordinatedDeferredObjective & { device: ObjectiveDeviceInput };

const hasDevice = (task: CoordinatedDeferredObjective): task is PresentDeferredObjective => task.device !== undefined;

const buildTaskDiagnosticBase = (
  snapshot: TaskEvaluationSnapshot,
  task: CoordinatedDeferredObjective,
): DeferredObjectiveDiagnostic => buildDiagnosticBase(
  task.deviceId, task.device, task.objective, snapshot,
);

function resolveSatisfiedDiagnostic(
  snapshot: TaskEvaluationSnapshot, task: CoordinatedDeferredObjective,
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>,
  prices: PriceHorizonEntry[], allocation: TaskAllocationMode, saved: FrozenReadInputs | null,
): DeferredObjectiveDiagnostic {
  const { priceOptimizationEnabled, nowMs } = snapshot;
  if (saved && task.continuousHeating === 'started' && priceOptimizationEnabled
    && !taskReplanRequested(allocation, true, nowMs)) {
    return buildSavedSatisfiedDiagnostic(snapshot, task, progress, saved);
  }
  const satisfied = buildSatisfiedDiagnostic(snapshot, task, progress, prices);
  return applySatisfiedTaskControl(satisfied, task.objective, priceOptimizationEnabled, nowMs);
}

// One objective, given the reservations of the tasks ahead of it. Every caller
// goes through `buildDeferredObjectiveTaskResults`, which supplies that ledger.
const buildDeferredObjectiveDiagnostic = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  task: CoordinatedDeferredObjective,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  allocation: TaskAllocationMode,
  progress: AssessedTaskProgress | undefined,
): DeferredObjectiveDiagnostic => {
  const { nowMs, profiles, activePlans } = snapshot;
  const { deviceId, objective } = task;
  // Built on the path that returns it; the policy-horizon path builds its own.
  if (!hasDevice(task)) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_missing_device');
  }

  if (progress === undefined) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_invalid_deadline');
  }
  const batteryLevelWait = resolveBatteryLevelWaitReason(objective, progress, snapshot.priceOptimizationEnabled, nowMs);
  if (batteryLevelWait) {
    return buildBatteryLevelWaitDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), objective, progress, batteryLevelWait,
    );
  }
  const frozenFallback = resolveTaskPlanningFallback(task, snapshot, progress, allocation);
  if (frozenFallback === 'waiting_for_plan') {
    return buildWaitingForPlanDiagnostic(buildTaskDiagnosticBase(snapshot, task), objective, progress, 'replanning');
  }
  const horizonInputs = buildTaskPolicyHorizonInputs(
    snapshot, readers, task, higherPriorityReservations, allocation, frozenFallback,
  );
  if (progress.reasonCode === null && progress.remainingUnits <= 0) {
    return resolveSatisfiedDiagnostic(
      snapshot, task, progress, horizonInputs.priceHorizon, allocation, frozenFallback,
    );
  }

  const { horizonReason, replan } = resolveTaskPricePlanning(
    horizonInputs, allocation, frozenFallback, activePlans.plansByDeviceId[deviceId]?.latest,
  );
  // Price optimization turned OFF is a deliberate config state, not a transient data
  // gap: the deferred objective is price-dependent, so it goes inactive (the device
  // returns to normal control) — exactly as before C. We must NOT keep serving the
  // stale price-optimized commitment frozen here. Only a transient
  // `objective_missing_price_horizon` (SDK read gap) is served frozen below.
  if (horizonReason === 'objective_price_feature_disabled') {
    return buildHorizonUnavailableDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), progress,
      { buckets: [], horizonBucketCount: 0, reasonCode: horizonReason }, task, profiles,
    );
  }
  if (task.commitment.kind === 'waiting' && horizonReason !== null) {
    return buildWaitingForPlanDiagnostic(buildTaskDiagnosticBase(snapshot, task), objective, progress, 'replanning');
  }
  if (!frozenFallback && horizonReason !== null) {
    // Bootstrap (or empty/all-elapsed commitment) with no usable horizon
    // (`objective_missing_price_horizon`): nothing to serve frozen, can't allocate → unknown.
    // Before the next day's prices are published this is the normal state of a task
    // due the next day, so the task still governs its device (`withAwaitingPricesPlanning`).
    return withAwaitingPricesPlanning(buildHorizonUnavailableDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), progress,
      { buckets: [], horizonBucketCount: 0, reasonCode: horizonReason }, task, profiles,
    ), horizonInputs.priceHorizon, nowMs);
  }

  const continuity = isEvDevice(task.device) && readers.prefersContinuousCharging(deviceId);
  const scheduledTask = withChargingContinuity(task, continuity, readers.getPlanPriceCostDisplay);
  const planningTask = isTaskSatisfied(progress.completion)
    ? { ...scheduledTask, rescuePermissions: NO_TASK_PERMISSIONS } : scheduledTask;
  // Serve frozen unless we are re-planning; `replan` already required the horizon
  // to be available, so the fresh path can build a usable policy horizon.
  // `frozenFallback` also covers a live step-ladder gap: when the fresh path cannot
  // allocate (no executable steps), a committed task is served frozen even on a
  // replan-due cycle — the replan is deferred, not the commitment dropped. Null
  // exactly when there is no commitment to serve.
  return buildDiagnosticWithPolicyHorizon(
    snapshot, planningTask, progress, horizonInputs, frozenFallback, replan,
  );
};

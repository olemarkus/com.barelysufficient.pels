import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { TaskAllocationRoster, TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { MAX_MODE_PREPARATION_LEAD_MS } from '../../ports/modePreparation';
import {
  taskPermissionsForObjective, withDeadlineRecovery,
} from './taskEvaluationProducer';
import { reportAppliedPermissions } from './completionDiagnostic';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { assessTaskProgress, isTaskSatisfied, type AssessedTaskProgress } from './taskCompletion';
import type { TaskReservationReader } from './taskDeliveryState';
import {
  preserveOtherTaskBookings, resolveEnergyIdlePlanning, resolveTaskAllocationDiagnostic, type EnergyTaskIdleReader,
} from './energyIdlePlanning';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type { PowerTrackerState } from '../../power/tracker';
import type { ObjectiveProfiles } from '../profileLadder';
import type { BudgetOverlay } from './taskBudgetOverlay';
import type {
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ObjectiveDeviceInput } from '../../objectives/types';
import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeliveredEnergyReader } from './energyDelivery';
import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';
import {
  resolveObjectiveProgress,
  isObjectiveProgressSatisfied,
} from './diagnosticProgress';
import type { DeferredObjectivePriorityReservation, TariffBackgroundForecast } from './policyHorizon';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  withTaskAllocationContexts, HigherRankedLoad, resolveLowerRankedPowerKw,
  buildPreparationOrdinaryLoad, buildPriorityReservations, resolvePreparationOrdinaryPower,
  buildTaskAllocationContextSignature,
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
import { buildDiagnosticWithPolicyHorizon } from './allocationDiagnostic';
import { CurrentPeriodNeedChecks, withCurrentPeriodNeed } from './currentPeriodNeed';
import {
  buildHorizonUnavailableDiagnostic, withAwaitingPricesPlanning,
} from './freshDiagnostic';
import {
  hasPlanningCommitment, isFreshTaskEvaluation, isReviewedTurn, readAllocationContext,
  resolveReportedContext,
  resolveTaskAllocationMode, resolveTaskPlanningFallback,
  type TaskAllocationMode, type TaskPlanningTurns,
} from './taskPlanningTurns';
import { buildTaskPolicyHorizonInputs, hasNewTaskPrices, resolveTaskPricePlanning } from './taskPricePlanning';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';

export type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export type TaskEvaluationReport = { evaluation: TaskEvaluation; diagnostic: DeferredObjectiveDiagnostic };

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

// What one evaluation cycle observed, shared by every task evaluated in it.
export type TaskEvaluationSnapshot = {
  priceBasis: TaskPriceBasis;
  operatingGeneration?: number;
  nativePriceRevision?: string;
  allocationRoster: TaskAllocationRosterSnapshot;
  nowMs: number;
  timeZone: string;
  devices: ObjectiveDeviceInput[];
  settings: DeferredObjectiveRoster;
  profiles: ObjectiveProfiles;
  budgetOverlays: readonly BudgetOverlay[];
  tariffBackground?: TariffBackgroundForecast;
  priceOptimizationEnabled: boolean;
  activePlans: DeferredObjectiveActivePlansV2;
  // Configured limits and the active month-end override used by the policy
  // horizon and reservation ledger.
  powerLimits: ScheduledPowerLimits;
  // Whether the home has solar production; see `DeferredObjectivePolicyHorizonInputs`.
  hasSolarProduction: boolean;
};

// The readers an evaluation consults, supplied once by the lane that owns them.
export type TaskEvaluationReaders = {
  currentPeriodNeedChecks: CurrentPeriodNeedChecks;
  evSmartTaskSettings: (deviceId: string) => EvSmartTaskSettings | undefined;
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
  // Durable device-exclusion resolver (this leafward subsystem reads neither
  // home membership nor the managed-device map itself). A non-null answer
  // short-circuits the diagnostic to `unknown` with that exclusion's dedicated
  // code (see `deviceExclusion.ts`); answering `null` everywhere changes nothing.
  resolveDeviceExclusion: ResolveObjectiveDeviceExclusion;
  getDeliveredEnergyKWh: DeliveredEnergyReader;
  isReservationSuppressed: TaskReservationReader;
  getEnergyIdleState: EnergyTaskIdleReader;
};

// Everything one home's task evaluations read, bound once by the wiring layer:
// the readers each evaluation consults, and the live household facts a cycle's
// snapshot captures. The decoration lane, the lifecycle clock and the
// create-task preview all evaluate through it, so they differ only in the
// per-cycle inputs they hand `captureTaskInputs`.
export type TaskEvaluationSource = TaskEvaluationReaders & {
  isCurrentPreparation: (
    origin: import('../../../packages/contracts/src/deferredObjectiveSettings').DeferredObjectivePreparationOrigin,
  ) => boolean;
  getNativeTaskPriceRevision: (basis?: TaskPriceBasis) => string;
  getOperatingMode: () => import('../../../packages/contracts/src/homeOperatingMode').HomeOperatingModeState | null;
  /** The phase owner's future permission, independent of its currently observed physical ladder. */
  getChargingPhaseEnvelopes: (nowMs: number) => ReadonlyMap<string,
    readonly import('../../../packages/planner-types/src/chargingPhases').ChargingPhaseEnvelope[]>;
  getChargingPhaseControl: (deviceId: string) => NonNullable<ObjectiveDeviceInput['chargingPhaseControl']>;
  allocationRoster: TaskAllocationRoster;
  getTimeZone: () => string;
  getThermalDirection: (deviceId: string) => ThermalDirection;
  getPowerTracker: () => PowerTrackerState;
  getPriceOptimizationEnabled: () => boolean;
  getDeferredObjectiveActivePlans: () => DeferredObjectiveActivePlansV2;
  // The power owner's configured limits and any active month-end override.
  getCapacitySettings: (nowMs: number) => ScheduledPowerLimits;
  getGrossBackgroundKwh: (hourOfDay: number) => number | undefined;
  // Whether the home has solar production (a role-detected PV device): export can
  // lift live grid headroom past the grid import target, so the plan is not cut
  // at that target in a PV home.
  hasSolarProduction: () => boolean;
};

// A preview walks through its candidate in priority order. A mode preparation
// quote only needs the reservations in front of the candidate.
export type TaskEvaluationLane =
  | { kind: 'serving' }
  | { kind: 'scheduled'; turns: TaskPlanningTurns }
  | { kind: 'preview'; candidateDeviceId: string };

type CandidatePrefix = {
  task: CoordinatedDeferredObjective;
  reservations: readonly DeferredObjectivePriorityReservation[];
};

export const SERVING_LANE: TaskEvaluationLane = { kind: 'serving' };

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
  evaluation: TaskEvaluation,
  evaluatedBeforeCompletion: DeferredObjectiveDiagnostic,
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  reservationEndMs: number,
  serveLiveRelease: boolean,
): { reservations: DeferredObjectivePriorityReservation[]; hasTimedBookings: boolean; loadAccountedFor: boolean } => {
  const { objective, device } = task;
  const { nowMs, activePlans, powerLimits } = snapshot;
  const suppressed = suppressesReservations(evaluation, task, readers);
  const holdsBookings = holdsItsBookings(task, evaluation.completion, suppressed);
  const governs = holdsBookings && governsItsDevice(task, evaluation, nowMs);
  const keepBookings = evaluation.planning.kind !== 'awaiting_plan'
    && reservesItsBookings(holdsBookings, governs, device);
  const bookings = keepBookings
    ? buildPriorityReservations(
      evaluatedBeforeCompletion.evaluation, objective, device, activePlans, powerLimits, nowMs,
      evaluatedBeforeCompletion.learnedHeatingDeliveryKw ?? null,
    ) : [];
  const ordinaryPreparationKw = resolvePreparationOrdinaryPower(task, governs, bookings);
  const ordinary = ordinaryPreparationKw === null ? [] : buildPreparationOrdinaryLoad(
    evaluation, bookings, ordinaryPreparationKw, nowMs, reservationEndMs, serveLiveRelease,
  );
  return {
    reservations: [...bookings, ...ordinary],
    hasTimedBookings: bookings.length > 0,
    loadAccountedFor: ordinaryPreparationKw !== null || (!objective.preparation && (suppressed || governs)),
  };
};

const orderTasksForEvaluation = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): ContextualDeferredObjective[] => {
  const isDeviceExcluded = buildObjectiveDeviceExclusionPredicate(readers.resolveDeviceExclusion);
  return withTaskAllocationContexts(orderDeferredObjectives(
    snapshot.settings,
    deviceById,
    isDeviceExcluded,
    snapshot.allocationRoster,
    snapshot.activePlans,
    readers.getPrioritiesForDevices,
  ), snapshot.activePlans, snapshot.operatingGeneration, snapshot.nativePriceRevision, snapshot.powerLimits);
};

export const buildDeferredObjectiveTaskResults = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  lane: TaskEvaluationLane,
): TaskEvaluationReport[] => walkTasks(snapshot, readers, lane).reports;

/** A preparation quote needs the higher commitments, without allocating the candidate. */
export const resolveCandidatePrefix = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  candidateDeviceId: string,
): CandidatePrefix | undefined => walkTasks(snapshot, readers, { kind: 'quote', candidateDeviceId }).prefix;

function walkTasks(
  snapshot: TaskEvaluationSnapshot,
  liveReaders: TaskEvaluationReaders,
  lane: TaskEvaluationLane | { kind: 'quote'; candidateDeviceId: string },
): { reports: TaskEvaluationReport[]; prefix?: CandidatePrefix } {
  const bounded = lane.kind === 'scheduled' || lane.kind === 'serving';
  // Both preview paths use private per-quarter answers for the entire walk.
  const readers = bounded ? liveReaders : { ...liveReaders, currentPeriodNeedChecks: new CurrentPeriodNeedChecks() };
  const { nowMs, activePlans } = snapshot;
  const deviceById = new Map(snapshot.devices.map((device) => [device.id, device]));
  const ordered = orderTasksForEvaluation(snapshot, readers, deviceById);
  const needsSignedContext = (snapshot.operatingGeneration ?? 0) > 0
    || snapshot.powerLimits.tariffSchedule !== undefined;
  const selected = lane.kind === 'scheduled'
    ? lane.turns.begin(ordered, snapshot, (task) => hasNewTaskPrices(task, snapshot, readers.buildPriceHorizon))
    : new Set<string>();
  const reservations: DeferredObjectivePriorityReservation[] = [];
  const reservationEndMs = resolvePriorityReservationEnd(ordered, nowMs);
  const serveLiveRelease = lane.kind === 'serving';
  let higherTaskBootstrapped = false;
  const knownLoadHigherDeviceIds = new Set<string>();
  const higherLoad = new HigherRankedLoad(deviceById);
  const evaluate = (
    task: CoordinatedDeferredObjective & ContextualDeferredObjective, taskIndex: number, isCandidate: boolean,
  ): TaskEvaluationReport => {
    const { deviceId, rosterSignature } = task;
    const hasTurn = selected.has(deviceId);
    const energyIdle = resolveEnergyIdlePlanning(task, snapshot, readers.getEnergyIdleState, hasTurn);
    // Lower-priority edits cannot churn an already-committed higher task.
    const allocationContextSignature = bounded
      ? task.planningContextSignature
      : buildTaskAllocationContextSignature({ rosterSignature, higherPriorityReservations: reservations });
    const latestSignature = activePlans.plansByDeviceId[deviceId]?.latest?.allocationContextSignature;
    // Legacy single-task revisions have no coordination signature, but their
    // frozen commitment is still safe to serve until the ordinary :58 settle.
    // Legacy lower tasks must replan immediately to prevent residual overbooking.
    const context = readAllocationContext(
      bounded, latestSignature, allocationContextSignature, rosterSignature,
      reservations.length > 0, needsSignedContext,
    );
    const allocationContextChanged = context.changed;
    // Ordinary priority-context drift settles at `:58`, but two one-shot
    // bootstrap cases must coordinate the whole affected prefix immediately:
    // (1) a higher task just allocated fresh and made its first physical claim;
    // leaving lower commitments frozen would double-book that claim, and (2) a
    // legacy lower revision has no coordination signature and therefore predates
    // residual allocation entirely. These are bootstrap/migration reseeds, not a
    // second per-cycle allocator clock. The preview's candidate is also
    // explicitly fresh because it is never written by the recorder.
    const forceFreshAllocation = shouldForceFreshAllocation(
      higherTaskBootstrapped,
      latestSignature === undefined && reservations.length > 0,
      isCandidate,
    );
    const allocation = resolveTaskAllocationMode(bounded, hasTurn, context.needsTurn, forceFreshAllocation);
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
    const diagnostic = withCurrentPeriodNeed(planned, task, snapshot, readers, reservations);
    const { evaluation } = diagnostic;
    const freshAllocation = isFreshTaskEvaluation(evaluation);
    const coordinated: DeferredObjectiveDiagnostic = {
      ...diagnostic,
      ...resolveReportedContext(
        bounded && !freshAllocation,
        isReviewedTurn(hasTurn, allocationContextChanged, diagnostic, () => hasPlanningCommitment(task, snapshot)),
        latestSignature, allocationContextSignature,
      ),
      ...(hasTurn && freshAllocation
        ? { scheduledReplan: true as const } : {}),
      ...(shouldReplaceCommitment(
        diagnostic, freshAllocation, allocationContextChanged, holdsHigherPriorityLoad(task, reservations),
      )
        ? { replaceCommitment: true as const }
        : {}),
    };
    const recovered = withDeadlineRecovery(coordinated, nowMs);
    const evaluationResult = recovered.evaluation;
    if (!isCandidate) {
      const claims = accountHigherPriorityTask(
        task, evaluationResult, diagnostic, snapshot, readers, reservationEndMs, serveLiveRelease,
      );
      reservations.push(...claims.reservations);
      if (freshAllocation && claims.hasTimedBookings) higherTaskBootstrapped = true;
      if (claims.loadAccountedFor) knownLoadHigherDeviceIds.add(deviceId);
    }
    return {
      evaluation: evaluationResult,
      diagnostic: {
        ...recovered,
        ...reportAppliedPermissions(evaluationResult),
      },
    };
  };

  const coordinate = (orderedTask: ContextualDeferredObjective) => ({
    ...orderedTask,
    ...higherLoad.advance(orderedTask, knownLoadHigherDeviceIds),
    lowerRankedPowerKw: resolveLowerRankedPowerKw(orderedTask, deviceById),
    rescuePermissions: taskPermissionsForObjective(orderedTask.objective),
  });
  // The evaluator keeps the full ordered tail to protect lower commitments on idle recovery.
  const reports: TaskEvaluationReport[] = [];
  for (const [taskIndex, orderedTask] of ordered.entries()) {
    const task = coordinate(orderedTask);
    const isCandidate = !bounded && lane.candidateDeviceId === task.deviceId;
    if (isCandidate && lane.kind === 'quote') return { reports, prefix: { task, reservations } };
    const report = evaluate(task, taskIndex, isCandidate);
    if (lane.kind !== 'quote') reports.push(report);
    if (isCandidate) return { reports };
  }
  if (lane.kind === 'quote') return { reports };
  reports.push(...buildExcludedObjectiveDiagnostics(
    snapshot, readers.resolveDeviceExclusion, deviceById,
  ).map((diagnostic) => ({ evaluation: diagnostic.evaluation, diagnostic })));
  if (lane.kind === 'scheduled') lane.turns.complete(selected, reports);
  return { reports };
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
    return exclusion === null ? [] : [withUnavailableTrajectory(
      buildDiagnosticBase(deviceId, device, objective, snapshot),
      OBJECTIVE_EXCLUSION_REASON_CODES[exclusion],
    )];
  })
);
/* eslint-enable functional/immutable-data */

const shouldForceFreshAllocation = (
  higherTaskBootstrapped: boolean, legacyCommitmentNeedsMigration: boolean, previewForced: boolean,
): boolean => [higherTaskBootstrapped, legacyCommitmentNeedsMigration, previewForced].includes(true);

// A task whose device is in this cycle's roster.
type PresentDeferredObjective = CoordinatedDeferredObjective & { device: ObjectiveDeviceInput };

const hasDevice = (task: CoordinatedDeferredObjective): task is PresentDeferredObjective => task.device !== undefined;

const buildTaskDiagnosticBase = (
  snapshot: TaskEvaluationSnapshot,
  task: CoordinatedDeferredObjective,
): DeferredObjectiveDiagnostic => buildDiagnosticBase(
  task.deviceId, task.device, task.objective, snapshot,
);

const captureTaskProgress = (
  task: CoordinatedDeferredObjective,
  readers: TaskEvaluationReaders,
): AssessedTaskProgress | undefined => {
  const { device, deviceId, objective } = task;
  if (!device || !Number.isFinite(objective.deadlineAtMs) || objective.deadlineAtMs <= 0) return undefined;
  const progress = resolveObjectiveProgress(objective, device, readers.getDeliveredEnergyKWh);
  const evidence = objective.kind === 'temperature' && progress.reasonCode === null
    && readers.hasObservedTask(deviceId, objective) ? readers.getStallClassification(deviceId) : undefined;
  return assessTaskProgress(
    objective, progress, evidence === undefined ? { kind: 'none' } : { kind: 'accepted', evidence },
  );
};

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
  const continuity = isEvDevice(task.device) && readers.prefersContinuousCharging(deviceId);
  const scheduledTask = withChargingContinuity(task, continuity, readers.getPlanPriceCostDisplay);
  const planningTask = isTaskSatisfied(progress.completion)
    ? { ...scheduledTask, rescuePermissions: NO_TASK_PERMISSIONS } : scheduledTask;
  if (isObjectiveProgressSatisfied(progress)) {
    const satisfied = buildDiagnosticWithPolicyHorizon(
      snapshot, planningTask, progress, horizonInputs, null, true,
    );
    // A satisfied task governs its device until the deadline, but the task is
    // price-dependent: with price optimization off it governs nothing, exactly as
    // an unmet task goes inactive below. It still reports its satisfaction.
    return applySatisfiedTaskControl(satisfied, objective, snapshot.priceOptimizationEnabled, nowMs);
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

import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { TaskAllocationRoster, TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { MAX_MODE_PREPARATION_LEAD_MS } from '../../ports/modePreparation';
import {
  buildLearningTaskEvaluation, buildUnallocatedTaskEvaluation, taskPermissionsForObjective, withDeadlineRecovery,
} from './taskEvaluationProducer';
import {
  completionFromEvaluation, reportAppliedPermissions, withAcceptedCompletion, withPlanningPermissions,
} from './completionDiagnostic';
import type { TaskEvaluation } from './taskEvaluation';
import type { TaskReservationReader } from './taskDeliveryState';
import {
  preserveOtherTaskBookings, resolveEnergyIdlePlanning, resolveTaskAllocationDiagnostic, type EnergyTaskIdleReader,
} from './energyIdlePlanning';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type { PowerTrackerState } from '../../power/tracker';
import type {
  DeferredObjectiveEnergyResolution,
} from './profileEnergyResolution';
import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type {
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ObjectiveDeviceInput } from '../../objectives/types';
import type { ThermalDirection } from '../../../packages/contracts/src/types';
import type { DeliveredEnergyReader } from './energyDelivery';
import { resolveHighestObjectiveAdmissionPowerKw, resolveObjectiveSteps } from './objectiveSteps';
import { resolveActiveCommittedPlan, resolveDepartureTailForTask } from './resolveCommittedHours';
import { isAheadOfHourMilestone } from './trajectoryMilestone';
import {
  resolveObjectiveProgress,
  isObjectiveProgressSatisfied,
  type DeferredObjectiveProgressResolution,
} from './diagnosticProgress';
import {
  countDeferredObjectivePolicyHorizonBuckets,
  type DeferredObjectivePolicyHorizonInputs,
  type DeferredObjectivePriorityReservation,
  type TariffBackgroundForecast,
} from './policyHorizon';
import {
  resolveHorizonPlanWithRescue, resolveDepartureTailInput, withDepartureTailExecution,
} from './rescueReplan';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  withTaskAllocationContexts, HigherRankedLoad,
  buildPreparationOrdinaryLoad, buildPriorityReservations, resolvePreparationOrdinaryPower,
  buildTaskAllocationContextSignature,
  orderDeferredObjectives, withChargingContinuity,
  type CoordinatedDeferredObjective,
  type ScheduledDeferredObjective,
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
  type DeferredObjectiveDiagnosticReasonCode,
} from './diagnosticTypes';
import {
  applySatisfiedTaskControl, buildBatteryLevelWaitDiagnostic, resolveBatteryLevelWaitReason,
  buildDiagnosticBase, buildWaitingForPlanDiagnostic,
  buildKnownEnergyFields,
  mergeProgressFields,
  resolveProgressEnergy,
  withUnavailableTrajectory,
  ZERO_ENERGY_RESOLUTION,
} from './diagnosticFields';
import {
  buildTaskAllocationPolicyHorizon, resolveServedFrozenRead,
  buildFrozenDiagnostic,
} from './frozenDiagnostic';
import { buildFrozenHorizonPlan, type FrozenReadInputs } from './frozenHorizonPlan';
import {
  buildFreshDiagnostic, buildHorizonUnavailableDiagnostic, withAwaitingPricesPlanning,
} from './freshDiagnostic';
import {
  hasPlanningCommitment, isFreshTaskEvaluation, isReviewedTurn, isSelectedFreshTurn, readAllocationContext,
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
  powerTracker: PowerTrackerState;
  dailyBudgetSnapshot: DailyBudgetUiPayload | null;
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
  evSmartTaskSettings: (deviceId: string) => EvSmartTaskSettings | undefined;
  prefersContinuousCharging: (deviceId: string) => ChargingContinuityPreference;
  getPlanPriceCostDisplay?: () => ChargingContinuityAllowance['costDisplay'];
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
  getEnergyIdleState?: EnergyTaskIdleReader;
};

// Everything one home's task evaluations read, bound once by the wiring layer:
// the readers each evaluation consults, and the live household facts a cycle's
// snapshot captures. The decoration lane, the lifecycle clock and the
// create-task preview all evaluate through it, so they differ only in the
// per-cycle inputs they hand `buildTaskEvaluationSnapshot`.
export type TaskEvaluationSource = TaskEvaluationReaders & {
  isCurrentPreparation?: (
    origin: import('../../../packages/contracts/src/deferredObjectiveSettings').DeferredObjectivePreparationOrigin,
  ) => boolean;
  getNativeTaskPriceRevision?: (basis?: TaskPriceBasis) => string;
  getOperatingMode?: () => import('../../../packages/contracts/src/homeOperatingMode').HomeOperatingModeState | null;
  /** The phase owner's future permission, independent of its currently observed physical ladder. */
  getChargingPhaseEnvelopes: (nowMs: number) => ReadonlyMap<string,
    readonly import('../../../packages/planner-types/src/chargingPhases').ChargingPhaseEnvelope[]>;
  getChargingPhaseControl?: (deviceId: string) => NonNullable<ObjectiveDeviceInput['chargingPhaseControl']>;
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

export { buildTaskEvaluationSnapshot } from './taskEvaluationSnapshot';

// Which lane evaluates. The live lanes (lifecycle emitter, decoration) serve
// settled commitments between settles. A preview solves its candidate fresh while
// the tasks ahead of it keep their settled commitments; the recorder never writes it.
export type TaskEvaluationLane =
  | { kind: 'live' }
  | { kind: 'serving' }
  | { kind: 'scheduled'; turns: TaskPlanningTurns }
  | { kind: 'preview'; candidateDeviceId: string; observeReservations?: (
    task: CoordinatedDeferredObjective, reservations: readonly DeferredObjectivePriorityReservation[],
  ) => void };

export const LIVE_LANE: TaskEvaluationLane = { kind: 'live' };
export const SERVING_LANE: TaskEvaluationLane = { kind: 'serving' };

const reportPreviewCandidate = (
  lane: TaskEvaluationLane, task: CoordinatedDeferredObjective,
  reservations: readonly DeferredObjectivePriorityReservation[],
): boolean => {
  if (lane.kind !== 'preview' || lane.candidateDeviceId !== task.deviceId) return false;
  lane.observeReservations?.(task, reservations);
  return true;
};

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
  || readers.isReservationSuppressed(task.deviceId, task.objective.deadlineAtMs, task.objective.preparation);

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
  evaluatedBeforeCompletion: TaskEvaluation,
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
    ? buildPriorityReservations(evaluatedBeforeCompletion, objective, device, activePlans, powerLimits, nowMs) : [];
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

export const buildDeferredObjectiveTaskResults = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  lane: TaskEvaluationLane,
): TaskEvaluationReport[] => {
  const { nowMs, activePlans } = snapshot;
  const deviceById = new Map(snapshot.devices.map((device) => [device.id, device]));
  const isDeviceExcluded = buildObjectiveDeviceExclusionPredicate(readers.resolveDeviceExclusion);
  const ordered = withTaskAllocationContexts(orderDeferredObjectives(
    snapshot.settings,
    deviceById,
    isDeviceExcluded,
    snapshot.allocationRoster,
    activePlans,
    readers.getPrioritiesForDevices,
  ), activePlans, snapshot.operatingGeneration, snapshot.nativePriceRevision, snapshot.powerLimits);
  const needsSignedContext = (snapshot.operatingGeneration ?? 0) > 0
    || snapshot.powerLimits.tariffSchedule !== undefined;
  const bounded = lane.kind === 'scheduled' || lane.kind === 'serving';
  const selected = lane.kind === 'scheduled'
    ? lane.turns.begin(ordered, snapshot, (task) => hasNewTaskPrices(task, snapshot, readers.buildPriceHorizon))
    : new Set<string>();
  const reservations: DeferredObjectivePriorityReservation[] = [];
  const reservationEndMs = resolvePriorityReservationEnd(ordered, nowMs);
  const serveLiveRelease = lane.kind === 'live' || lane.kind === 'serving';
  let higherTaskBootstrapped = false;
  const knownLoadHigherDeviceIds = new Set<string>();
  const higherLoad = new HigherRankedLoad(deviceById);
  const results = ordered.map((orderedTask, taskIndex) => {
    const task: CoordinatedDeferredObjective = {
      ...orderedTask,
      ...higherLoad.advance(orderedTask, knownLoadHigherDeviceIds),
      rescuePermissions: taskPermissionsForObjective(orderedTask.objective),
    };
    const { deviceId, objective } = task;
    const hasTurn = selected.has(deviceId);
    const energyIdle = resolveEnergyIdlePlanning(task, snapshot, readers.getEnergyIdleState, hasTurn);
    // Lower-priority edits cannot churn an already-committed higher task.
    const { rosterSignature } = orderedTask;
    const allocationContextSignature = bounded
      ? orderedTask.planningContextSignature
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
      reportPreviewCandidate(lane, task, reservations),
    );
    const allocation = resolveTaskAllocationMode(bounded, hasTurn, context.needsTurn, forceFreshAllocation);
    const diagnostic = resolveTaskAllocationDiagnostic(
      task,
      (allocationTask, claims, mode) => (
        buildDeferredObjectiveDiagnostic(snapshot, readers, allocationTask, claims, mode)
      ),
      allocation, energyIdle, hasTurn, reservations,
      () => preserveOtherTaskBookings(
        snapshot, ordered.slice(taskIndex + 1), readers.isReservationSuppressed, readers.getEnergyIdleState,
      ),
    );
    const { evaluation } = diagnostic;
    const freshAllocation = isFreshTaskEvaluation(evaluation);
    const coordinated: DeferredObjectiveDiagnostic = {
      ...diagnostic,
      ...resolveReportedContext(
        bounded && !freshAllocation,
        isReviewedTurn(hasTurn, allocationContextChanged, diagnostic, () => hasPlanningCommitment(task, snapshot)),
        latestSignature, allocationContextSignature,
      ),
      ...(isSelectedFreshTurn(lane, selected, evaluation)
        ? { scheduledReplan: true as const } : {}),
      ...(shouldReplaceCommitment(
        diagnostic, freshAllocation, allocationContextChanged, holdsHigherPriorityLoad(task, reservations),
      )
        ? { replaceCommitment: true as const }
        : {}),
    };
    const acceptedCompletion = completionFromEvaluation(
      evaluation, readers.getStallClassification, readers.hasObservedTask(deviceId, objective),
    );
    const recovered = withDeadlineRecovery({
      ...coordinated,
      evaluation: withAcceptedCompletion(evaluation, acceptedCompletion),
      completion: acceptedCompletion,
    }, nowMs);
    const evaluationResult = recovered.evaluation;
    const claims = accountHigherPriorityTask(
      task, evaluationResult, evaluation, snapshot, readers, reservationEndMs, serveLiveRelease,
    );
    reservations.push(...claims.reservations);
    if (freshAllocation && claims.hasTimedBookings) higherTaskBootstrapped = true;
    if (claims.loadAccountedFor) knownLoadHigherDeviceIds.add(deviceId);
    return {
      evaluation: evaluationResult,
      diagnostic: {
        ...recovered,
        ...reportAppliedPermissions(evaluationResult),
      },
    };
  });
  results.push(...buildExcludedObjectiveDiagnostics(
    snapshot.settings, readers.resolveDeviceExclusion, deviceById, snapshot.timeZone, snapshot.powerTracker,
  ).map((diagnostic) => ({ evaluation: diagnostic.evaluation, diagnostic })));
  if (lane.kind === 'scheduled') lane.turns.complete(selected, results);
  return results;
};

// Excluded objectives (sub-home device, or a device the owner no longer
// manages) remain visible as explicit unknown diagnostics but do not
// participate in the main home's allocation context or reservation ledger.
const buildExcludedObjectiveDiagnostics = (
  settings: DeferredObjectiveRoster,
  resolveDeviceExclusion: ResolveObjectiveDeviceExclusion,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
  timeZone: string,
  powerTracker: PowerTrackerState,
): DeferredObjectiveDiagnostic[] => (
  Object.entries(settings.objectivesByDeviceId).flatMap(([deviceId, objective]) => {
    const exclusion = objective.enabled ? resolveDeviceExclusion(deviceId) : null;
    // The device may well be present (or planner scoping may have dropped it)
    // — either way the honest story is the exclusion itself ("out of the main
    // home's meter scope", "not managed"), never "missing device".
    return exclusion === null ? [] : [withUnavailableTrajectory(
      buildDiagnosticBase(deviceId, deviceById.get(deviceId), objective, timeZone, powerTracker),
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
  task.deviceId, task.device, task.objective, snapshot.timeZone, snapshot.powerTracker,
);

// One objective, given the reservations of the tasks ahead of it. Every caller
// goes through `buildDeferredObjectiveTaskResults`, which supplies that ledger.
const buildDeferredObjectiveDiagnostic = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  task: CoordinatedDeferredObjective,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  allocation: TaskAllocationMode,
): DeferredObjectiveDiagnostic => {
  const { nowMs, powerTracker, activePlans } = snapshot;
  const { deviceId, objective } = task;
  // Built on the path that returns it; the policy-horizon path builds its own.
  if (!hasDevice(task)) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_missing_device');
  }

  if (!Number.isFinite(objective.deadlineAtMs) || objective.deadlineAtMs <= 0) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_invalid_deadline');
  }
  const progress = resolveObjectiveProgress(objective, task.device, readers.getDeliveredEnergyKWh);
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
  if (isObjectiveProgressSatisfied(progress)) {
    const satisfied = buildDiagnosticWithPolicyHorizon(
      snapshot, scheduledTask, progress, horizonInputs, null, true,
    );
    // A satisfied task governs its device until the deadline, but the task is
    // price-dependent: with price optimization off it governs nothing, exactly as
    // an unmet task goes inactive below. It still reports its satisfaction.
    return applySatisfiedTaskControl(satisfied, objective, snapshot.priceOptimizationEnabled, nowMs);
  }

  // A task the observer accepted near its target is satisfied: it keeps the hours
  // it booked as top-ups, and plans them with no rescue permission, the same
  // acceptance the caller settles the evaluation on (`withAcceptedCompletion`).
  const planningTask = withPlanningPermissions(
    scheduledTask,
    buildUnallocatedTaskEvaluation(deviceId, objective, progress),
    readers.getStallClassification,
    readers.hasObservedTask(deviceId, objective),
  );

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
      { buckets: [], horizonBucketCount: 0, reasonCode: horizonReason }, task, powerTracker,
    );
  }
  if (!frozenFallback && horizonReason !== null) {
    // Bootstrap (or empty/all-elapsed commitment) with no usable horizon
    // (`objective_missing_price_horizon`): nothing to serve frozen, can't allocate → unknown.
    // Before the next day's prices are published this is the normal state of a task
    // due the next day, so the task still governs its device (`withAwaitingPricesPlanning`).
    return withAwaitingPricesPlanning(buildHorizonUnavailableDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), progress,
      { buckets: [], horizonBucketCount: 0, reasonCode: horizonReason }, task, powerTracker,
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

const buildDiagnosticWithPolicyHorizon = (
  snapshot: TaskEvaluationSnapshot,
  task: ScheduledDeferredObjective & { device: ObjectiveDeviceInput },
  progress: DeferredObjectiveProgressResolution,
  horizonInputs: DeferredObjectivePolicyHorizonInputs,
  frozenFallback: FrozenReadInputs | null,
  replan: boolean,
): DeferredObjectiveDiagnostic => {
  const { nowMs, powerTracker } = snapshot;
  const { deviceId, objective, device } = task;
  const base = buildTaskDiagnosticBase(snapshot, task);
  const unknownWithProgress = (
    reasonCode: DeferredObjectiveDiagnosticReasonCode,
    extra?: ReturnType<typeof buildKnownEnergyFields>,
  ) => {
    const evaluation = buildUnallocatedTaskEvaluation(deviceId, objective, progress);
    return withUnavailableTrajectory({
      ...mergeProgressFields(base, progress.currentValue),
      evaluation,
      completion: evaluation.completion,
      ...(extra ?? {}),
      horizonBucketCount: countDeferredObjectivePolicyHorizonBuckets(horizonInputs),
    }, reasonCode);
  };
  if (progress.reasonCode) return unknownWithProgress(progress.reasonCode);

  const profileEnergy: DeferredObjectiveEnergyResolution = progress.remainingUnits > 0
    ? resolveProgressEnergy(powerTracker, device, objective, progress.remainingUnits, progress)
    : ZERO_ENERGY_RESOLUTION;
  if (profileEnergy.reasonCode) {
    const unknown = unknownWithProgress(profileEnergy.reasonCode);
    // A committed task whose rate samples aged out keeps its settled bookings'
    // authority: a learning run would heat through an interval the task released.
    if (frozenFallback) return unknown;
    // Nothing to allocate yet, but a temperature task still heats toward its
    // target so its device produces the readings its rate is learned from.
    const evaluation = buildLearningTaskEvaluation(deviceId, objective, progress);
    return { ...unknown, evaluation, completion: evaluation.completion };
  }

  const steps = profileEnergy.energyNeededKWh > 0 ? resolveObjectiveSteps(device) : [];
  // Live step-ladder gap. The ladder is a live transport input — a flow-registered
  // stepped profile does not survive an app restart until the Flow re-fires, and
  // SDK reads transiently fail — so a COMMITTED task must not be dropped to
  // `unknown` for want of it: the commitment already encodes what to deliver each
  // hour (prod 2026-08-01: a restart's step gap stripped the water heater's budget
  // exemption for 9.5 h while its committed plan sat untouched in settings). Serve
  // the frozen committed plan through the gap — even on a settle cycle, because
  // re-planning without steps is impossible (same "replan only when due AND
  // possible" rule as the missing-price-horizon case above). `expectedStepId`
  // degrades to null; the executor drives the device via its remaining controls.
  // Only a task with no commitment to serve (bootstrap/new objective) still
  // resolves `unknown`.
  const liveStepsUnavailable = profileEnergy.energyNeededKWh > 0 && steps.length === 0;
  const effectiveFrozenRead = resolveServedFrozenRead(liveStepsUnavailable, frozenFallback, replan, device, steps);
  if (liveStepsUnavailable && !effectiveFrozenRead) {
    return unknownWithProgress('objective_missing_charge_rate', buildKnownEnergyFields({ objective, profileEnergy }));
  }

  const activeCommittedPlan = resolveActiveCommittedPlan(
    deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
  );
  const milestoneHours = effectiveFrozenRead ? effectiveFrozenRead.hours : (activeCommittedPlan?.latest.hours ?? []);
  // Trajectory gate for mid-execution price deferral. Resolved here (not in the
  // planner) because it compares the buffered energy still needed
  // (`profileEnergy.energyNeededKWh`, derived from the RAW measured value) against
  // the committed plan's future hours — the planner sees neither the measured
  // value nor the committed/frozen hours. Use the SAME latest-hour source that
  // drives `buildFrozenHorizonPlan`; same-schedule settle revisions can refine
  // milestones in `latest` while leaving the allocator's commitment envelope
  // intact. No hours ⇒ never ahead.
  //
  // PRECONDITION: this point is only reached on `progress.reasonCode === null`
  // (every stale/missing/invalid read short-circuits to `withUnavailableTrajectory` above) and
  // `energyNeededKWh` is the buffered floor for the current remaining units. A
  // stale read returns `remainingUnits: 0 ⇒ energyNeededKWh: 0`, which would
  // falsely read "ahead" — so the gate must never be relocated past that guard.
  const aheadOfHourMilestone = isAheadOfHourMilestone(
    profileEnergy.energyNeededKWh,
    progress.progressDirection,
    milestoneHours,
    nowMs,
    // Live measured progress in the objective's own unit — drives the preferred
    // unit-milestone comparison (rate-free); `energyNeededKWh` is the legacy
    // fallback for commitments without persisted `plannedUnitMilestone`.
    progress.currentValue,
  );
  // Mid-hour frozen read: assemble from the persisted commitment + the live measured
  // value (folded into `aheadOfHourMilestone`), skipping the allocator. The caller
  // sets `frozenRead` exactly when it has decided to serve frozen rather than
  // re-plan (plus the step-gap degradation above), so this is a pure gate — no
  // cold-start determination here (the device delivers up to the committed hour's
  // milestone; whether the current hour was booked at all is the allocator's `:58`
  // decision, read off the commitment).
  if (effectiveFrozenRead) {
    const frozenPlan = buildFrozenHorizonPlan(
      nowMs, task, effectiveFrozenRead, profileEnergy, aheadOfHourMilestone, steps,
    );
    return buildFrozenDiagnostic(
      task, base, progress, profileEnergy, effectiveFrozenRead,
      withDepartureTailExecution(frozenPlan, device, progress, profileEnergy, steps), liveStepsUnavailable,
    );
  }
  if (!replan) return buildWaitingForPlanDiagnostic(base, objective, progress, 'unchanged');
  // Only allocation needs policy buckets. Frozen serving (including a live step
  // gap on a planning turn) and unknown diagnostics need no reservation mapping.
  const policyHorizon = buildTaskAllocationPolicyHorizon(progress, horizonInputs);
  const tail = resolveDepartureTailForTask(
    deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
  );
  const horizonPlan = resolveHorizonPlanWithRescue(
    { ...task, departure: resolveDepartureTailInput(objective, device, progress, powerTracker, steps, tail) },
    profileEnergy, steps, activeCommittedPlan, aheadOfHourMilestone, policyHorizon, horizonInputs,
  );
  return buildFreshDiagnostic(
    task, base, progress, profileEnergy, policyHorizon,
    withDepartureTailExecution(horizonPlan, device, progress, profileEnergy, steps), horizonInputs.priceHorizon,
  );
};

import type { DeferredObjectiveHorizonPlan } from './types';
import { captureTaskInputs, observeTaskEvaluationSnapshot } from './taskEvaluationSnapshot';
import type { PreparedModeTarget, TemperatureHoldsByDevice }
  from '../../../packages/planner-types/src/temperatureSetpoints';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredDecorationBundle,
  DeferredDecorationInput,
  DeferredDeviceDecision,
  ChargingPhaseTaskRequirement,
  EvTaskBooking,
  ResolveEvBatteryStrategy,
} from '../../../packages/planner-types/src/deferredDecoration';
import type { StorageDischargeObservation } from '../../../packages/planner-types/src/storageDischarge';
import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type { ReadTaskBudgetExemptions, TaskBudgetExemption } from '../../ports/taskBudgetExemption';
import { addPerfDuration } from '../../utils/perfCounters';
import { recordOpRssDelta, safeRss } from '../../utils/opRssTracker';
import {
  applyDeferredAdmissionToInput,
  buildBatteryDischargePause,
  followsSurplusWhileWaiting,
  applyDeferredObjectiveAdmission,
  type DeferredAdmissionDecision,
} from './admission';
import {
  buildDeferredObjectiveTaskResults,
  type TaskEvaluationReport,
  type TaskEvaluationSource,
} from './diagnosticsBridge';
import type { TaskEvaluation } from './taskEvaluation';
import { buildSmartTaskCycleRecord, type SmartTaskCycleRecord } from './smartTaskCycleRecord';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { getDebugEmitter } from '../../logging/logger';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import { matchesGoalRevision, type StoredObjectiveEntry } from './goalIdentity';
import { planningGoalKey } from './deviceCommitment';
import { resolveModePreparationAdmission } from './modePreparationAdmission';
import { groupedStandingPreparationEnd, resolveGroupedAdmission } from './groupedAdmission';
import type { ChargingPhaseEnvelope } from '../../../packages/planner-types/src/chargingPhases';

import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';

const BATTERY_DISCHARGE_DEADBAND_W = 500;
const RETRY_QUARTER_MS = 15 * 60 * 1000;

const emitTaskDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

type TaskIntervalClaim = {
  taskSignature: string;
  startsAtMs: number;
  endsAtMs: number;
};

const hasAdmittedBooking = (decision: DeferredAdmissionDecision | undefined): boolean => (
  decision?.kind === 'planned' && decision.usesAvailablePower !== true
);

type PreparationTemperatureClaim = TaskIntervalClaim & {
  target: PreparedModeTarget;
  revision: number | undefined;
  revisedAtMs: number | undefined;
  pending: boolean | undefined;
};

// Claim signatures use the stored roster. Price-only planning omits rescue permissions from its inputs.
type ServedTasks =
  | { reports: []; inputs: undefined; roster: undefined }
  | { reports: TaskEvaluationReport[]; inputs: ReturnType<typeof captureTaskInputs>; roster: DeferredObjectiveRoster };

type DeviceTaskCycle = {
  record?: SmartTaskCycleRecord;
  batteryPause?: TaskIntervalClaim;
  budgetExemption?: TaskIntervalClaim;
  preparation?: PreparationTemperatureClaim;
};

function cycleFor(cycles: Map<string, DeviceTaskCycle>, deviceId: string): DeviceTaskCycle {
  const existing = cycles.get(deviceId);
  if (existing) return existing;
  const cycle: DeviceTaskCycle = {};
  cycles.set(deviceId, cycle);
  return cycle;
}

function findPreparedGoal(
  goals: readonly StoredObjectiveEntry[] | undefined, target: PreparedModeTarget, nowMs: number,
): StoredObjectiveEntry | undefined {
  const matches = goals?.filter((goal) => goal.enabled && goal.kind === 'temperature'
    && (goal.goalIdentity?.startsAtMs ?? 0) <= nowMs && nowMs < goal.deadlineAtMs
    && goal.targetTemperatureC === target.targetC && goal.preparation?.scheduleId === target.scheduleId
    && goal.preparation.atMs === target.atMs && goal.preparation.mode === target.mode);
  return matches?.length === 1 ? matches[0] : undefined;
}

function devicePreparationGoals(
  goals: ReturnType<TaskEvaluationSource['readPreparationGoals']>, deviceId: string,
  legacy: StoredObjectiveEntry | undefined,
): readonly StoredObjectiveEntry[] | undefined {
  if (goals !== 'legacy') return goals?.get(deviceId);
  return legacy ? [legacy] : undefined;
}

function claimedPreparationTarget(decision: DeferredAdmissionDecision | undefined): PreparedModeTarget | undefined {
  const posture = decision?.kind === 'mode_preparation' ? decision.temperature
    : (decision?.kind === 'planned' && decision.modePreparationTemperature);
  return posture && posture.kind === 'claimed' ? posture.target : undefined;
}

function matchesPreparationRevision(
  claim: PreparationTemperatureClaim, plan: DeferredObjectiveActivePlanV1 | undefined,
): boolean {
  return plan?.latest?.revision === claim.revision && plan?.latest?.revisedAtMs === claim.revisedAtMs
    && plan?.pending === claim.pending;
}

type DeviceAdmission = { decision: DeferredAdmissionDecision; claimEndsAtMs?: number };

/**
 * Whether the task lets its charger run this cycle, so battery discharge can pause
 * it. This includes unbooked runs on spare power or solar surplus.
 */
const chargerMayRun = (decision: DeferredAdmissionDecision, device: PlanInputDevice): boolean => (
  decision.kind === 'planned'
  || (decision.kind === 'idle' && (decision.holdCause === 'cheaper_hours' || decision.holdCause === 'departure_wait')
    && followsSurplusWhileWaiting(device))
);

/**
 * Whether the home's batteries discharge more than the deadband, leaving out
 * reserved discharge and every battery whose scheduled discharge stops for EV
 * charging: those stop for the car, so they never pause it.
 */
const batteryDischargeExceedsDeadband = (
  observations: ReadonlyMap<string, StorageDischargeObservation>, dischargeStopsForEv: ReadonlySet<string>,
): boolean => {
  let dischargeW = 0;
  for (const [id, observation] of observations) {
    if (observation.heldDischarge !== 'releasable' || dischargeStopsForEv.has(id)) continue;
    dischargeW += observation.dischargeW;
  }
  return dischargeW > BATTERY_DISCHARGE_DEADBAND_W;
};

const isCurrentClaim = (claim: TaskIntervalClaim | undefined, signature: string, nowMs: number):
claim is TaskIntervalClaim => (
  claim?.taskSignature === signature && nowMs >= claim.startsAtMs && nowMs < claim.endsAtMs
);

const getBatteryPauseEnd = (evaluation: TaskEvaluation, nowMs: number): number => {
  if (evaluation.planning.kind === 'allocated') {
    const { plan } = evaluation.planning;
    const bucket = plan.plannedBuckets.find((entry) => entry.id === plan.currentBucket?.bucketId);
    if (bucket) return bucket.endMs;
  }
  return (Math.floor(nowMs / RETRY_QUARTER_MS) + 1) * RETRY_QUARTER_MS;
};

/** Holds suspend admission after evaluations have measured the devices. */
function withoutTemperatureHolds(
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>, holds: TemperatureHoldsByDevice,
): ReadonlyMap<string, DeferredAdmissionDecision> {
  if (holds.size === 0) return decisions;
  return new Map([...decisions].filter(([deviceId]) => !holds.has(deviceId)));
}

/**
 * Smart-task (deferred-objective) controller decoration stage. Turns the raw planner input into a
 * `DeferredDecorationBundle` the planner consumes while staying
 * smart-task-agnostic. This is the input-mutation half of the controller
 * extraction: it serves committed objectives and applies admission / target-overrides /
 * release-intents to the device list. The active-plan RECORD (revisions) is
 * written on the lifecycle clock, not here; this stage only reads the committed
 * plan to decorate.
 *
 * The home's `TaskEvaluationSource` supplies the live household context (power
 * tracker, price-optimization flag, power limits, time zone, active plans) and
 * the objective roster comes from its own reader, so the planner does not
 * thread smart-task concerns through its own dependency surface. The daily-budget
 * snapshot arrives with `decorate(input)` and is only the budget overlay.
 */
export class DeferredObjectiveDecorationController {
  // The device records are replaced together after each build.
  private cycles: ReadonlyMap<string, Readonly<DeviceTaskCycle>> = new Map();

  constructor(
    private readonly source: TaskEvaluationSource,
    private readonly getDeferredObjectiveSettings: () => DeferredObjectiveRoster | undefined,
    /** A live fence for queued preparation and measured exemptions between builds. */
    private readonly hasTemperatureHold: (deviceId: string) => boolean,
  ) {}

  public decorate(
    input: DeferredDecorationInput,
    resolveBatteryStrategy: ResolveEvBatteryStrategy,
  ): DeferredDecorationBundle {
    const { devices, nowTs } = input;
    const served = this.serve(input);
    const { reports, inputs } = served;
    const { taskDecisions, preparation } = this.resolveAdmission(reports, devices, nowTs);
    const admitted = withoutTemperatureHolds(taskDecisions, input.temperatureHolds);
    const evTaskBooking: EvTaskBooking = devices
      .some(device => isEvDevice(device) && hasAdmittedBooking(admitted.get(device.id))) ? 'booked' : 'not_booked';
    const battery = resolveBatteryStrategy(devices, evTaskBooking);
    const homeBatteryDischarging = batteryDischargeExceedsDeadband(
      input.storageDischargeObservations, battery.dischargeStopsForEv,
    );
    const cycles = new Map<string, DeviceTaskCycle>();
    const decisions = this.applyBatteryDischargePauses(
      admitted, served, battery.devices, homeBatteryDischarging, cycles,
    );
    const admission = applyDeferredAdmissionToInput(battery.devices, decisions);
    const authorityValidUntilMs = Math.min(
      this.recordCycles(served, decisions, cycles),
      this.recordPreparationClaims(preparation, decisions, served, cycles),
    );
    if (inputs) recordBookingRequirements(admission.decisionsByDeviceId, reports, decisions, inputs.envelopes);
    this.cycles = cycles;
    return {
      ...admission,
      evTaskBooking,
      ...(Number.isFinite(authorityValidUntilMs) ? { authorityValidUntilMs } : {}),
    };
  }

  private resolveAdmission(
    reports: readonly TaskEvaluationReport[], devices: PlanInputDevice[], nowTs: number,
  ) {
    const evaluations: TaskEvaluation[] = [];
    const preparation = new Map<string, DeviceAdmission>();
    const byId = new Map(devices.map((device) => [device.id, device]));
    for (const report of reports) {
      const { deviceId } = report.diagnostic.evaluation;
      if (report.grouped) {
        const device = byId.get(deviceId);
        if (device) {
          const decision = resolveGroupedAdmission(report.grouped, device, nowTs, this.readSuppressedGoalIds(report));
          preparation.set(deviceId, {
            decision, claimEndsAtMs: groupedStandingPreparationEnd(report.grouped.currentAction, decision),
          });
        }
        continue;
      }
      if (!report.diagnostic.preparation) {
        evaluations.push(report.diagnostic.evaluation);
        continue;
      }
      if (!this.source.isCurrentPreparation(report.diagnostic.preparation)) continue;
      const resolved = resolveModePreparationAdmission(report.diagnostic, byId.get(deviceId), nowTs);
      if (resolved) preparation.set(deviceId, resolved);
    }
    // The active-plan RECORD (revisions) is written on the lifecycle clock
    // (`DeferredObjectiveLifecycleEmitter`), not here. This stage only READS the
    // committed plan (via the diagnostics build above, which consults
    // `resolveActiveCommittedPlan`) to decorate the device inputs — reading is free
    // every cycle; only the write rides the clock. See the carve-out note.
    const taskDecisions = applyDeferredObjectiveAdmission(evaluations, devices);
    for (const [id, { decision }] of preparation) taskDecisions.set(id, decision);
    return { taskDecisions, preparation };
  }

  private readSuppressedGoalIds(report: TaskEvaluationReport): ReadonlySet<string> {
    const { deviceId } = report.diagnostic.evaluation;
    return new Set(report.grouped?.goals.flatMap(({ objective }) => {
      const { preparation, deadlineAtMs, goalIdentity } = objective;
      if (!goalIdentity) return [];
      if (preparation && !this.source.isCurrentPreparation(preparation)) return [goalIdentity.id];
      return this.source.isReservationSuppressed(deviceId, deadlineAtMs, preparation, goalIdentity)
        ? [goalIdentity.id] : [];
    }));
  }

  private findProtectedCharger(devices: PlanInputDevice[], deviceId: string): PlanInputDevice | undefined {
    if (!this.source.evSmartTaskSettings(deviceId)?.pauseOnBatteryDischarge) return undefined;
    return devices.find((device) => device.id === deviceId && isEvDevice(device));
  }

  private applyBatteryDischargePauses(
    decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
    { reports, inputs, roster }: ServedTasks,
    devices: PlanInputDevice[],
    homeBatteryDischarging: boolean,
    cycles: Map<string, DeviceTaskCycle>,
  ): ReadonlyMap<string, DeferredAdmissionDecision> {
    if (!inputs) return decisions;
    const { nowMs: nowTs } = inputs;
    const result = new Map(decisions);
    for (const { diagnostic: { evaluation } } of reports) {
      const { deviceId } = evaluation;
      const device = this.findProtectedCharger(devices, deviceId);
      const task = roster.objectivesByDeviceId[deviceId];
      const decision = decisions.get(deviceId);
      if (!device || !task || !decision) continue;
      const mayRun = chargerMayRun(decision, device);
      const signature = buildObjectiveSignatureForEntry(task, 'unknown');
      const prior = this.cycles.get(deviceId)?.batteryPause;
      const pause = isCurrentClaim(prior, signature, nowTs) ? prior : undefined;
      const claim = pause ?? (mayRun && homeBatteryDischarging ? {
        taskSignature: signature, startsAtMs: nowTs, endsAtMs: getBatteryPauseEnd(evaluation, nowTs),
      } : undefined);
      if (claim) {
        const cycle = cycleFor(cycles, deviceId);
        cycle.batteryPause = claim;
      }
      if (mayRun && cycles.get(deviceId)?.batteryPause) result.set(deviceId, buildBatteryDischargePause(device));
    }
    return result;
  }

  private recordCycles(
    { reports, inputs, roster }: ServedTasks,
    decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
    cycles: Map<string, DeviceTaskCycle>,
  ): number {
    if (!inputs) return Infinity;
    const { nowMs } = inputs;
    let earliest = Infinity;
    for (const report of reports) {
      const { deviceId, deadlineAtMs } = report.diagnostic.evaluation;
      const decision = decisions.get(deviceId);
      if (!decision) continue;
      const authorityEnd = currentAuthorityEnd(report, nowMs);
      if (decision.kind !== 'inactive') earliest = Math.min(earliest, deadlineAtMs, authorityEnd ?? Infinity);
      const previous = this.cycles.get(deviceId);
      const record = cycleRecordFor(report, decision, previous?.record, nowMs);
      const exemption = decision.budgetExempt ? budgetExemptionFor(
        report, roster.objectivesByDeviceId[deviceId], authorityEnd, previous?.budgetExemption, nowMs,
      ) : undefined;
      if (!record && !exemption) continue;
      const cycle = cycleFor(cycles, deviceId);
      if (record) cycle.record = record;
      if (exemption) cycle.budgetExemption = exemption;
    }
    return earliest;
  }

  /** The latest cycle's decision for the device's task; `undefined` with no live task. */
  public readLatestCycle(deviceId: string): SmartTaskCycleRecord | undefined {
    return this.cycles.get(deviceId)?.record;
  }

  /** Only the current objective and allocation may authorize its claimed setpoint. */
  public readPreparedTemperatureC(deviceId: string, nowMs: number): number | null {
    const claim = this.cycles.get(deviceId)?.preparation;
    if (!claim || nowMs < claim.startsAtMs || nowMs >= claim.endsAtMs
      || this.hasTemperatureHold(deviceId) || !this.source.getPriceOptimizationEnabled()) return null;
    const goals = this.source.readPreparationGoals(nowMs);
    const legacy = goals === 'legacy' ? this.getDeferredObjectiveSettings()?.objectivesByDeviceId[deviceId] : undefined;
    const task = findPreparedGoal(devicePreparationGoals(goals, deviceId, legacy), claim.target, nowMs);
    if (!task?.preparation || !this.source.isCurrentPreparation(task.preparation)
      || planningGoalKey(task) !== claim.taskSignature) return null;
    const plan = this.source.getDeferredObjectiveActivePlans().plansByDeviceId[deviceId];
    return matchesPreparationRevision(claim, plan) ? claim.target.targetC : null;
  }

  private recordPreparationClaims(
    preparation: ReadonlyMap<string, DeviceAdmission>,
    decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
    { inputs, roster }: ServedTasks,
    cycles: Map<string, DeviceTaskCycle>,
  ): number {
    if (!inputs) return Infinity;
    let earliest = Infinity;
    const { preparation: goals, activePlans, nowMs } = inputs;
    for (const [deviceId, { claimEndsAtMs }] of preparation) {
      const target = claimedPreparationTarget(decisions.get(deviceId));
      if (!target || claimEndsAtMs === undefined) continue;
      const active = devicePreparationGoals(goals, deviceId, roster.objectivesByDeviceId[deviceId]);
      const task = findPreparedGoal(active, target, nowMs);
      if (!task?.preparation || !this.source.isCurrentPreparation(task.preparation)) continue;
      const plan = activePlans.plansByDeviceId[deviceId];
      const endsAtMs = Math.min(claimEndsAtMs, task.deadlineAtMs);
      earliest = Math.min(earliest, endsAtMs);
      const cycle = cycleFor(cycles, deviceId);
      cycle.preparation = {
        taskSignature: planningGoalKey(task),
        startsAtMs: nowMs,
        endsAtMs,
        target,
        revision: plan?.latest?.revision,
        revisedAtMs: plan?.latest?.revisedAtMs,
        pending: plan?.pending,
      };
    }
    return earliest;
  }

  /**
   * Effective task exemptions for measured-energy accounting. The admission
   * decision lasts only for the native interval it resolved and the same live
   * task. This read neither evaluates tasks nor depends on plan publication.
   */
  public readBudgetExemptions: ReadTaskBudgetExemptions = (sampledAtMs) => {
    const exempt = new Map<string, TaskBudgetExemption>();
    let settings: DeferredObjectiveRoster | undefined;
    for (const [deviceId, { budgetExemption: claim }] of this.cycles) {
      // A claim issued by the sampled turn may start after the reading. The
      // power owner applies it only from its authority's actual starting edge.
      if (!claim || sampledAtMs >= claim.endsAtMs || this.hasTemperatureHold(deviceId)) continue;
      settings ??= this.getDeferredObjectiveSettings();
      if (settings === undefined) break;
      const task = settings.objectivesByDeviceId[deviceId];
      if (task?.enabled && planningGoalKey(task) === claim.taskSignature) {
        exempt.set(deviceId, { startsAtMs: claim.startsAtMs, endsAtMs: claim.endsAtMs });
      }
    }
    return exempt;
  };

  private serve(input: DeferredDecorationInput): ServedTasks {
    const settings = this.getDeferredObjectiveSettings();
    const { devices, dailyBudgetSnapshot, nowTs } = input;
    // Mirrors the planner's `trackPlanStage` (duration + per-op RSS delta) so the
    // `evaluate_deferred_objectives_ms` telemetry is unchanged by the relocation;
    // per-op RSS attribution matters under PELS's tight memory ceiling.
    const start = Date.now();
    const rssBefore = safeRss();
    try {
      if (!settings) return { reports: [], inputs: undefined, roster: undefined };
      const inputs = captureTaskInputs(this.source, nowTs, devices, settings, dailyBudgetSnapshot);
      // The lifecycle clock may not have disarmed an elapsed task yet. Its
      // terminal fallback belongs to that clock; it has no admission claims.
      const reports = buildDeferredObjectiveTaskResults(
        observeTaskEvaluationSnapshot(this.source, inputs),
        this.source, { kind: 'serving', needChecks: this.source.state.currentPeriodNeedChecks },
      ).filter((report) => report.diagnostic.evaluation.deadlineAtMs > nowTs);
      return { reports, inputs, roster: settings };
    } finally {
      addPerfDuration('evaluate_deferred_objectives_ms', Date.now() - start);
      recordOpRssDelta('evaluate_deferred_objectives_ms', rssBefore, safeRss());
    }
  }
}

/** The horizon owns urgency: a manual boost is not a deadline power requirement. */
function recordBookingRequirements(
  projected: Map<string, DeferredDeviceDecision>,
  reports: readonly TaskEvaluationReport[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  envelopes: ReadonlyMap<string, readonly ChargingPhaseEnvelope[]>,
): void {
  for (const { diagnostic: { evaluation } } of reports) {
    const { deviceId, planning } = evaluation;
    if (!hasAdmittedBooking(decisions.get(deviceId)) || planning.kind !== 'allocated') continue;
    const decision = projected.get(deviceId);
    if (!decision) throw new Error('Missing admission for a booked task');
    projected.set(deviceId, withBooking(decision, planning.plan, envelopes.get(deviceId)));
  }
}

function withBooking(
  decision: DeferredDeviceDecision,
  plan: DeferredObjectiveHorizonPlan,
  permitted: readonly ChargingPhaseEnvelope[] | undefined,
): DeferredDeviceDecision {
  const current = plan.currentBucket;
  if (!current) return decision;
  const bucket = plan.plannedBuckets.find((entry) => entry.id === current.bucketId);
  const bookedPowerKw = bucket?.plannedAdmissionPowerKw;
  const phaseRequirement = permitted && current.plannedUsefulEnergyKWh > 0
    ? resolveChargingPhaseRequirement(permitted, bookedPowerKw, current.expectedStepId)
    : undefined;
  return {
    ...decision,
    ...(bookedPowerKw !== undefined && bookedPowerKw > 0 ? { bookedPowerKw } : {}),
    ...(phaseRequirement ? { chargingPhaseRequirement: phaseRequirement } : {}),
  };
}

function resolveChargingPhaseRequirement(
  envelopes: readonly ChargingPhaseEnvelope[], bookedPowerKw: number | undefined, expectedStepId: string | null,
): ChargingPhaseTaskRequirement | undefined {
  let admissionKw = bookedPowerKw;
  let permittedMaxKw = 0;
  for (const { phases, profile } of envelopes) {
    for (const step of profile.steps) {
      const powerKw = step.planningPowerW / 1000;
      permittedMaxKw = Math.max(permittedMaxKw, powerKw);
      if (admissionKw === undefined && `${phases}p:${step.id}` === expectedStepId) admissionKw = powerKw;
    }
  }
  return admissionKw !== undefined && admissionKw > 0 ? { admissionKw, permittedMaxKw } : undefined;
}

const currentAuthorityEnd = (
  { diagnostic: { evaluation }, grouped }: TaskEvaluationReport, nowMs: number,
): number | undefined => {
  if (grouped) {
    const action = grouped.currentAction;
    return action && action.startMs <= nowMs && nowMs < action.endMs ? action.endMs : undefined;
  }
  if (evaluation.planning.kind !== 'allocated') return undefined;
  const endMs = evaluation.planning.plan.currentBucket?.authorityEndsAtMs;
  return endMs !== undefined && endMs > nowMs ? endMs : undefined;
};

function cycleRecordFor(
  report: TaskEvaluationReport, decision: DeferredAdmissionDecision,
  previous: SmartTaskCycleRecord | undefined, nowMs: number,
): SmartTaskCycleRecord | undefined {
  const diagnostic = report.grouped
    ? report.grouped.goals.find(({ objective }) => objective.preparation === undefined)?.diagnostic
    : report.diagnostic;
  if (!diagnostic) return undefined;
  if (decision.kind === 'waiting' && previous?.decision !== 'waiting') {
    const { deviceId, reasonCode } = diagnostic;
    emitTaskDebug({ event: 'smart_task_waiting_for_replan', deviceId, reasonCode });
  }
  return buildSmartTaskCycleRecord(diagnostic, decision, nowMs);
}

function budgetExemptionFor(
  report: TaskEvaluationReport, task: StoredObjectiveEntry | undefined, intervalEnd: number | undefined,
  held: TaskIntervalClaim | undefined, nowMs: number,
): TaskIntervalClaim | undefined {
  const { diagnostic: { evaluation }, grouped } = report;
  if (!task || evaluation.planning.kind !== 'allocated' || intervalEnd === undefined) return undefined;

  const action = grouped?.currentAction;
  if (grouped && !matchesGoalRevision(task, action?.witness)) return undefined;
  const plannedKWh = action ? action.plannedKWh : evaluation.planning.plan.currentBucket?.plannedUsefulEnergyKWh ?? 0;
  if (plannedKWh <= 0) return undefined;
  const endsAtMs = Math.min(intervalEnd, evaluation.deadlineAtMs);
  const taskSignature = planningGoalKey(task);
  return {
    taskSignature, endsAtMs,
    startsAtMs: held?.taskSignature === taskSignature && held.endsAtMs === endsAtMs ? held.startsAtMs : nowMs,
  };
}

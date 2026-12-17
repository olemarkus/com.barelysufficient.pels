import { captureTaskInputs, observeTaskEvaluationSnapshot } from './taskEvaluationSnapshot';
import type { PreparedModeTarget, TemperatureHoldsByDevice }
  from '../../../packages/planner-types/src/temperatureSetpoints';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type {
  DeferredDecorationBundle,
  DeferredDecorationInput,
  DeferredHoldCause,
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
  buildDeferredDemandDeviceIds,
  buildDeferredReleaseIntents,
  type DeferredAdmissionDecision,
} from './admission';
import {
  buildDeferredObjectiveTaskResults,
  SERVING_LANE,
  type TaskEvaluationReport,
  type TaskEvaluationSource,
} from './diagnosticsBridge';
import type { TaskEvaluation } from './taskEvaluation';
import { buildSmartTaskCycleRecord, type SmartTaskCycleRecord } from './smartTaskCycleRecord';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { getDebugEmitter } from '../../logging/logger';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import type { StoredObjectiveEntry } from './goalIdentity';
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

const getBatteryPauseEnd = (evaluation: TaskEvaluationReport['evaluation'], nowMs: number): number => {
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
  // The latest cycle's decision per live task, for diagnostics reports only.
  // Replaced whole each cycle, so an ended task drops out with it.
  private latestCycles: ReadonlyMap<string, SmartTaskCycleRecord> = new Map();
  private batteryPauses: ReadonlyMap<string, TaskIntervalClaim> = new Map();
  private budgetExemptClaims: ReadonlyMap<string, TaskIntervalClaim> = new Map();
  private preparationClaims: ReadonlyMap<string, PreparationTemperatureClaim> = new Map();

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
    const { devices, dailyBudgetSnapshot, nowTs } = input;
    const settings = this.getDeferredObjectiveSettings();
    const reports = this.evaluate(devices, dailyBudgetSnapshot, nowTs, settings);
    const { taskDecisions, preparation } = this.resolveAdmission(reports, devices, nowTs);
    const admitted = withoutTemperatureHolds(taskDecisions, input.temperatureHolds);
    const evTaskBooking: EvTaskBooking = devices
      .some(device => isEvDevice(device) && hasAdmittedBooking(admitted.get(device.id))) ? 'booked' : 'not_booked';
    const battery = resolveBatteryStrategy(devices, evTaskBooking);
    const homeBatteryDischarging = batteryDischargeExceedsDeadband(
      input.storageDischargeObservations, battery.dischargeStopsForEv,
    );
    const decisions = this.applyBatteryDischargePauses(
      admitted, reports, battery.devices, homeBatteryDischarging, settings, nowTs,
    );
    const admission = applyDeferredAdmissionToInput(battery.devices, decisions);
    this.latestCycles = recordCycles(reports, decisions, nowTs, this.latestCycles);
    this.budgetExemptClaims = recordBudgetExemptClaims(reports, decisions, settings, nowTs, this.budgetExemptClaims);
    this.preparationClaims = this.recordPreparationClaims(preparation, decisions, settings, nowTs);
    const authorityValidUntilMs = resolveAuthorityEnd(reports, decisions, this.preparationClaims, nowTs);
    return {
      ...(authorityValidUntilMs !== undefined ? { authorityValidUntilMs } : {}),
      chargeTargetTaskHoldIds: new Set([...decisions].filter(([, decision]) => decision.kind === 'hold_charge_target')
        .map(([id]) => id)),
      bookedPowerKwByDeviceId: new Map(reports.flatMap(({ evaluation }) => {
        if (!hasAdmittedBooking(decisions.get(evaluation.deviceId))
          || evaluation.planning.kind !== 'allocated') return [];
        const { plan } = evaluation.planning;
        const bucket = plan.plannedBuckets.find(entry => entry.id === plan.currentBucket?.bucketId);
        const kw = bucket?.plannedAdmissionPowerKw;
        return kw !== undefined && kw > 0 ? [[evaluation.deviceId, kw] as const] : [];
      })),
      chargingPhaseRequirements: resolveChargingPhaseRequirements(
        reports, decisions, this.source.getChargingPhaseEnvelopes(nowTs),
      ),
      admittedDevices: admission.devices,
      forceShedSet: admission.forceShedSet,
      deferredHoldCauseByDeviceId: resolveDeferredHoldCauses(decisions),
      deferredReleaseIntentByDeviceId: buildDeferredReleaseIntents(decisions),
      admittedDeviceIds: resolveAdmittedDeviceIds(decisions, devices),
      drivingDeviceIds: buildDeferredDemandDeviceIds(decisions),
      evTaskBooking,
      lentAuthorityDeviceIds: admission.lentAuthorityDeviceIds,
      externalOffHoldLiftedDeviceIds: admission.externalOffHoldLiftedDeviceIds,
    };
  }

  private resolveAdmission(
    reports: readonly TaskEvaluationReport[], devices: PlanInputDevice[], nowTs: number,
  ) {
    const evaluations: TaskEvaluation[] = [];
    const preparation = new Map<string, DeviceAdmission>();
    const byId = new Map(devices.map((device) => [device.id, device]));
    for (const report of reports) {
      const { deviceId } = report.evaluation;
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
        evaluations.push(report.evaluation);
        continue;
      }
      if (!this.source.isCurrentPreparation(report.diagnostic.preparation)) continue;
      const resolved = resolveModePreparationAdmission(report, byId.get(deviceId), nowTs);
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
    const { deviceId } = report.evaluation;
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
    reports: readonly TaskEvaluationReport[],
    devices: PlanInputDevice[],
    homeBatteryDischarging: boolean,
    settings: DeferredObjectiveRoster | undefined,
    nowTs: number,
  ): ReadonlyMap<string, DeferredAdmissionDecision> {
    const pauses = new Map<string, TaskIntervalClaim>();
    const result = new Map(decisions);
    for (const { evaluation } of reports) {
      const { deviceId } = evaluation;
      const device = this.findProtectedCharger(devices, deviceId);
      const task = settings?.objectivesByDeviceId[deviceId];
      const decision = decisions.get(deviceId);
      if (!device || !task || !decision) continue;
      const mayRun = chargerMayRun(decision, device);
      const signature = buildObjectiveSignatureForEntry(task, 'unknown');
      const prior = this.batteryPauses.get(deviceId);
      if (isCurrentClaim(prior, signature, nowTs)) {
        pauses.set(deviceId, prior);
      } else if (mayRun && homeBatteryDischarging) {
        pauses.set(deviceId, {
          taskSignature: signature, startsAtMs: nowTs, endsAtMs: getBatteryPauseEnd(evaluation, nowTs),
        });
      }
      if (mayRun && pauses.has(deviceId)) result.set(deviceId, buildBatteryDischargePause(device));
    }
    this.batteryPauses = pauses;
    return result;
  }

  /** The latest cycle's decision for the device's task; `undefined` with no live task. */
  public readLatestCycle(deviceId: string): SmartTaskCycleRecord | undefined {
    return this.latestCycles.get(deviceId);
  }

  /** Only the current objective and allocation may authorize its claimed setpoint. */
  public readPreparedTemperatureC(deviceId: string, nowMs: number): number | null {
    const claim = this.preparationClaims.get(deviceId);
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
    settings: DeferredObjectiveRoster | undefined,
    nowMs: number,
  ): ReadonlyMap<string, PreparationTemperatureClaim> {
    const claims = new Map<string, PreparationTemperatureClaim>();
    if (preparation.size === 0) return claims;
    const goals = this.source.readPreparationGoals(nowMs);
    let activePlans: ReturnType<TaskEvaluationSource['getDeferredObjectiveActivePlans']> | undefined;
    for (const [deviceId, { claimEndsAtMs }] of preparation) {
      const target = claimedPreparationTarget(decisions.get(deviceId));
      if (!target || claimEndsAtMs === undefined) continue;
      const active = devicePreparationGoals(goals, deviceId, settings?.objectivesByDeviceId[deviceId]);
      const task = findPreparedGoal(active, target, nowMs);
      if (!task?.preparation || !this.source.isCurrentPreparation(task.preparation)) continue;
      activePlans ??= this.source.getDeferredObjectiveActivePlans();
      const plan = activePlans.plansByDeviceId[deviceId];
      claims.set(deviceId, {
        taskSignature: planningGoalKey(task),
        startsAtMs: nowMs,
        endsAtMs: Math.min(claimEndsAtMs, task.deadlineAtMs),
        target,
        revision: plan?.latest?.revision,
        revisedAtMs: plan?.latest?.revisedAtMs,
        pending: plan?.pending,
      });
    }
    return claims;
  }

  /**
   * Effective task exemptions for measured-energy accounting. The admission
   * decision lasts only for the native interval it resolved and the same live
   * task. This read neither evaluates tasks nor depends on plan publication.
   */
  public readBudgetExemptions: ReadTaskBudgetExemptions = (sampledAtMs) => {
    const exempt = new Map<string, TaskBudgetExemption>();
    let settings: DeferredObjectiveRoster | undefined;
    for (const [deviceId, claim] of this.budgetExemptClaims) {
      // A claim issued by the sampled turn may start after the reading. The
      // power owner applies it only from its authority's actual starting edge.
      if (sampledAtMs >= claim.endsAtMs || this.hasTemperatureHold(deviceId)) continue;
      settings ??= this.getDeferredObjectiveSettings();
      if (settings === undefined) break;
      const task = settings.objectivesByDeviceId[deviceId];
      if (task?.enabled && budgetClaimSignature(task) === claim.taskSignature) {
        exempt.set(deviceId, { startsAtMs: claim.startsAtMs, endsAtMs: claim.endsAtMs });
      }
    }
    return exempt;
  };

  private evaluate(
    devices: DeferredDecorationInput['devices'],
    dailyBudgetSnapshot: DailyBudgetUiPayload | null,
    nowTs: number,
    settings: DeferredObjectiveRoster | undefined,
  ): TaskEvaluationReport[] {
    // Mirrors the planner's `trackPlanStage` (duration + per-op RSS delta) so the
    // `evaluate_deferred_objectives_ms` telemetry is unchanged by the relocation;
    // per-op RSS attribution matters under PELS's tight memory ceiling.
    const start = Date.now();
    const rssBefore = safeRss();
    try {
      if (!settings) return [];
      const inputs = captureTaskInputs(this.source, nowTs, devices, settings, dailyBudgetSnapshot);
      // The lifecycle clock may not have disarmed an elapsed task yet. Its
      // terminal fallback belongs to that clock; it has no admission claims.
      return buildDeferredObjectiveTaskResults(
        observeTaskEvaluationSnapshot(this.source, inputs),
        this.source, SERVING_LANE,
      ).filter((report) => report.evaluation.deadlineAtMs > nowTs);
    } finally {
      addPerfDuration('evaluate_deferred_objectives_ms', Date.now() - start);
      recordOpRssDelta('evaluate_deferred_objectives_ms', rssBefore, safeRss());
    }
  }
}

/** The horizon owns urgency: a manual boost is not a deadline power requirement. */
function resolveChargingPhaseRequirements(
  reports: readonly TaskEvaluationReport[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  envelopes: ReadonlyMap<string, readonly ChargingPhaseEnvelope[]>,
): ReadonlyMap<string, ChargingPhaseTaskRequirement> {
  const requirements = new Map<string, ChargingPhaseTaskRequirement>();
  for (const { evaluation } of reports) {
    if (!hasAdmittedBooking(decisions.get(evaluation.deviceId)) || evaluation.planning.kind !== 'allocated') continue;
    const { plan } = evaluation.planning;
    if (!plan.currentBucket || plan.currentBucket.plannedUsefulEnergyKWh <= 0) continue;
    const permitted = envelopes.get(evaluation.deviceId);
    if (!permitted) continue;
    const steps = permitted.flatMap((envelope) => envelope.profile.steps.map((step) => ({
      id: `${envelope.phases}p:${step.id}`, admissionPowerKw: step.planningPowerW / 1000,
    })));
    const bucket = plan.plannedBuckets.find((entry) => entry.id === plan.currentBucket?.bucketId);
    const admissionKw = bucket?.plannedAdmissionPowerKw
      ?? steps.find((step) => step.id === plan.currentBucket?.expectedStepId)?.admissionPowerKw;
    if (admissionKw === undefined || admissionKw <= 0) continue;
    let permittedMaxKw = 0;
    for (const step of steps) permittedMaxKw = Math.max(permittedMaxKw, step.admissionPowerKw);
    requirements.set(evaluation.deviceId, { admissionKw, permittedMaxKw });
  }
  return requirements;
}

const currentAuthorityEnd = ({ evaluation, grouped }: TaskEvaluationReport, nowMs: number): number | undefined => {
  if (grouped) {
    const action = grouped.currentAction;
    return action && action.startMs <= nowMs && nowMs < action.endMs ? action.endMs : undefined;
  }
  if (evaluation.planning.kind !== 'allocated') return undefined;
  const endMs = evaluation.planning.plan.currentBucket?.authorityEndsAtMs;
  return endMs !== undefined && endMs > nowMs ? endMs : undefined;
};

function resolveAuthorityEnd(
  reports: readonly TaskEvaluationReport[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  preparation: ReadonlyMap<string, PreparationTemperatureClaim>,
  nowMs: number,
): number | undefined {
  let earliest = Number.POSITIVE_INFINITY;
  for (const report of reports) {
    const { evaluation } = report;
    const decision = decisions.get(evaluation.deviceId);
    if (!decision || decision.kind === 'inactive') continue;
    earliest = Math.min(earliest, evaluation.deadlineAtMs, currentAuthorityEnd(report, nowMs) ?? Infinity);
  }
  for (const { endsAtMs } of preparation.values()) earliest = Math.min(earliest, endsAtMs);
  return Number.isFinite(earliest) ? earliest : undefined;
}

function budgetClaimSignature(task: StoredObjectiveEntry): string {
  const identity = task.goalIdentity;
  return JSON.stringify([identity?.id, identity?.revision, identity?.startsAtMs,
    buildObjectiveSignatureForEntry(task, 'unknown')]);
}

function currentBudgetExemptionEnd(
  report: TaskEvaluationReport, task: StoredObjectiveEntry, nowMs: number,
): number | undefined {
  const { evaluation, grouped } = report;
  if (evaluation.planning.kind !== 'allocated') return undefined;
  const intervalEnd = currentAuthorityEnd(report, nowMs);
  if (intervalEnd === undefined) return undefined;

  const action = grouped?.currentAction;
  if (grouped) {
    const witness = action?.witness;
    if (!witness || task.goalIdentity?.id !== witness.id || task.goalIdentity.revision !== witness.revision) {
      return undefined;
    }
  }
  const plannedKWh = action?.plannedKWh ?? evaluation.planning.plan.currentBucket?.plannedUsefulEnergyKWh ?? 0;
  if (plannedKWh <= 0) return undefined;
  return Math.min(intervalEnd, evaluation.deadlineAtMs);
}

const recordBudgetExemptClaims = (
  reports: readonly TaskEvaluationReport[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  settings: DeferredObjectiveRoster | undefined,
  nowMs: number,
  previous: ReadonlyMap<string, TaskIntervalClaim>,
): ReadonlyMap<string, TaskIntervalClaim> => {
  const claims = new Map<string, TaskIntervalClaim>();
  for (const report of reports) {
    const { deviceId } = report.evaluation;
    if (decisions.get(deviceId)?.budgetExempt !== true) continue;
    const task = settings?.objectivesByDeviceId[deviceId];
    if (!task) continue;
    const endsAtMs = currentBudgetExemptionEnd(report, task, nowMs);
    if (endsAtMs === undefined) continue;
    const taskSignature = budgetClaimSignature(task);
    const held = previous.get(deviceId);
    claims.set(deviceId, {
      taskSignature,
      startsAtMs: held?.taskSignature === taskSignature && held.endsAtMs === endsAtMs ? held.startsAtMs : nowMs,
      endsAtMs,
    });
  }
  return claims;
};

const recordCycles = (
  reports: readonly TaskEvaluationReport[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  nowTs: number,
  previousCycles: ReadonlyMap<string, SmartTaskCycleRecord>,
): ReadonlyMap<string, SmartTaskCycleRecord> => {
  const records = new Map<string, SmartTaskCycleRecord>();
  for (const report of reports) {
    const diagnostic = report.grouped
      ? report.grouped.goals.find(({ objective }) => objective.preparation === undefined)?.diagnostic
      : report.diagnostic;
    if (!diagnostic) continue;
    const decision = decisions.get(diagnostic.deviceId);
    if (!decision) continue;
    const { deviceId } = diagnostic;
    if (decision.kind === 'waiting' && previousCycles.get(deviceId)?.decision !== 'waiting') {
      emitTaskDebug({ event: 'smart_task_waiting_for_replan', deviceId, reasonCode: diagnostic.reasonCode });
    }
    records.set(deviceId, buildSmartTaskCycleRecord(diagnostic, decision, nowTs));
  }
  return records;
};

// Devices whose deferred objective is currently GOVERNING them: a `planned` or
// `idle` admission decision this cycle. Consumed by the planner as
// `admittedDeviceIds` — the surplus dump-load hold
// (`planBuilderSurplus` → `shedding/surplusHold`) exempts a governed device.
//
// `inactive` (a task with no plan this cycle) is excluded so a smart task that
// cannot plan does not keep a device out of the hold. A satisfied task still
// governs until its deadline, which ends it.
//
// An `idle` device on a solar-surplus posture is the exception
// (`followsSurplusWhileWaiting`): in an hour its task skips, the posture governs
// it, so the surplus allocator and the surplus hold must see it.
//
// A `planned` hour booked at 0 kWh is governed too: the task booked it on price (or
// needs every hour because it cannot finish), so during an active task it decides
// whether the device runs, also on grid import for a "Run on solar surplus" device
// (owner ruling 2026-09-25: during an active smart task, the task decides).
const resolveAdmittedDeviceIds = (
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
  devices: readonly PlanInputDevice[],
): ReadonlySet<string> => {
  const surplusFollowers = new Set(devices.filter(followsSurplusWhileWaiting).map((device) => device.id));
  const admitted = new Set<string>();
  for (const [deviceId, decision] of decisions) {
    if (decision.kind === 'planned' || (decision.kind === 'idle'
      && (decision.holdCause === 'battery_discharging' || decision.holdCause === 'departure_interim'
        || !surplusFollowers.has(deviceId)))) {
      admitted.add(deviceId);
    }
  }
  return admitted;
};

// Devices whose smart task is waiting out this hour: the admission decision is
// `idle`, which is exactly when the task holds the device (`applyDeferredAdmissionToInput`).
// Used downstream by `normalizeShedReasons` to render the task's reason for a device
// that ends up held, since the task is what holds it: "Waiting for cheaper hours"
// while it still has energy to deliver, the done line once it reached its target.
//
// It reads the decision, not the task's status: an `at_risk` task (the normal state of
// a stepped water heater, `feasible_above_floor`) holds its device in a released hour
// just as an `on_track` one does, so the same words apply. The task's own status is
// shown on the task.
export const resolveDeferredHoldCauses = (
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
): Map<string, DeferredHoldCause> => {
  const holdCauses = new Map<string, DeferredHoldCause>();
  for (const [deviceId, decision] of decisions) {
    if (decision.kind === 'idle') holdCauses.set(deviceId, decision.holdCause);
  }
  return holdCauses;
};

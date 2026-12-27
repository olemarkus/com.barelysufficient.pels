import type { DeferredObjectiveHorizonPlan } from './types';
import { captureTaskInputs, observeTaskEvaluationSnapshot } from './taskEvaluationSnapshot';
import type {
  GoalTemperatureIntent, TemperatureHoldsByDevice,
} from '../../../packages/planner-types/src/temperatureSetpoints';
import type { TargetCapabilitySnapshot, ThermalDirection } from '../../../packages/contracts/src/types';
import { getPrimaryTargetCapability } from '../../../packages/shared-domain/src/targetCapabilities';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredDecorationBundle,
  DeferredDecorationInput,
  DeferredDeviceDecision,
  ChargingPhaseTaskRequirement,
  EvTaskBooking,
  ResolveEvBatteryStrategy,
} from '../../../packages/planner-types/src/deferredDecoration';
import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type { ReadTaskBudgetExemptions, TaskBudgetExemption } from '../../ports/taskBudgetExemption';
import { addPerfDuration } from '../../utils/perfCounters';
import { recordOpRssDelta, safeRss } from '../../utils/opRssTracker';
import {
  applyDeferredAdmissionToInput,
  createEverydayControl,
  resolveTaskAdmission,
  type DeferredAdmissionDecision,
} from './admission';
import type { TaskEvaluationReport } from './taskEvaluationReport';
import {
  buildDeferredObjectiveTaskResults,
  type TaskEvaluationSource,
} from './taskEvaluationCoordinator';
import { buildSmartTaskCycleRecord, type SmartTaskCycleRecord } from './smartTaskCycleRecord';
import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { getDebugEmitter } from '../../logging/logger';
import { matchesGoalRevision, type StoredObjectiveEntry } from './goalIdentity';
import { planningGoalKey } from './deviceCommitment';
import { resolveModePreparationAdmission } from './modePreparationAdmission';
import { resolveGroupedAdmission } from './groupedAdmission';
import { claimsTemperature, resolveCurrentAuthorityEnd, resolveTemperatureClaimEnd } from './temperatureClaim';
import type { ChargingPhaseEnvelope } from '../../../packages/planner-types/src/chargingPhases';

import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import {
  batteryDischargeExceedsDeadband,
  resolveBatteryDischargePause,
  type TaskIntervalClaim,
} from './batteryDischargePause';

const emitTaskDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

// Ordinary control borrows no authority that could expire during dispatch.
const hasTemporaryAuthority = (decision: DeferredAdmissionDecision): boolean => (
  decision.kind !== 'inactive' && decision.kind !== 'ordinary'
);

const hasAdmittedBooking = (decision: DeferredAdmissionDecision | undefined): boolean => (
  decision?.kind === 'planned' && decision.usesAvailablePower !== true
);

/**
 * The thermostat owner's answer to which setpoint it writes for a goal's
 * temperature on this device's target grid.
 */
export type ResolveGoalSetpointC = (
  direction: ThermalDirection, target: TargetCapabilitySnapshot | null, goal: GoalTemperatureIntent,
) => number;

/** The setpoint the device's task, user goal or mode preparation alike, holds in this interval. */
type TaskTemperatureClaim = TaskIntervalClaim & {
  /** The goal's own target, which the goal revalidates against. */
  targetC: number;
  /** What the thermostat owner writes for it, which the write fence admits. */
  setpointC: number;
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
  temperature?: TaskTemperatureClaim;
};

function cycleFor(cycles: Map<string, DeviceTaskCycle>, deviceId: string): DeviceTaskCycle {
  const existing = cycles.get(deviceId);
  if (existing) return existing;
  const cycle: DeviceTaskCycle = {};
  cycles.set(deviceId, cycle);
  return cycle;
}

function matchesClaimRevision(
  claim: TaskTemperatureClaim, plan: DeferredObjectiveActivePlanV1 | undefined,
): boolean {
  return plan?.latest?.revision === claim.revision && plan?.latest?.revisedAtMs === claim.revisedAtMs
    && plan?.pending === claim.pending;
}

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
    /** A live fence for a queued task setpoint and measured exemptions between builds. */
    private readonly hasTemperatureHold: (deviceId: string) => boolean,
    private readonly resolveGoalSetpointC: ResolveGoalSetpointC,
  ) {}

  public decorate(
    input: DeferredDecorationInput,
    resolveBatteryStrategy: ResolveEvBatteryStrategy,
  ): DeferredDecorationBundle {
    const { devices } = input;
    const served = this.serve(input);
    const { reports, inputs } = served;
    const taskDecisions = this.resolveAdmission(served, input);
    const admitted = withoutTemperatureHolds(taskDecisions, input.temperature.holds);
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
      this.recordTemperatureClaims(decisions, admission.admittedDevices, served, cycles),
    );
    if (inputs) recordBookingRequirements(admission.decisionsByDeviceId, reports, decisions, inputs.envelopes);
    this.cycles = cycles;
    return {
      ...admission,
      evTaskBooking,
      ...(Number.isFinite(authorityValidUntilMs) ? { authorityValidUntilMs } : {}),
    };
  }

  private resolveAdmission({ reports, inputs }: ServedTasks, { devices, temperature }: DeferredDecorationInput) {
    const decisions = new Map<string, DeferredAdmissionDecision>();
    if (!inputs) return decisions;
    const everyday = createEverydayControl(inputs.operatingMode, temperature);
    const byId = new Map(devices.map((device) => [device.id, device]));
    for (const report of reports) {
      const { diagnostic } = report;
      const { evaluation, preparation } = diagnostic;
      const { deviceId } = evaluation;
      const device = byId.get(deviceId);
      if (report.joint) {
        if (device) {
          const suppressed = this.readSuppressedGoalIds(report);
          decisions.set(deviceId, resolveGroupedAdmission(report, device, inputs.nowMs, suppressed, everyday));
        }
        continue;
      }
      if (preparation && !this.source.isCurrentPreparation(preparation)) continue;
      const decision = preparation
        ? resolveModePreparationAdmission(diagnostic, device, inputs.nowMs)
        : resolveTaskAdmission(evaluation, device, everyday);
      if (decision) decisions.set(deviceId, decision);
    }
    return decisions;
  }

  private readSuppressedGoalIds(report: TaskEvaluationReport): ReadonlySet<string> {
    const { deviceId } = report.diagnostic.evaluation;
    return new Set(report.goals.flatMap(({ objective }) => {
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
      const resolved = resolveBatteryDischargePause(
        evaluation, device, decision, this.cycles.get(deviceId)?.batteryPause, planningGoalKey(task),
        homeBatteryDischarging, nowTs,
      );
      if (!resolved) continue;
      const cycle = cycleFor(cycles, deviceId);
      cycle.batteryPause = resolved.claim;
      if (resolved.pause) result.set(deviceId, resolved.pause);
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
      const authorityEnd = resolveCurrentAuthorityEnd(report, nowMs);
      if (hasTemporaryAuthority(decision)) earliest = Math.min(earliest, deadlineAtMs, authorityEnd ?? Infinity);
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

  /**
   * The setpoint PELS writes for the device's task claim now, or `null`. One read
   * for a user goal and a mode preparation: only the goal that claimed it in the
   * last build, still open and unchanged, and its unchanged allocation may
   * authorize it.
   */
  public readTaskTemperatureC(deviceId: string, nowMs: number): number | null {
    const claim = this.cycles.get(deviceId)?.temperature;
    if (!claim || nowMs < claim.startsAtMs || nowMs >= claim.endsAtMs
      || this.hasTemperatureHold(deviceId) || !this.source.getPriceOptimizationEnabled()) return null;
    const goal = this.readDeviceGoals(deviceId, nowMs).find((entry) => planningGoalKey(entry) === claim.taskSignature);
    if (!goal || !claimsTemperature(goal, claim.targetC, nowMs, this.isCurrentPreparation)) return null;
    const plan = this.source.getDeferredObjectiveActivePlans().plansByDeviceId[deviceId];
    return matchesClaimRevision(claim, plan) ? claim.setpointC : null;
  }

  private readonly isCurrentPreparation = (origin: DeferredObjectivePreparationOrigin): boolean => (
    this.source.isCurrentPreparation(origin)
  );

  /** The device's live goals: its user goal and the preparations open on it. */
  private readDeviceGoals(deviceId: string, nowMs: number): readonly StoredObjectiveEntry[] {
    const user = this.getDeferredObjectiveSettings()?.objectivesByDeviceId[deviceId];
    const preparations = this.source.readPreparationGoals(nowMs)?.get(deviceId) ?? [];
    return user ? [user, ...preparations] : preparations;
  }

  /**
   * Records the setpoint admission hands the thermostat owner as the task's
   * temperature: a claimed preparation target, or a task's floor on a planned or
   * idle decision. A decision without one (waiting for a first plan, a paused
   * preparation) leaves the setpoint to the mode target and records nothing. The
   * claim is signed with the stored goal, as the read signs it: price-only
   * planning strips rescue grants from the user goal it evaluates.
   */
  private recordTemperatureClaims(
    decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
    admittedDevices: readonly PlanInputDevice[],
    { reports, inputs, roster }: ServedTasks,
    cycles: Map<string, DeviceTaskCycle>,
  ): number {
    if (!inputs) return Infinity;
    let earliest = Infinity;
    const { activePlans, nowMs } = inputs;
    const byId = new Map(admittedDevices.map((device) => [device.id, device]));
    for (const report of reports) {
      const { deviceId } = report.diagnostic.evaluation;
      const device = byId.get(deviceId);
      const intent = decisions.has(deviceId) ? device?.goalTemperatureIntent : undefined;
      if (!device || !intent) continue;
      const claimEndsAtMs = resolveTemperatureClaimEnd(report, nowMs);
      const goal = report.goals
        .map(({ objective }) => (objective.preparation ? objective : roster.objectivesByDeviceId[deviceId]))
        .find((entry) => entry && claimsTemperature(entry, intent.targetC, nowMs, this.isCurrentPreparation));
      if (!goal || claimEndsAtMs <= nowMs) continue;
      const plan = activePlans.plansByDeviceId[deviceId];
      const endsAtMs = Math.min(claimEndsAtMs, goal.deadlineAtMs);
      earliest = Math.min(earliest, endsAtMs);
      cycleFor(cycles, deviceId).temperature = {
        taskSignature: planningGoalKey(goal),
        startsAtMs: nowMs,
        endsAtMs,
        targetC: intent.targetC,
        setpointC: this.resolveGoalSetpointC(
          this.source.getThermalDirection(deviceId), getPrimaryTargetCapability(device.targets), intent,
        ),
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

function cycleRecordFor(
  report: TaskEvaluationReport, decision: DeferredAdmissionDecision,
  previous: SmartTaskCycleRecord | undefined, nowMs: number,
): SmartTaskCycleRecord | undefined {
  const diagnostic = report.joint
    ? report.goals.find(({ objective }) => objective.preparation === undefined)?.diagnostic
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
  const { diagnostic: { evaluation }, joint } = report;
  if (!task || evaluation.planning.kind !== 'allocated' || intervalEnd === undefined) return undefined;

  const action = joint && report.currentAction;
  if (joint && !matchesGoalRevision(task, action?.witness)) return undefined;
  const plannedKWh = action ? action.plannedKWh : evaluation.planning.plan.currentBucket?.plannedUsefulEnergyKWh ?? 0;
  if (plannedKWh <= 0) return undefined;
  const endsAtMs = Math.min(intervalEnd, evaluation.deadlineAtMs);
  const taskSignature = planningGoalKey(task);
  return {
    taskSignature, endsAtMs,
    startsAtMs: held?.taskSignature === taskSignature && held.endsAtMs === endsAtMs ? held.startsAtMs : nowMs,
  };
}

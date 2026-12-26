import type { StoredObjectiveEntry } from './goalIdentity';
import { goalRunFor } from './goalRun';
import { samePreparationOrigin } from './activePlanSignature';
import type { TaskDeviceConstraint, TaskDeliveryControl } from '../../../packages/contracts/src/taskDelivery';
import { reportTaskDeliveryStatus, resolveTaskDeliveryFacts } from './deliveryEvidence';
import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { RecordedDevicePlans } from './deviceCommitment';
import type { ObjectiveDeviceSource } from '../types';
import { getDebugEmitter, isDebugTopicEnabled } from '../../logging/logger';
import type { EnergyTaskDeliveryTracker } from './energyDelivery';
import type { TaskDeliveryIntervals } from './deviceDelivery';
import type { TaskEvaluationReport } from './taskEvaluationReport';
import {
  buildDeferredObjectiveTaskResults,
  type TaskEvaluationSource,
} from './taskEvaluationCoordinator';
import { emitDeferredObjectiveDiagnostics, type DeferredObjectiveAnnounce } from './diagnosticAnnounce';
import { reportTaskCompletionDiagnostic } from './completionDiagnostic';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import {
  emitDeferredObjectiveLifecycleTransitions,
} from './statusTransitions';
import type { DeferredObjectiveHoursRemainingBus } from './hoursRemainingBus';
import type { DeferredObjectiveHoursRemainingTracker } from './hoursRemainingCrossings';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { captureTaskInputs, observeTaskEvaluationSnapshot } from './taskEvaluationSnapshot';
import type { TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { TaskPlanningTurns } from './taskPlanningTurns';
import { isDeferredObjectiveExpired } from './diagnosticTypes';

const emitObjectiveDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

function recordGoalCompletion(
  reports: readonly TaskEvaluationReport[], settings: DeferredObjectiveRoster,
  preparationGoals: TaskEvaluationSnapshot['preparationGoals'],
): DeferredObjectiveDiagnostic[] {
  const record = (diagnostic: DeferredObjectiveDiagnostic): DeferredObjectiveDiagnostic => {
    const report = reportTaskCompletionDiagnostic(diagnostic);
    const entry = diagnostic.preparation
      ? preparationGoals?.get(diagnostic.deviceId)?.find(({ preparation }) => (
        samePreparationOrigin(preparation, diagnostic.preparation)
      ))
      : settings.objectivesByDeviceId[diagnostic.deviceId];
    const run = entry && goalRunFor(entry);
    return run ? { ...report, run } : report;
  };
  return reports.flatMap((report) => (
    report.goals.map((goal) => record(goal.diagnostic))
  ));
}

/**
 * Clock-driven smart-task lifecycle emission.
 *
 * This is the EMISSION half of the deferred-objective (smart-task) lifecycle —
 * the time-based facts that feed the UI and Flow cards (status transitions,
 * hours-remaining crossings, ended/deadline-passed events) and the
 * plan-history/active-plan recorders. None of it is consumed by the planner.
 *
 * It used to run inside `planBuilder` on the power-driven plan cycle, so in
 * `power_source = flow` mode (where plan cycles can be hours apart) deadline /
 * ended / hours-remaining transitions lagged until the next power event. This
 * emitter runs the same evaluation on the smart-task **clock** instead
 * (`startDeferredObjectiveLifecycleClock`), so the lifecycle advances on time.
 *
 * The planner still computes its own evaluation per plan cycle for the
 * *decoration* (admission / target overrides) it applies to `PlanInputDevice`s
 * — that stays synchronous with planning. This emitter therefore owns its own
 * evaluation snapshot; only this side allocates (one queued task per tick), feeds
 * the UI and writes persisted records. Decoration serves those commitments.
 *
 * "Owns its own evaluation" means the CLOCK and the resulting diagnostics, not
 * the device set: `getDevices` is still wired to `getPlanDevices()`, so the
 * device list is the planner's. That is correct rather than provisional —
 * the device's `managed` flag is both the plan-list filter and the smart-task
 * eligibility gate (`isRuntimePlannedDevice`, enforced at task creation in
 * `setup/appSmartTaskApi.ts`), so the two sets are the same set by definition.
 * What this layer must NOT do is read raw observed fields off those devices:
 * the producer resolves them and strips the originals, and a stripped optional
 * field arrives as `undefined` without failing to compile. See the warning on
 * `ObjectiveDeviceInput` in `lib/objectives/types.ts`.
 *
 * See notes/state-management/deferred-objective-lifecycle-carveout.md.
 */
export type DeferredObjectiveLifecycleEmitterDeps = {
  // The home's evaluation source. Its device-exclusion resolver gives THIS
  // lane's diagnostics the dedicated unknown code for a device out
  // of the main planning lane, and keeps an excluded task out of the
  // priority-allocation roster so it cannot shrink the runnable tasks' shares.
  source: TaskEvaluationSource;
  reconcileModePreparation?: (nowMs: number) => boolean;
  getDeferredObjectiveSettings: () => DeferredObjectiveRoster | undefined;
  /** Live device inputs (the same source the plan loop reads via getPlanDevices). */
  getDevices: () => ObjectiveDeviceSource[];
  // The budget overlay; the allocation horizon's prices come from the source.
  getDailyBudgetSnapshot: () => DailyBudgetUiPayload | null;
  deferredObjectiveHoursRemainingBus: DeferredObjectiveHoursRemainingBus;
  deferredObjectiveHoursRemainingTracker: DeferredObjectiveHoursRemainingTracker;
  /** Releases executor-owned fallback suppression when this task no longer owns it. */
  onFallbackInactive?: (deviceId: string) => void;
  /**
   * Fired once a task's deadline has passed. App-wired (the emitter cannot import
   * `lib/device`/`lib/executor`), it owns BOTH ends of "ending" a task: it returns
   * the cap-off device the task was driving to its configured fallback posture
   * through the executor-owned fallback port (closing the `power_source = flow` gap where the
   * next plan cycle — which used to emit the terminal `shed_release` — can be
   * hours away), AND it disarms the task. The disarm is gated on the release being
   * settled (device observed in the shed posture) or a grace window, so the
   * diagnostic survives across ticks and the release re-fires until the device
   * confirms off — never a single shot a transient `unknown` observation can miss.
   */
  onDeadlineReached?: (
    deviceId: string,
    expected: StoredObjectiveEntry,
    nowMs: number,
  ) => void;
  observeDeferredObjectivePlanHistory: (
    diagnostics: DeferredObjectiveDiagnostic[],
    nowMs: number,
    activePlans: RecordedDevicePlans,
    intervals: TaskDeliveryIntervals,
  ) => void;
  /**
   * Active-plan commitment RECORD. Settles replan revisions on the clock — the
   * recorder gates them to once per hour at the `:58` mark (a first revision is
   * immediate). The planner reads the commitment on each power cycle. The clock drives the write,
   * so it can never be starved by power-reading timing. See
   * `notes/state-management/deferred-objective-lifecycle-carveout.md`.
   */
  observeDeferredObjectiveActivePlans: (
    diagnostics: DeferredObjectiveDiagnostic[],
    nowMs: number,
    userDiagnostics: DeferredObjectiveDiagnostic[],
  ) => void;
  // Counts the energy fed under each energy task. This clock is its only
  // booking clock: the tick books the draw before it builds the diagnostics, so
  // an energy task's progress is current as of this tick.
  energyDelivery: EnergyTaskDeliveryTracker;
  getDeliveryControl(deviceId: string): TaskDeliveryControl;
  getDeviceConstraint(deviceId: string): TaskDeviceConstraint;
  isLiveMeasuredDraw(deviceId: string): boolean;
};

export class DeferredObjectiveLifecycleEmitter {
  private readonly planningTurns = new TaskPlanningTurns();
  private lifecycleDeviceIds: ReadonlySet<string> = new Set();

  // objectiveId -> the state already announced for it, so an unchanged task
  // states itself on its heartbeat instead of every 30 s tick. Rebuilt each
  // emission from the live diagnostics, so it cannot retain a dead objective.
  private announced: ReadonlyMap<string, DeferredObjectiveAnnounce> = new Map();

  constructor(private readonly deps: DeferredObjectiveLifecycleEmitterDeps) {}

  /** Evaluate the lifecycle at `nowMs` and emit/observe its facts. Pure side-effects. */
  tick(nowMs: number): boolean {
    const preparationChanged = this.deps.reconcileModePreparation?.(nowMs) ?? false;
    const settings = this.deps.getDeferredObjectiveSettings();
    if (!settings) {
      this.deps.energyDelivery.deviceDelivery.clearCoverage();
      return preparationChanged;
    }

    // The snapshot reads the active-plan recorder ONCE per tick; its
    // `activePlans` serves the diagnostics build and the plan-history observe.
    // NOTE: the active-plan WRITE below mutates the recorder later in this same
    // tick, so the snapshot forwarded to plan-history is the PRE-write state —
    // plan-history correlates against the previous tick's commitment (a ≤30 s
    // lag, immaterial for the history record). The read itself is in-memory (no
    // SDK call).
    const { source } = this.deps;
    const operating = source.getOperatingMode();
    if (operating === null) {
      this.deps.energyDelivery.deviceDelivery.clearCoverage();
      // Expiry still observes its grace while mode authority is unavailable.
      // There is no allocation or actuation from guessed mode data.
      this.observeMissedDeadlines(settings, nowMs);
      return preparationChanged;
    }
    const inputs = captureTaskInputs(
      source, nowMs, this.deps.getDevices(), settings,
      operating.mode === 'price_only' ? null : this.deps.getDailyBudgetSnapshot(), operating,
    );
    const snapshot = observeTaskEvaluationSnapshot(source, inputs);
    const intervals = this.deps.energyDelivery.observe(snapshot.devices, settings, nowMs, snapshot.preparationGoals);
    // Reporting projects the evaluator's completion without re-reading evidence.
    const reports = buildDeferredObjectiveTaskResults(
      snapshot, source,
      { kind: 'scheduled', turns: this.planningTurns, needChecks: source.state.currentPeriodNeedChecks },
    );
    let diagnostics = recordGoalCompletion(reports, settings, snapshot.preparationGoals);

    this.observeDeliveryEvidence(diagnostics, nowMs);
    this.deps.energyDelivery.flushEvidenceIfChanged();

    // Plan-history record, using this tick's (pre-write) snapshot.
    this.deps.observeDeferredObjectivePlanHistory(diagnostics, nowMs, snapshot.activePlans, intervals);

    diagnostics = diagnostics.map((diagnostic) => reportTaskDeliveryStatus(
      diagnostic, this.deps.energyDelivery.deliveryEvidence.getDeliveryEvidence,
    ));

    // Active-plan commitment WRITE, on the clock. The recorder gates replan
    // revisions to once per hour at the :58 mark (a first revision is immediate).
    // The planner reads the coordinated commitment every
    // power cycle for its decoration, so the write need not be synchronous with
    // planning — driving it off the reliable 30 s clock means it can never be
    // starved by power-reading timing. Written after the plan-history observe
    // above, which intentionally uses the pre-write snapshot (see note above).
    // See notes/state-management/deferred-objective-lifecycle-carveout.md.
    const byDeviceId = new Map(diagnostics.map((diagnostic) => [diagnostic.deviceId, diagnostic]));
    const userDiagnostics = diagnostics.filter((diagnostic) => !diagnostic.preparation
      && !isDeferredObjectiveExpired(diagnostic, nowMs));
    this.deps.observeDeferredObjectiveActivePlans(reports.map((report) => (
      // A jointly planned device records its device-level projection, which is none of its goal views.
      report.joint ? report.diagnostic : byDeviceId.get(report.diagnostic.deviceId) ?? report.diagnostic
    )), nowMs, userDiagnostics);

    this.lifecycleDeviceIds = emitDeferredObjectiveLifecycleTransitions(
      diagnostics, this.lifecycleDeviceIds, nowMs, {
        onFallbackInactive: this.deps.onFallbackInactive,
        onDeadlineReached: (deviceId, deadlineAtMs, atMs) => {
          // The original roster keeps the revision and the full legacy entry.
          const expected = settings.objectivesByDeviceId[deviceId];
          if (expected?.deadlineAtMs === deadlineAtMs) this.deps.onDeadlineReached?.(deviceId, expected, atMs);
        },
      },
    );
    // A surviving preparation goal can represent the device after its user
    // goal has ended. The user slot still needs its own expiry transition.
    this.observeMissedDeadlines(settings, nowMs, this.lifecycleDeviceIds);

    // Finalization and terminal fallback still observe expired tasks. Their
    // history outcome is authoritative; no live verdict survives the deadline.
    const liveDiagnostics = diagnostics.filter((diagnostic) => !isDeferredObjectiveExpired(diagnostic, nowMs));
    // Reset the announce memory whenever the topic is off, so enabling the
    // debug topic to investigate a task always yields its current state on the
    // next tick instead of silence left over from the last time it was on.
    // Building the payloads is the cost, so the topic gates that too.
    this.announced = isDebugTopicEnabled('deferred_objectives')
      ? emitDeferredObjectiveDiagnostics(liveDiagnostics, nowMs, this.announced, emitObjectiveDebug)
      : new Map();
    this.deps.deferredObjectiveHoursRemainingTracker.observe(
      userDiagnostics,
      nowMs,
      this.deps.deferredObjectiveHoursRemainingBus,
    );
    return diagnostics.length > 0 || preparationChanged;
  }

  private observeMissedDeadlines(
    settings: DeferredObjectiveRoster, nowMs: number, represented?: ReadonlySet<string>,
  ): void {
    for (const [deviceId, entry] of Object.entries(settings.objectivesByDeviceId)) {
      if (entry.enabled && !entry.preparation && nowMs >= entry.deadlineAtMs && !represented?.has(deviceId)) {
        this.deps.onDeadlineReached?.(deviceId, entry, nowMs);
      }
    }
  }

  private observeDeliveryEvidence(diagnostics: readonly DeferredObjectiveDiagnostic[], nowMs: number): void {
    const evidence = this.deps.energyDelivery.deliveryEvidence;
    for (const diagnostic of diagnostics) {
      const { deviceId } = diagnostic;
      evidence.observe(diagnostic, resolveTaskDeliveryFacts(
        diagnostic, this.deps.getDeliveryControl(deviceId), this.deps.isLiveMeasuredDraw(deviceId),
        this.deps.getDeviceConstraint(deviceId), nowMs,
      ), nowMs);
    }
  }
}

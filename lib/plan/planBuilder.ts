/**
 * Plan assembly pipeline. One `buildDevicePlanSnapshot` call turns the live
 * device inputs into a `DevicePlan` through fixed stages: deferred-objective
 * decoration → plan context (the cycle's limits) → measurement → surplus
 * allocation (`planSurplusAbsorb.ts`) → the batteries' holds and surplus
 * charge (`battery/storageRelief.ts`) → shedding selection, a battery ranked
 * among the devices → the battery limits it chose (`battery/storageLimit.ts`)
 * → standing-posture holds → initial device materialization → restore, a
 * battery handed back in priority order → shed-temperature hold → reason
 * normalization → final keep fairness → finalization, followed by
 * overshoot bookkeeping, plan meta, and diagnostics observation. The builder
 * mutates the shared `PlanEngineState` (cooldown clocks, overshoot tracking,
 * shed-decision stamps) but performs no actuation — every device write
 * belongs to the executor.
 *
 * Shed-selection invariant (`lib/plan/shedding/AGENTS.md`): the shed set is
 * fixed once `buildSheddingPlan` returns, plus two post-shedding merges here
 * before materialization — the decoration seam's `forceShedSet` and the solar
 * dump-load hold (`resolveSurplusHold`, `lib/plan/shedding/surplusHold.ts`).
 * Every later stage — materialization,
 * restore, hold, reason normalization — only copies `shedSet` membership into
 * per-device `plannedState`/shed actions, or declines to lift an existing shed;
 * none of them may add a device to the shed set.
 *
 * Boundary (`lib/plan/AGENTS.md`): smart-task-agnostic — objectives reach
 * the builder only through the injected `decorateDeferredObjectives` seam.
 * Capacity-model internals: `docs/technical.md`.
 */
import type CapacityGuard from '../power/capacityGuard';
import { resolvePriceOptimizationConfig } from '../price/priceOptimizer';
import type { PowerTrackerState } from '../power/tracker';
import type { PlanBuilderDeps } from './planBuilderDeps';
import type { DeferredDecorationInput } from '../../packages/planner-types/src/deferredDecoration';
import { resolvePowerCycleReading, type PowerCycleReading } from '../power/powerCycleReading';
import type { DevicePlan, DevicePlanDevice, PlanInputDevice } from './planTypes';
import type { PlanEngineState } from './planState';
import type { CapacityTimedRun } from './capacityTimedRun';
import {
  computeDailyUsageSoftLimit,
  applyCapacityTimedRun,
  resolveTimedRunPower,
  computeDynamicSoftLimit,
  isDailyBudgetBelowPlanningCeiling,
  resolveShortfallThresholdKw,
  computeShortfallThreshold,
} from './planBudget';
import {
  buildPlanContext,
  buildPlanLimits,
  resolvePhysicalPowerLimit,
  type DailySoftLimitResolution,
  type CapacityPlanLimit,
  resolveMeasuredPower,
  type MeasuredPower,
  type PlanContext,
} from './planContext';
import {
  lowestPhaseExportRoomKw, PHASE_POWER_OFF, resolvePhasePower, worstPhaseDeficitKw, type PhasePower,
} from './phase/phasePower';
import { buildSheddingPlan, type SheddingPlan } from './shedding';
import {
  attachStorageDecisions,
  collectAbsentStorageReleases,
  decideStorageRelief,
  resolveStorageSurplusClaimants,
  resolveStorageDischargeW,
  type StorageRelief,
} from './battery/storageRelief';
import {
  resumeStorageAfterLimit, applyStorageLimits, simulateFollowedHolds, withoutStorageWithheld,
} from './battery/storageLimit';
import { buildSheddingDeps, SilentMeterPlanBuilder } from './planBuilderSilentMeter';
import {
  retainSolarWhileDemandSettles,
  resolvePostureExcludeIds,
  runStandingPostureHolds,
  withHeldOffOnRelease,
  type PriceOptDeviceConfig,
} from './planBuilderSurplus';
import { resolveSurplusEligibility, selectSurplusCandidates, type StorageSurplusOffer } from './planSurplusAbsorb';
import { sumBudgetExemptProjectedUsageKw, toMeteredUsageDevices } from './planUsage';
import { PlanMaterializationStages } from './planBuilderMaterialization';
import type { RestorePlanResult } from './restore';
import { trackPlanStage, trackPlanStageAsync } from './planStageTiming';
import type { DailyBudgetUiPayload } from '../dailyBudget/dailyBudgetTypes';
import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import { resolveDailySoftLimitBucket } from './planDailyBudgetWindow';
import { recordCleanWholeHomeSample } from './admission';
import { requireLatchedMeterReading } from '../power/lastTotalPower';
import type { SoftOvershootDecision } from './planOvershoot';
import { OvershootTracker } from './planBuilderOvershoot';
import { buildPlanMeta, type PlanMetaCycleFacts } from './planBuilderMeta';
import {
  ChargingInstallationPlan, attachDeferredReleaseIntents, holdScheduledDischargeDuringEvCharging,
} from './planBuilderDecoration';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import type { HeldPowerLimitSettings } from '../power/heldCapacityLimit';

export type { PlanBuilderDeps } from './planBuilderDeps';
/** A battery's surplus offer moves the `storage_relief_state` log only by a step this large, W. */
const STORAGE_LOG_OFFER_STEP_W = 500;

export class PlanBuilder {
  private readonly overshootTracker: OvershootTracker;

  // Post-shedding pipeline stages (`planBuilderMaterialization.ts`): initial
  // materialization → restore → hold → reason normalization → finalization,
  // plus the headroom-card sync and the diagnostics observation.
  private readonly stages: PlanMaterializationStages;

  /** The unmeasured path — see `planBuilderSilentMeter.ts`. */
  private readonly silentMeter: SilentMeterPlanBuilder;

  /** The batteries' holds as last logged (`storage_relief_state`), so the log speaks on change. */
  private lastStorageStateKey = '';

  constructor(private deps: PlanBuilderDeps, private state: PlanEngineState) {
    this.overshootTracker = new OvershootTracker(state, deps);
    this.stages = new PlanMaterializationStages(deps, state);
    this.silentMeter = new SilentMeterPlanBuilder(deps, state, this.stages);
  }

  private get capacityGuard(): CapacityGuard { return this.deps.capacityGuard; }
  /**
   * The live settings. A build reads this ONCE (`buildPlanSnapshotWithTimings`)
   * and hands that one object to every stage, so no stage of a cycle can answer
   * to a different Capacity limit or grid limit than another. A read outside a
   * build takes its own snapshot the same way.
   */
  private get capacitySettings(): HeldPowerLimitSettings { return this.deps.getCapacitySettings(); }

  private get priceOptimizationSettings(): Record<string, PriceOptDeviceConfig> {
    return this.deps.getPriceOptimizationSettings();
  }

  private get powerTracker(): PowerTrackerState {
    return this.deps.getPowerTracker();
  }

  /**
   * The tracker the period's pace is read from. In capacity simulation it is
   * the measured one less the energy the simulated decisions would have kept
   * off the meter (`simulatedPeriodEnergy.ts`), so a simulated period paces as
   * live control's would. The reading, its freshness and every displayed figure
   * stay on the measured tracker.
   */
  private getPacingTracker(dryRun = this.deps.getCapacityDryRun()): PowerTrackerState {
    return dryRun
      ? this.state.simulatedPeriodEnergy.planningView(this.powerTracker)
      : this.powerTracker;
  }

  // Resolve owner inputs once before decoration; objective evaluation shares the phase owner's
  // permitted envelopes, while the execution hold gate reads the admitted task authority.
  private prepareDevicePlanningInputs(input: DeferredDecorationInput): ChargingInstallationPlan {
    this.state.beginChargingPhaseCycle(this.deps.getChargingPhasePlanningRead(input.nowTs));
    const decoration = trackPlanStage('plan_deferred_objective_observe_ms', () => (
      this.deps.decorateDeferredObjectives(input)
    ));
    this.state.chargingPhaseCycle.setRequirements(decoration.chargingPhaseRequirements);
    this.state.externalOffHoldLiftedIds = decoration.externalOffHoldLiftedDeviceIds;
    return new ChargingInstallationPlan(decoration);
  }

  private readDecorationInput(devices: PlanInputDevice[], nowTs: number): DeferredDecorationInput {
    return {
      devices, nowTs, dailyBudgetSnapshot: this.deps.getDailyBudgetSnapshot(),
      storageDischargeObservations: this.deps.getStorageDischargeObservations(),
    };
  }

  /**
   * The physical limit as a plain read: the lower of the capacity pace — the
   * same number `stampCapacityPace` returns, override precedence included — and
   * the grid import target (`resolvePhysicalPowerLimit`), `null` with both off.
   * No write. (`computeCapacityPace` is the capacity axis alone.)
   *
   * Every caller outside the plan build gets this one. A periodic status log, a
   * Flow condition asking "is there available power", the rebuild scheduler's
   * threshold input and the shortfall log line all ask what the limit *is*; none
   * of them is deciding a plan, so none of them may leave a stamp behind.
   *
   * The window this closes is narrow but real. Most of a build is one turn of
   * the event loop, so nothing can get between the stamp and the reads — but the
   * guard's shortfall path awaits a settings write (`ShortfallExecutor`), and
   * that await sits between the shed decision (`buildSheddingPlan` reads
   * `hourlyBudgetExhausted` before `reportShortfallToGuard`) and the reason and meta
   * passes that label it (`planBuilderMaterialization`, `buildPlanMeta`, both
   * after). While this method also wrote, a caller firing in that window across
   * a capacity-period boundary re-stamped the flag, and the plan explained itself
   * against a period its own decision never saw.
   */
  public computePhysicalPowerLimit(): number | null {
    const settings = this.capacitySettings;
    return resolvePhysicalPowerLimit(settings, this.readCapacityPace(settings, Date.now()));
  }

  /** Capacity-only diagnostic axis; grid import must not be labelled as period pace. */
  public computeCapacityPace(): number | null {
    return this.readCapacityPace(this.capacitySettings, Date.now());
  }

  /** The capacity pace as a plain read: `null` when Capacity limit is off, and no write. */
  private readCapacityPace(settings: PowerLimitSettings, nowTs: number): number | null {
    return settings.capacityEnabled ? this.resolveCapacityPace(settings, this.getPacingTracker(), nowTs).paceKw : null;
  }

  /**
   * The build's call: the same resolution, plus the two `PlanEngineState` fields
   * the rest of this cycle reads off it. The one writer of both — keep it that
   * way, so "what capacity period is it" is answered once per plan rather than by whoever
   * last asked for the number.
   *
   * Both are facts about the period, stamped whether or not Capacity limit is
   * on: period tracking continues when it is off. Only the returned pace says
   * whether the capacity axis is in force — `null` with Capacity limit off — and
   * every decision gates on that (`PlanEngineState.capacityPeriodSpentFor`,
   * `PacingGrace`), never on a fact forced to a stand-in.
   */
  private stampCapacityPace(settings: PowerLimitSettings, tracker: PowerTrackerState, nowTs: number): number | null {
    const resolved = this.resolveCapacityPace(settings, tracker, nowTs);
    this.state.hourlyRemainingKWh = resolved.remainingKWh;
    this.state.hourlyBudgetExhausted = resolved.hourlyBudgetExhausted;
    return settings.capacityEnabled ? resolved.paceKw : null;
  }

  private resolveCapacityPace(settings: PowerLimitSettings, tracker: PowerTrackerState, nowTs: number): {
    paceKw: number;
    remainingKWh: number;
    hourlyBudgetExhausted: boolean;
  } {
    const drainStart = this.state.capacityDrainStart.startFor(settings, tracker, nowTs);
    const result = computeDynamicSoftLimit(settings, tracker, nowTs, drainStart);
    return {
      paceKw: result.allowedKw,
      remainingKWh: result.remainingKWh,
      hourlyBudgetExhausted: result.hourlyBudgetExhausted,
    };
  }

  /**
   * The shortfall threshold for panic mode, as a read outside a build: `null`
   * when Capacity limit is off (`resolveShortfallThresholdKw`, its one owner).
   * Shortfall should only trigger when projected selected-period usage would breach the hard cap
   * and no devices are left to shed.
   */
  /** How far the worst phase is over its share of the main fuse, kW; zero with none over or no protection on. */
  public computePhaseDeficitKw(netKw: number): number {
    return worstPhaseDeficitKw(this.computePhasePower(netKw));
  }

  /** Each phase against the fuse, outside a build. */
  public computePhasePower(netKw: number): PhasePower {
    const fuse = this.deps.getMainFuse();
    if (fuse.kind === 'off') return PHASE_POWER_OFF;
    return resolvePhasePower(fuse, this.capacityGuard.phaseReadings.current(), netKw);
  }

  public computeShortfallThreshold(): number | null {
    return resolveShortfallThresholdKw(this.capacitySettings, this.getPacingTracker(), Date.now());
  }

  /**
   * The capacity axis this build decides against, resolved first and from the
   * settings the build read once: the stamped pace (`stampCapacityPace`) and
   * the shortfall threshold, together in the enabled capacity axis.
   * Capacity limit off has neither.
   *
   * Capacity limit off also cancels any incident it left open, before anything
   * in the build reads the guard. With builds serialized (`PlanService`) this
   * is what lets the build's own readers — `buildSheddingPlan`'s
   * `guardInShortfall` and the meta's `capacityShortfall` — read
   * `isInShortfall()` as it stands: an incident opens only through
   * `recordPlanVerdict`, whose one caller (`reportShortfallToGuard`) asks
   * nothing without a shortfall threshold, and there is none this build.
   */
  private async resolveCapacityCycle(
    settings: PowerLimitSettings,
    nowTs: number,
  ): Promise<CapacityPlanLimit> {
    const dryRun = this.deps.getCapacityDryRun();
    this.accrueSimulatedPeriodEnergy(dryRun);
    const tracker = this.getPacingTracker(dryRun);
    const paceKw = this.stampCapacityPace(settings, tracker, nowTs);
    if (paceKw === null) {
      await this.capacityGuard.recordCapacityDisabled();
      return { kind: 'off' };
    }
    return {
      kind: 'on', paceKw, shortfallThresholdKw: computeShortfallThreshold(settings, tracker, nowTs),
    };
  }

  private resolveCapacityTimedRun(
    capacity: CapacityPlanLimit,
    settings: PowerLimitSettings,
    reading: PowerCycleReading,
    decoration: DeferredDecorationBundle,
    nowMs: number,
  ): { limit: CapacityPlanLimit; run: CapacityTimedRun } {
    const { actuation, shedDecisions } = this.state;
    const power = resolveTimedRunPower(
      reading, this.powerTracker, actuation, this.deps, decoration.admittedDevices, nowMs,
    );
    return applyCapacityTimedRun(
      capacity, settings, this.powerTracker, power, decoration, shedDecisions.lastPlannedShedIds, nowMs,
    );
  }

  public async buildDevicePlanSnapshot(devices: PlanInputDevice[]): Promise<DevicePlan> {
    return trackPlanStageAsync('plan_build_ms', async () => {
      const { plan, run } = await this.buildPlanSnapshotWithTimings(devices);
      this.state.capacityTimedRunLog.record(run, plan.devices);
      return plan;
    });
  }

  private async buildPlanSnapshotWithTimings(
    devices: PlanInputDevice[],
  ): Promise<{ plan: DevicePlan; run: CapacityTimedRun }> {
    const nowTs = Date.now();
    // Read ONCE. The limits, the shortfall threshold, the silent-meter pass, the
    // overshoot log and the meta all answer to this one object, so a settings
    // write landing mid-build cannot split the cycle across two postures.
    const settings = this.capacitySettings;
    const capacity = await this.resolveCapacityCycle(settings, nowTs);
    // Evaluate deferred objectives at the planner boundary and translate active objectives
    // into a plain managed-device shape: a device PELS has no standing authority over
    // gains `commandAuthority` for the cycle (so it participates in shed/restore) without
    // its owner settings being touched, and idle hours seed the shedding shed-set.
    // Cap on/off only decides whether the planner cares about the device this cycle; once
    // admitted, the shedding and restore lanes act on the device with their normal logic and
    // produce their normal reasons.
    // Hand the device list to the smart-task controller for decoration. The
    // controller evaluates objectives and applies admission / target-overrides /
    // release-intents, returning a smart-task-agnostic bundle. It only READS the
    // committed plan here; the active-plan RECORD (revisions) is written on the
    // lifecycle clock, not on this plan cycle. A home with no smart tasks binds
    // `decorateWithoutDeferredObjectives`, so the identity case arrives through
    // the seam like any other answer.
    const input = this.readDecorationInput(devices, nowTs);
    const installations = this.prepareDevicePlanningInputs(input);
    const decoration = installations.forCapacity();

    // One reading per build, resolved by `lib/power` — pure: the silence
    // policy (block + one shed pass) lives in the wiring's composed gate and
    // `lib/power/meterSilence.ts`, never in a planner-held state machine.
    const reading = resolvePowerCycleReading({
      powerTracker: this.powerTracker,
      nowMs: nowTs,
      phaseReading: this.capacityGuard.phaseReadings.current(),
    });
    const { context, run } = trackPlanStage('plan_context_ms', () => {
      const timedRun = this.resolveCapacityTimedRun(capacity, settings, reading, decoration, nowTs);
      const cycleContext = buildPlanContext(
        holdScheduledDischargeDuringEvCharging(decoration, reading, devices, this.state, nowTs),
        settings,
        this.getPacingTracker(),
        // Every stage reads the capacity axis with the timed-run allowance.
        buildPlanLimits(
          settings, timedRun.limit,
          this.computeDailySoftLimit(input.dailyBudgetSnapshot, installations.usageDevices, nowTs),
        ),
        // After the decoration, which is what stamps a smart task's deadline floor.
        this.deps.resolveTemperatureSetpoints(decoration.admittedDevices),
        nowTs,
      );
      return { context: cycleContext, run: timedRun.run };
    });
    // THE seam. The ordinary pipeline below is entered only with a measurement,
    // so nothing inside it asks whether power was measured; the one unmeasured
    // build — the silent-meter fail-closed pass — takes its directive here and
    // never constructs a `MeasuredPower` (owner ruling 2026-09-02).
    if (!reading.isMeasured) {
      return { plan: installations.withSwitches(this.silentMeter.build(
        context, reading, decoration, settings, input.dailyBudgetSnapshot, nowTs,
      )), run };
    }
    // The first measured build inside this hour's drain keeps what the house
    // drew as the level the drain falls from (`CapacityDrainStart`). Before
    // that, this build's pace already started from the same draw.
    this.state.capacityDrainStart.record(
      settings, this.getPacingTracker(), nowTs, this.resolvePacingDrawKw(reading.totalKw),
    );
    const power = resolveMeasuredPower(reading, context, installations.usageDevices, this.deps.getMainFuse());
    // Smart-task precedence for the standing postures, shared by the
    // allocator and the hold so the two can never disagree.
    const postureExcludeIds = resolvePostureExcludeIds(decoration, decoration.admittedDevices);
    const surplusOffers = this.allocateSurplus(
      context, power, postureExcludeIds, nowTs, input.storageDischargeObservations,
    );
    // Restore and admission never spend the discharge PELS holds, nor a charge
    // increase not measured yet (`admissionPower`): the battery protects what
    // is running, it does not make room for more.
    const {
      sheddingPlan, overshootDecision, storageRelief: limitedStorage, admissionPower,
    } = await this.decideShedding(context, power, surplusOffers, settings);
    // The "Run on solar surplus" dump-load hold + the post-shedding hold
    // merges; returns the dump-load reason map for reason normalization.
    const postureHolds = trackPlanStage('plan_posture_holds_ms', () => runStandingPostureHolds(
      this.state,
      sheddingPlan,
      decoration,
      postureExcludeIds,
      (deviceId) => this.priceOptimizationSettings[deviceId],
      this.deps.leaveOffOnRelease,
      this.deps.pendingBinaryCommandStore,
    ));
    // A hold the posture pass just recorded is part of this build's input from
    // here on, exactly as the producer will report it next build: without it
    // the restore lane below would resume the device the hold exists to keep off.
    const heldContext = withHeldOffOnRelease(context, postureHolds.heldOffOnReleaseIds);

    const restoreResult = this.stages.applyRestorePlan(
      this.stages.buildPlanDevices(heldContext, sheddingPlan),
      heldContext, admissionPower, sheddingPlan, limitedStorage.levers,
    );
    const storageRelief = this.handBackStorage(
      limitedStorage, restoreResult, power, surplusOffers, heldContext.devices, nowTs,
    );
    this.auditShedRelief(heldContext, power, restoreResult);

    const holdResult = this.stages.applyHoldPlan(
      restoreResult,
      sheddingPlan,
      heldContext.temperatureSetpoints,
    );
    const reasoned = this.stages.normalizeReasons(
      heldContext, admissionPower, restoreResult, sheddingPlan, {
        deferredHoldCauseByDeviceId: decoration.deferredHoldCauseByDeviceId,
        postureHoldReasonById: postureHolds.reasonById,
      }, holdResult,
    );
    const planDevices = attachDeferredReleaseIntents(
      reasoned.planDevices, decoration.deferredReleaseIntentByDeviceId, true, this.deps.getShedBehavior,
    );
    const decidedDevices = attachStorageDecisions(
      this.stages.finalizePlan(planDevices, heldContext.temperatureSetpoints, nowTs).planDevices, storageRelief,
    );
    this.recordPlannedShed(decidedDevices, decoration, storageRelief, heldContext.devices);
    const metaFacts: PlanMetaCycleFacts = {
      context: heldContext,
      reading,
      planDevices: decidedDevices,
      dailyBudgetSnapshot: input.dailyBudgetSnapshot,
      powerTracker: this.powerTracker,
      capacityGuard: this.capacityGuard,
      capacityLimitKw: settings.limitKw,
      hardCapSource: settings.hardCapSource,
      configuredHardCapLimitKw: settings.configuredLimitKw,
      hourlyBudgetExhausted: this.state.capacityPeriodSpentFor(heldContext),
      unrelievedPhase: sheddingPlan.unrelievedPhase,
      exportPhase: sheddingPlan.exportPhase,
      simulatedReliefKw: this.deps.getCapacityDryRun() ? this.state.simulatedPeriodEnergy.heldReliefKw() : null,
    };
    trackPlanStage('plan_overshoot_ms', () => this.overshootTracker.updateOvershootState(
      metaFacts, power, overshootDecision, nowTs,
    ));

    const meta = trackPlanStage('plan_meta_ms', () => buildPlanMeta(metaFacts, power));
    this.stages.observeDiagnostics(
      heldContext, power, decidedDevices, restoreResult,
      isDailyBudgetBelowPlanningCeiling(input.dailyBudgetSnapshot, settings),
      decoration.drivingDeviceIds,
      reasoned.budgetHeldDeviceIds,
    );
    return {
      plan: installations.withSwitches({
        meta, devices: decidedDevices,
        ...(decoration.bookedEvTask ? { activeEvTask: true as const } : {}),
        ...(restoreResult.lastResortPriorityHold !== null ? { ordinaryStartsHeld: true as const } : {}),
        inverterDecisions: this.decideInverters(
          power, sheddingPlan, decidedDevices, restoreResult, storageRelief, nowTs,
        ),
        chargingPhaseDecisions: this.state.chargingPhaseCycle.finish(decidedDevices, sheddingPlan.shedSet),
        storageReleases: collectAbsentStorageReleases(decidedDevices, storageRelief),
      }),
      run,
    };
  }

  private decideInverters(
    power: MeasuredPower,
    sheddingPlan: SheddingPlan,
    decidedDevices: DevicePlan['devices'],
    restoreResult: RestorePlanResult,
    storageRelief: StorageRelief,
    nowTs: number,
  ): DevicePlan['inverterDecisions'] {
    const excessKw = sheddingPlan.phaseExportExcessKw;
    const roomKw = lowestPhaseExportRoomKw(power.phase);
    return retainSolarWhileDemandSettles(
      this.deps.inverterCurtailment.decide(
        power.drawKw * 1000, nowTs, excessKw * 1000, roomKw === null ? null : roomKw * 1000,
      ),
      this.state, decidedDevices, restoreResult.restoredThisCycle, storageRelief, excessKw,
    );
  }

  /**
   * The priority-greedy surplus allocator, between measurement and storage
   * relief: eligibility exists as the shed set is assembled, and each home
   * battery is offered what the consumers ranked above it left (surplus by
   * priority; a battery last is devices, then the battery, then export). The
   * batteries are resolved here, so the allocator reads no battery: under
   * capacity simulation no battery is claimable, so they carry only their
   * discharge.
   */
  private allocateSurplus(
    context: PlanContext,
    power: MeasuredPower,
    excludeIds: ReadonlySet<string>,
    nowTs: number,
    storageDischargeObservations: DeferredDecorationInput['storageDischargeObservations'],
  ): ReadonlyMap<string, StorageSurplusOffer> {
    const storage = {
      claimants: resolveStorageSurplusClaimants(
        context.devices, this.state.storageLeverByDevice, power.drawKw * 1000, nowTs,
      ),
      ...(power.headroom.kind === 'on' ? { headroomW: Math.max(0, power.headroom.kw * 1000) } : {}),
      dischargeW: resolveStorageDischargeW(storageDischargeObservations, this.state.storageLeverByDevice),
    };
    return trackPlanStage('plan_surplus_eligibility_ms', () => resolveSurplusEligibility(
      selectSurplusCandidates(
        context.devices, this.state,
        (deviceId) => resolvePriceOptimizationConfig(this.priceOptimizationSettings, deviceId), excludeIds,
      ),
      this.state,
      // Producer-resolved: the signed net is always a number (the carried reading).
      power.drawKw,
      this.deps.getInferredSurplusKw(),
      storage,
      nowTs,
      power.phase,
    ));
  }

  private async decideShedding(
    planned: PlanContext,
    power: MeasuredPower,
    surplusOffers: ReadonlyMap<string, StorageSurplusOffer>,
    settings: PowerLimitSettings,
  ): Promise<{
    sheddingPlan: SheddingPlan;
    overshootDecision: SoftOvershootDecision;
    storageRelief: StorageRelief;
    admissionPower: MeasuredPower;
  }> {
    // In simulation a held battery is read as if it followed its hold
    // (`simulateFollowedHolds`); the reading's missing relief is credited.
    const followed = this.deps.getCapacityDryRun()
      ? simulateFollowedHolds(planned.devices, this.state.storageLeverByDevice)
      : { devices: planned.devices, undeliveredW: 0 };
    const context: PlanContext = { ...planned, devices: [...followed.devices] };
    const { nowTs } = context;
    // The batteries' holds as this reading leaves them, and the surplus each
    // battery stores from its offer (`lib/plan/battery/storageRelief.ts`). A held discharge
    // still settling is credited as a decision, not a measurement: shedding and
    // the overshoot grace that gates it count it as their own term, and
    // everything else keeps the measured draw. Whether a battery is limited
    // further is shedding's choice, at its place in the priority order.
    const heldStorage = decideStorageRelief(
      context.devices, power, this.state.storageLeverByDevice, surplusOffers, nowTs, followed.undeliveredW,
    );
    const overshootDecision = this.state.overshoot.decidePacing(
      context, power, settings, heldStorage.shed,
      requireLatchedMeterReading(this.powerTracker),
    );
    // A clean whole-home sample: the house is under its pace, and the hour is
    // not spent (an exhausted hour admits nothing, however the draw reads).
    if ((power.headroom.kind === 'off' || power.headroom.kw >= 0) && !this.state.capacityPeriodSpentFor(context)) {
      this.recordCleanWholeHomeSample(context.devices, this.powerTracker.lastTimestamp);
    }

    // `buildSheddingPlan` takes the WHOLE decision, not just the shed half: the
    // shedding-active latch must stay engaged through a grace window, or every
    // restore lane that defers to it releases the devices already limited
    // (`lib/plan/shedding/AGENTS.md`).
    const sheddingPlan = await trackPlanStageAsync(
      'plan_shedding_ms',
      () => buildSheddingPlan(
        context, power, this.state, buildSheddingDeps(this.deps),
        // Shedding prices a held battery from its hold (`heldStorage.levers`).
        overshootDecision, heldStorage,
      ),
    );
    this.applySheddingOutcome(sheddingPlan);
    // The battery limits shedding chose at their place in the priority order.
    // The restore lane reads the holds next (`storageRelief.levers`), to hand
    // back in that order.
    const storageRelief = applyStorageLimits(heldStorage, sheddingPlan.storageSetpoints, nowTs);

    return {
      sheddingPlan,
      overshootDecision,
      storageRelief,
      admissionPower: withoutStorageWithheld(power, storageRelief, context.devices, followed.undeliveredW),
    };
  }

  /**
   * Release the battery limit holds the restore pass handed back, and keep
   * the holds this build leaves for the next one: the one write of
   * `PlanEngineState.storageLeverByDevice` in a measured build. Every stage
   * before it is handed the holds it reads. The restore clocks are stamped by
   * the executor's storage lane once the owner has actually handed the
   * battery back, as a confirmed load restore is.
   */
  private handBackStorage(
    limitedStorage: StorageRelief,
    restoreResult: RestorePlanResult,
    power: MeasuredPower,
    surplusOffers: ReadonlyMap<string, StorageSurplusOffer>,
    devices: readonly PlanInputDevice[],
    nowTs: number,
  ): StorageRelief {
    const storageRelief = resumeStorageAfterLimit(limitedStorage, restoreResult.storageHandedBack, devices, nowTs);
    this.state.storageLeverByDevice = storageRelief.levers;
    this.logStorageRelief(storageRelief, power, surplusOffers);
    return storageRelief;
  }

  /**
   * Why a deficit was or was not shed, and why a battery charges, from the
   * logs alone: the credit or hand-back debit shedding counted whenever it
   * moved the measured deficit, and each battery's hold whenever it changes,
   * with the surplus offer a charge came from.
   */
  private logStorageRelief(
    relief: StorageRelief,
    power: MeasuredPower,
    surplusOffers: ReadonlyMap<string, StorageSurplusOffer>,
  ): void {
    const { netCreditKw } = relief.shed;
    if (power.headroom.kind === 'on' && netCreditKw !== 0 && (power.headroom.kw < 0 || netCreditKw < 0)) {
      this.deps.structuredLog.info({
        event: 'storage_relief_shed_term',
        netCreditKw,
        measuredDeficitKw: Math.max(0, -power.headroom.kw),
        neededKw: Math.max(0, -power.headroom.kw - netCreditKw),
        relieving: relief.shed.relieving,
      });
    }
    // Speaks on a changed hold or claim reason, a changed demand above a
    // battery, or an offer that moved by a step of `STORAGE_LOG_OFFER_STEP_W`;
    // never in a home without a battery, and once when the last one leaves the plan.
    const surplusOffersLog = [...surplusOffers].map(([deviceId, offer]) => ({
      deviceId, availableW: Math.round(offer.availableW), demandAbove: offer.demandAbove,
    }));
    const stateKey = relief.batteries.length === 0 ? '' : JSON.stringify({
      batteries: relief.batteries.map(({ creditW: _creditW, withheldW: _withheldW, ...battery }) => battery),
      offers: surplusOffersLog.map(({ availableW, ...offer }) => ({
        ...offer, availableStep: Math.round(availableW / STORAGE_LOG_OFFER_STEP_W),
      })),
    });
    if (stateKey === this.lastStorageStateKey) return;
    this.lastStorageStateKey = stateKey;
    this.deps.structuredLog.info({
      event: 'storage_relief_state',
      batteries: relief.batteries,
      // The holds this cycle decided, not what restore withholds
      // (`StorageStateSummary.withheldW`), which still counts a battery's observed
      // discharge until it follows a step down.
      heldDischargeKw: relief.batteries.reduce((totalW, battery) => totalW + Math.max(0, -battery.setpointW), 0) / 1000,
      heldChargeKw: relief.batteries.reduce((totalW, battery) => totalW + Math.max(0, battery.setpointW), 0) / 1000,
      surplusOffers: surplusOffersLog,
    });
  }

  /**
   * The draw the period's pace starts its end-of-hour drain from: the reading,
   * less in simulation what the last plan would already be keeping off it.
   */
  private resolvePacingDrawKw(totalKw: number): number {
    return this.deps.getCapacityDryRun() ? totalKw - this.state.simulatedPeriodEnergy.heldReliefKw() : totalKw;
  }

  /**
   * Which devices this plan holds shed and under which posture (semantics on
   * `ShedDecisions.recordPlannedShed`), and in simulation what holding them
   * would keep off the meter until the next build.
   */
  private recordPlannedShed(
    decidedDevices: DevicePlanDevice[],
    decoration: DeferredDecorationBundle,
    storageRelief: StorageRelief,
    inputs: readonly PlanInputDevice[],
  ): void {
    const simulating = this.deps.getCapacityDryRun();
    this.state.shedDecisions.recordPlannedShed(
      decidedDevices, decoration, this.deps.pendingBinaryCommandStore, !simulating,
    );
    if (simulating) {
      this.state.simulatedPeriodEnergy.hold(decidedDevices, storageRelief, inputs, this.powerTracker);
    }
  }

  /**
   * Simulation counts what its last plan would have kept off the meter since
   * that plan's reading; a build that actuates drops the count.
   */
  private accrueSimulatedPeriodEnergy(dryRun: boolean): void {
    if (dryRun) {
      this.state.simulatedPeriodEnergy.accrue(this.powerTracker);
      return;
    }
    // The batteries' simulated holds were never sent: live control decides
    // them afresh from its first reading, as from a battery's own mode.
    if (this.state.simulatedPeriodEnergy.endSimulation()) this.state.storageLeverByDevice = {};
  }

  private recordCleanWholeHomeSample(devices: PlanInputDevice[], sampleAtMs: number | undefined): void {
    if (sampleAtMs === undefined) return;
    for (const device of devices) {
      recordCleanWholeHomeSample(this.state, device.id, sampleAtMs);
    }
  }

  private computeDailySoftLimit(
    snapshot: DailyBudgetUiPayload | null,
    devices: PlanInputDevice[],
    nowTs: number,
  ): DailySoftLimitResolution | null {
    const bucket = resolveDailySoftLimitBucket(snapshot, this.getPacingTracker(), nowTs);
    if (!bucket) return null;
    // No `?? 0` here any more. The sum used to return `null` when exempt devices
    // existed but none reported power, and defaulting that to 0 shortened the
    // daily threshold by the exempt draw — non-exempt devices were shed for a
    // missing reading rather than for real budget pressure. Every metered plan
    // device carries a resolved draw, and a device without a reading has no
    // power axis to sum, so the unresolved state is gone.
    const projectedExemptKw = Math.max(0, sumBudgetExemptProjectedUsageKw(
      toMeteredUsageDevices(devices),
      (device) => device.control.commandAuthority,
      this.state.shedDecisions.lastPlannedShedIds,
    ));
    const budgetPaceKw = computeDailyUsageSoftLimit(bucket, nowTs);
    // Budget-exempt load should not trigger daily-budget shedding of other devices.
    // Remove exempt energy already metered this hour, then add back the exempt live
    // run rate so the effective daily limit still allows that load to remain on.
    return {
      budgetPaceKw,
      projectedExemptKw,
    };
  }

  /**
   * Credited relief beside the meter, for the logs, and the lone switch-offs to
   * the home meter's witness; a simulated shed sends nothing to show.
   */
  private auditShedRelief(context: PlanContext, power: MeasuredPower, restoreResult: RestorePlanResult): void {
    if (this.deps.getCapacityDryRun()) return;
    const soleSwitchOffs = this.state.shedReliefAudit.observe(
      this.state.shedPlanLatch, context.devices, power.drawKw, restoreResult.restoredThisCycle, context.nowTs,
    );
    for (const fall of soleSwitchOffs) this.deps.soleSwitchOffFalls.recordSoleSwitchOffFall(fall);
  }

  private applySheddingOutcome(sheddingPlan: SheddingPlan): void {
    this.state.applySheddingOutcome(sheddingPlan.outcome, sheddingPlan.recoveredAtMs);
  }

}

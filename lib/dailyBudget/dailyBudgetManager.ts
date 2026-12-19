import { ceilingForBucket, readDayCapacity, type DailyCapacityCeiling } from './dailyBudgetCapacity';
import type { PowerTrackerState } from '../power/tracker';
import { buildDefaultProfile, buildPlan } from './dailyBudgetMath';
import { buildSnapshotAndLogDebug } from './dailyBudgetManagerSnapshot';
import {
  describePlanningCeiling,
  hasPlanningCeilingMoved,
  logDailyBudgetPlanDebug,
  resolveExistingPlanState,
  shouldRebuildDailyBudgetPlan,
} from './dailyBudgetManagerPlan';
import type { BuildPlanResult } from './dailyBudgetPlanCore';
import { buildPriceData, NO_PRICE_DATA, type PriceData } from './dailyBudgetPrices';
import { computeAdjacentDaysSeedSignature } from './dailyBudgetSnapshotState';
import { buildDailyBudgetPreview, buildPreviewDayContext, type DailyBudgetPreview } from './dailyBudgetPreview';
import {
  buildDayContext,
  computeBudgetState,
  computePlanDeviation,
  isDailyBudgetEnabled,
  type DayContext,
} from './dailyBudgetState';
import { buildDailyBudgetHistory } from './dailyBudgetHistory';
import { getDateKeyInTimeZone } from '../../packages/shared-domain/src/utils/dateUtils';
import type {
  DailyBudgetDayPayload,
  DailyBudgetSettings,
  DailyBudgetState,
  DailyBudgetStatePersistReason,
  DailyBudgetUpdate,
} from './dailyBudgetTypes';
import {
  type DailyBudgetUpdateParams,
  type DailyBudgetManagerDeps,
  type DailyBudgetPlanInputs,
  type ExistingPlanState,
  type PlanResult,
} from './dailyBudgetManagerTypes';
import { finalizePreviousDayLearning } from './dailyBudgetLearning';
import { resetDailyBudgetLearningState } from './dailyBudgetLearningReset';
import { ensureObservedHourlyStats, resolveObservedGrossBackgroundKwh } from './dailyBudgetObservedStats';
import { resolveObservedHourlyStats } from './observedHourlyStats';
import {
  ensureDailyBudgetProfile,
  getEffectiveProfileData,
  getProfileSampleCount,
  getProfileSplitSampleCount,
} from './dailyBudgetProfile';
import {
  type ConfidenceCache,
  createConfidenceCache,
  describeClosedDaysHistory,
  resolveConfidence,
} from './dailyBudgetConfidenceCache';
import { resolveDailyBudgetPersistReason } from './dailyBudgetStatePersistence';
import { resolveStoredPlanBreakdown, type StoredPlanBreakdown } from './dailyBudgetStoredPlanBreakdown';
import { buildHouseLoadForecastKWh } from './dailyBudgetPlanCaps';

const DEFAULT_PROFILE = buildDefaultProfile();

export class DailyBudgetManager {
  private state: DailyBudgetState = {};
  private snapshot: DailyBudgetDayPayload | null = null;
  private persistReasons = new Set<DailyBudgetStatePersistReason>();
  private lastPlanRebuildMs = 0;
  /**
   * The price fingerprint the plan was last built on. New prices reshape the
   * remaining hours at the next update rather than waiting for the hour or the
   * interval; a change of price is not a plan-rebuild trigger in its own right
   * (`lib/plan/planRebuildTrigger.ts`), so this is where it takes effect.
   * In memory only: a restart rebuilds the plan anyway.
   */
  private lastPlanPriceSignature: string | null = null;
  /**
   * The planning ceiling the plan was last built on (`describePlanningCeiling`).
   * Toggling a power limit forces a replan, but that replan can read settings
   * that have not caught up yet; comparing on every update replans as soon as the
   * accepted ceiling moves, whoever asked for the update. `null` until a plan is
   * built. In memory only: a restart rebuilds the plan anyway.
   */
  private lastPlanCeilingMark: string | null = null;
  private lastPlanWasTariff = false;
  /** The planning ceiling of the latest update: an input of tomorrow's preview. */
  private planningCeilingMark = '';
  private confidenceCache: ConfidenceCache = createConfidenceCache();
  /** `describeClosedDaysHistory` as of the last update. */
  private closedDaysHistoryMark = '';
  /** Bumped whenever the learned model behind the adjacent-day views changes. */
  private learnedModelRevision = 0;
  /** Tariff background refreshes on first use and each local day while budget enforcement is off. */
  private tariffBackgroundActive = false;
  /**
   * The local day the observed hourly stats were last re-learned from the
   * tracker window. They re-learn once per day and once after boot, so an hour
   * first seen after the first backfill joins the house-load forecast.
   */
  private observedStatsDateKey: string | null = null;

  constructor(private deps: DailyBudgetManagerDeps) { }

  loadState(state: DailyBudgetState | null): void { if (state !== null) this.state = { ...state }; }
  /** See `resolveObservedGrossBackgroundKwh`. */
  observedGrossBackgroundKwh(hourOfDay: number): number | undefined {
    return resolveObservedGrossBackgroundKwh(this.state, hourOfDay);
  }
  /**
   * Pure read: it copies, and never mutates `this.state`. `maybePersistDailyBudgetState`
   * calls this behind a throttle and skips it entirely when the throttle rejects the
   * write, so an export that memoized, bumped a revision, or lazily materialized an
   * array would silently break that skip path.
   */
  exportState(): DailyBudgetState {
    return { ...this.state };
  }
  resetLearning(): void {
    this.state = resetDailyBudgetLearningState(this.state, DEFAULT_PROFILE);
    this.learnedModelRevision += 1;
  }
  /**
   * Changes whenever an input of tomorrow's preview or yesterday's history moves
   * that today's routine update does not otherwise reveal: a past day written
   * after the fact, or a change to the learned model.
   */
  getAdjacentDaysInputsMark(): string {
    return `${this.closedDaysHistoryMark}|${this.learnedModelRevision}|${this.planningCeilingMark}`;
  }
  update(params: DailyBudgetUpdateParams): DailyBudgetUpdate {
    const {
      nowMs = Date.now(),
      timeZone,
      settings,
      powerTracker,
      combinedPrices = null,
      priceOptimizationEnabled,
      planningCeiling,
      refreshConfidence = false,
      includeConfidenceBootstrapDebug = false,
      recomputeFrozenPlan = false,
      persistReason,
    } = params;

    const context = buildDayContext(nowMs, timeZone, powerTracker);
    this.closedDaysHistoryMark = describeClosedDaysHistory(powerTracker, context);
    this.planningCeilingMark = describePlanningCeiling(planningCeiling);
    if (persistReason) this.markDirty(persistReason);
    const profileResult = ensureDailyBudgetProfile(this.state, DEFAULT_PROFILE);
    if (profileResult.changed) this.markDirty('manual');
    this.state = profileResult.state;
    this.refreshObservedBackground(context, params);
    this.closeDayBudget(context);
    this.handleRollover(context, powerTracker);
    const enabled = isDailyBudgetEnabled(settings);
    this.syncEnabledState(enabled);
    this.recordDayBudget(enabled, settings.dailyBudgetKWh);
    const planState = this.preparePlanState(context, enabled, settings.dailyBudgetKWh);
    this.clearFrozenPlanForRecompute(context, enabled, recomputeFrozenPlan);

    // Off, the day carries no prices; on, the plan and the payload read the same ones.
    const priceData = enabled
      ? buildPriceData(context, settings, combinedPrices, priceOptimizationEnabled)
      : NO_PRICE_DATA;
    const plan = this.resolvePlan(context, params, enabled, planState, priceData);
    const budget = { ...computeBudgetState(
      context,
      enabled,
      settings.dailyBudgetKWh,
      plan.plannedKWh,
      getProfileSampleCount(this.state),
      getProfileSplitSampleCount(this.state),
    ) };
    // Bootstrap intervals are debug-only; they ride along whenever the backtest runs.
    const cr = resolveConfidence(
      this.confidenceCache, context, powerTracker, budget.profileBlendConfidence,
      refreshConfidence, includeConfidenceBootstrapDebug,
    );
    budget.confidence = cr.confidence;
    // Freeze/unfreeze follows the controllable budget view rather than raw reported
    // usage so exempt devices can overrun the household budget without reshaping the plan.
    const budgetControlDeviationKWh = computePlanDeviation(
      context,
      enabled,
      plan.plannedKWh,
      settings.dailyBudgetKWh,
      context.budgetControlUsedNowKWh,
    ).deviationKWh;
    this.maybeFreezeFromDeviation(enabled, budgetControlDeviationKWh);
    this.maybeUnfreezeFromDeviation(context, enabled, budgetControlDeviationKWh);
    const snapshot = buildSnapshotAndLogDebug({
      deps: this.deps,
      state: this.state,
      settings,
      enabled,
      plan,
      budget,
      context,
      defaultProfile: DEFAULT_PROFILE,
      confidenceDebug: cr.debug,
      planningCeiling,
      priceOptimizationEnabled,
    });
    this.snapshot = snapshot;
    this.recordRuntimeState(context);
    return { snapshot, persistReason: this.consumePersistReason() };
  }

  /**
   * At the first update of a new day, keeps the budget the closing day ran with
   * (`closedDayBudget`) before the new day records its own. Runs whether or not
   * the budget is on now: the closing day's figure was taken while it was current.
   */
  private closeDayBudget(context: DayContext): void {
    const closingDateKey = this.state.dateKey;
    if (!closingDateKey || closingDateKey === context.dateKey) return;
    const dailyBudgetKWh = this.state.dayBudgetKWh;
    if (dailyBudgetKWh === undefined) delete this.state.closedDayBudget;
    else this.state.closedDayBudget = { dateKey: closingDateKey, dailyBudgetKWh };
    delete this.state.dayBudgetKWh;
    this.markDirty('rollover');
  }

  /** The budget the current day runs with; see `DailyBudgetState.dayBudgetKWh`. */
  private recordDayBudget(enabled: boolean, dailyBudgetKWh: number): void {
    const next = enabled && Number.isFinite(dailyBudgetKWh) && dailyBudgetKWh > 0 ? dailyBudgetKWh : undefined;
    if (this.state.dayBudgetKWh === next) return;
    if (next === undefined) delete this.state.dayBudgetKWh;
    else this.state.dayBudgetKWh = next;
    this.markDirty('runtime');
  }

  /**
   * At the first update of a new day, learns the closed day into the hourly
   * usage profile. Runs whether or not the budget is on: the profile describes
   * the home, not the budget, so a budget turned on later plans from the days
   * already seen. Its inputs (the closed day's marks, which
   * `recordRuntimeState` keeps on every update, and the power tracker's hourly
   * split) are recorded either way. The plan fields it clears belong to the
   * closed day; off, nothing reads them.
   */
  private handleRollover(context: DayContext, powerTracker: PowerTrackerState): void {
    if (!this.state.dateKey || this.state.dateKey === context.dateKey) return;
    const result = finalizePreviousDayLearning({
      state: this.state,
      timeZone: context.timeZone,
      powerTracker,
      previousDateKey: this.state.dateKey,
      previousDayStartUtcMs: this.state.dayStartUtcMs ?? null,
      defaultProfile: DEFAULT_PROFILE,
      nowMs: context.nowMs,
    });
    if (result.logEvent) this.deps.debugStructured(result.logEvent);
    if (result.shouldMarkDirty) this.markDirty('rollover');
    this.state = result.nextState;
    this.learnedModelRevision += 1;
  }

  private syncEnabledState(enabled: boolean): void {
    if (!enabled && this.state.frozen) {
      this.state.frozen = false;
      this.markDirty('frozen');
    }
    if (!enabled) this.clearStoredPlanBreakdown();
  }

  private clearFrozenPlanForRecompute(context: DayContext, enabled: boolean, recomputeFrozenPlan: boolean): void {
    if (!enabled || !recomputeFrozenPlan || !this.state.frozen) return;
    const currentBucketStartUtcMs = context.bucketStartUtcMs[context.currentBucketIndex];
    if (Number.isFinite(currentBucketStartUtcMs)) {
      this.state.lastPlanBucketStartUtcMs = currentBucketStartUtcMs;
    }
    this.state.frozen = false;
    this.markDirty('manual');
    this.deps.debugStructured({ event: 'daily_budget_recompute_requested', reason: 'clearing_frozen_plan' });
  }

  private preparePlanState(context: DayContext, enabled: boolean, dailyBudgetKWh: number): ExistingPlanState {
    const planStateResult = resolveExistingPlanState(this.state, context, enabled, dailyBudgetKWh);
    if (planStateResult.resetPlanState) {
      this.state.frozen = false;
      this.state.lastPlanBucketStartUtcMs = null;
      this.clearStoredPlanBreakdown();
      this.markDirty('plan');
    }
    const planState = planStateResult.planState;
    if (enabled && planState.existingPlan && !this.state.frozen && planState.deviationExisting > 0) {
      this.state.frozen = true;
      this.markDirty('frozen');
      this.deps.debugStructured({ event: 'daily_budget_plan_frozen', deviationKWh: planState.deviationExisting });
    }
    return planState;
  }

  private resolvePlan(
    context: DayContext,
    params: DailyBudgetUpdateParams,
    enabled: boolean,
    planState: ExistingPlanState,
    priceData: PriceData,
  ): PlanResult {
    const { settings } = params;
    const priceSignature = computeAdjacentDaysSeedSignature(context.dateKey, params.combinedPrices ?? null);
    const ceilingMoved = hasPlanningCeilingMoved(this.lastPlanCeilingMark, this.planningCeilingMark);
    const refreshFrozenCapacity = this.shouldRefreshFrozenCapacity(context, params, planState, ceilingMoved);
    const shouldRebuildPlan = shouldRebuildDailyBudgetPlan({
      context,
      enabled,
      planStateMismatch: planState.planStateMismatch,
      forcePlanRebuild: params.forcePlanRebuild,
      recomputeFrozenPlan: params.recomputeFrozenPlan,
      frozen: Boolean(this.state.frozen),
      lastPlanBucketStartUtcMs: this.state.lastPlanBucketStartUtcMs,
      lastUsedNowKWh: this.state.lastUsedNowKWh,
      lastPlanRebuildMs: this.lastPlanRebuildMs,
      pricesChanged: this.lastPlanPriceSignature !== null && priceSignature !== this.lastPlanPriceSignature,
      planningCeilingChanged: ceilingMoved,
      refreshFrozenCapacity,
    });

    if (enabled && shouldRebuildPlan) {
      const rebuilt = this.rebuildPlan(
        context, settings, planState.existingPlan, priceData, params.planningCeiling, refreshFrozenCapacity,
      );
      this.lastPlanWasTariff = params.tariffSelected === true;
      this.lastPlanPriceSignature = priceSignature;
      this.lastPlanCeilingMark = this.planningCeilingMark;
      return { ...rebuilt, priceData };
    }

    const plannedKWh = enabled && this.state.plannedKWh ? this.state.plannedKWh : context.bucketUsage.map(() => 0);
    const storedBreakdown: StoredPlanBreakdown = enabled
      ? this.getStoredPlanBreakdown(plannedKWh.length, context, settings.controlledUsageWeight)
      : { grossBackfilled: false, grossBackfillComplete: false };
    return {
      plannedKWh,
      plannedUncontrolledKWh: storedBreakdown.plannedUncontrolledKWh,
      plannedGrossUncontrolledKWh: enabled
        ? storedBreakdown.plannedGrossUncontrolledKWh
        : buildHouseLoadForecastKWh(
          context, resolveObservedHourlyStats(this.state), Math.max(0, context.currentBucketIndex),
          settings.controlledUsageWeight,
        ),
      plannedControlledKWh: storedBreakdown.plannedControlledKWh,
      priceData,
    };
  }

  private shouldRefreshFrozenCapacity(
    context: DayContext,
    params: DailyBudgetUpdateParams,
    planState: ExistingPlanState,
    ceilingMoved: boolean,
  ): boolean {
    if (!this.state.frozen || (!params.tariffSelected && !this.lastPlanWasTariff)) return false;
    if (ceilingMoved) return true;
    // On restart a frozen plan may predate the restored calendar. Do not
    // carry a future allocation that no longer fits, even without a prior mark.
    return this.lastPlanCeilingMark === null && Boolean(planState.existingPlan?.some((kWh, index) => (
      index > context.currentBucketIndex
      && kWh > (ceilingForBucket(params.planningCeiling, index)?.kw ?? Number.POSITIVE_INFINITY) + 1e-6
    )));
  }

  private rebuildPlan(
    context: DayContext,
    settings: DailyBudgetSettings,
    existingPlan: number[] | null,
    priceData: PriceData,
    planningCeiling: DailyCapacityCeiling,
    lockFrozenCurrent: boolean,
  ): BuildPlanResult {
    const plan = buildPlan(
      context,
      settings,
      getEffectiveProfileData(this.state, settings, DEFAULT_PROFILE),
      resolveObservedHourlyStats(this.state),
      // The stored split, gross line and build hour belong to the plan only while it fits this day.
      existingPlan ? {
        ...this.state,
        plannedKWh: existingPlan,
        lastPlanBucketStartUtcMs: lockFrozenCurrent
          ? context.bucketStartUtcMs[context.currentBucketIndex]
          : this.state.lastPlanBucketStartUtcMs,
      } : null,
      priceData,
      planningCeiling,
    );
    this.state.plannedKWh = plan.plannedKWh;
    this.state.plannedUncontrolledKWh = plan.plannedUncontrolledKWh.slice();
    this.state.plannedGrossUncontrolledKWh = plan.plannedGrossUncontrolledKWh.slice();
    this.state.plannedControlledKWh = plan.plannedControlledKWh.slice();
    const previousPlanBucketStartUtcMs = this.state.lastPlanBucketStartUtcMs;
    const currentBucketStartUtcMs = context.bucketStartUtcMs[context.currentBucketIndex];
    this.state.lastPlanBucketStartUtcMs = currentBucketStartUtcMs;
    this.state.dayStartUtcMs = context.dayStartUtcMs;
    this.lastPlanRebuildMs = context.nowMs;
    this.markDirty(previousPlanBucketStartUtcMs === currentBucketStartUtcMs ? 'plan' : 'bucket');
    return plan;
  }

  private clearStoredPlanBreakdown(): void {
    this.state.plannedUncontrolledKWh = undefined;
    this.state.plannedGrossUncontrolledKWh = undefined;
    this.state.plannedControlledKWh = undefined;
  }

  private getStoredPlanBreakdown(
    bucketCount: number,
    context: DayContext,
    controlledUsageWeight: number,
  ): StoredPlanBreakdown {
    const result = resolveStoredPlanBreakdown(this.state, bucketCount, context, controlledUsageWeight);
    if (result.grossBackfilled && result.grossBackfillComplete && result.plannedGrossUncontrolledKWh) {
      this.state.plannedGrossUncontrolledKWh = result.plannedGrossUncontrolledKWh.slice();
      this.markDirty('plan');
    }
    return result;
  }

  private refreshObservedBackground(context: DayContext, params: DailyBudgetUpdateParams): void {
    const tariffBackgroundActive = params.tariffSelected === true && !params.settings.enabled;
    const tariffActivated = tariffBackgroundActive && !this.tariffBackgroundActive;
    this.tariffBackgroundActive = tariffBackgroundActive;
    const relearnDay = this.observedStatsDateKey !== context.dateKey;
    const refreshTariffBackground = tariffBackgroundActive && (tariffActivated || relearnDay);
    if (params.refreshObservedStats === false && !refreshTariffBackground) return;
    this.maybeUpdateObservedStats(
      params.powerTracker, context.timeZone, context.nowMs, tariffActivated || relearnDay,
    );
    this.observedStatsDateKey = context.dateKey;
  }

  private maybeUpdateObservedStats(
    powerTracker: PowerTrackerState, timeZone: string, nowMs: number, forceRefresh: boolean,
  ): void {
    const result = ensureObservedHourlyStats({ state: this.state, powerTracker, timeZone, nowMs }, forceRefresh);
    if (result.changed) {
      this.state = result.nextState;
      this.learnedModelRevision += 1;
      this.markDirty('observed_stats');
      if (result.logEvent) this.deps.debugStructured(result.logEvent);
    }
  }

  private maybeFreezeFromDeviation(enabled: boolean, deviationKWh: number): void {
    if (!enabled || deviationKWh <= 0 || this.state.frozen) return;
    this.state.frozen = true; this.markDirty('frozen');
    this.deps.debugStructured({ event: 'daily_budget_plan_frozen', deviationKWh });
  }

  private maybeUnfreezeFromDeviation(context: DayContext, enabled: boolean, deviationKWh: number): void {
    if (!enabled || deviationKWh > 0 || !this.state.frozen) return;
    this.state.frozen = false;
    // Re-establish the current-hour lock (mirrors `clearFrozenPlanForRecompute`)
    // and reset the rebuild clock: the next update then re-spreads only FUTURE
    // hours. Nulling the lock here used to make that rebuild reallocate the hour
    // in progress from `remaining = budget - used` — collapsing it right after an
    // overrun, and (via the lock going stale across frozen hour transitions) on
    // the first rebuild after a restart. The clock reset is needed because
    // per-sample usage deltas stay below the usage-change rebuild trigger, so the
    // stale frozen plan would otherwise ride until the hourly interval.
    const currentBucketStartUtcMs = context.bucketStartUtcMs[context.currentBucketIndex];
    if (Number.isFinite(currentBucketStartUtcMs)) this.state.lastPlanBucketStartUtcMs = currentBucketStartUtcMs;
    this.lastPlanRebuildMs = 0;
    this.markDirty('frozen');
    this.deps.debugStructured({ event: 'daily_budget_plan_unfrozen', deviationKWh });
  }

  private consumePersistReason(): DailyBudgetStatePersistReason | null {
    const reason = resolveDailyBudgetPersistReason(this.persistReasons);
    this.persistReasons.clear(); return reason;
  }

  private recordRuntimeState(context: DayContext): void {
    this.state.dateKey = context.dateKey;
    this.state.dayStartUtcMs = context.dayStartUtcMs;
    this.state.lastUsedNowKWh = context.budgetControlUsedNowKWh;
    this.markDirty('runtime');
  }

  getSnapshot(): DailyBudgetDayPayload | null {
    return this.snapshot;
  }

  buildHistory(
    dayStartUtcMs: number,
    timeZone: string,
    powerTracker: PowerTrackerState,
    settings: DailyBudgetSettings,
    inputs: DailyBudgetPlanInputs,
  ): DailyBudgetDayPayload | null {
    // The breakdown and its sample count come from the same learned profile the
    // live plan uses. The legacy `profile` field is absent on current installs
    // and only catches up on export on older ones, so its count reads 0 or stale.
    const profile = getEffectiveProfileData(this.state, settings, DEFAULT_PROFILE);
    const closed = this.state.closedDayBudget;
    const dateKey = getDateKeyInTimeZone(new Date(dayStartUtcMs), timeZone);
    return buildDailyBudgetHistory({
      dayStartUtcMs,
      timeZone,
      powerTracker,
      closedDayBudgetKWh: closed?.dateKey === dateKey ? closed.dailyBudgetKWh : null,
      combinedPrices: inputs.combinedPrices,
      priceShapingEnabled: settings.priceShapingEnabled,
      profileSampleCount: profile.sampleCount,
      profileBreakdown: profile.breakdown,
      planningCeiling: inputs.planningCeilingAt
        ? readDayCapacity(buildPreviewDayContext(dayStartUtcMs, timeZone), inputs.planningCeilingAt)
        : inputs.planningCeiling,
    });
  }

  buildPreview(
    dayStartUtcMs: number,
    timeZone: string,
    settings: DailyBudgetSettings,
    inputs: DailyBudgetPlanInputs,
  ): DailyBudgetPreview {
    const profileResult = ensureDailyBudgetProfile(this.state, DEFAULT_PROFILE);
    if (profileResult.changed) this.markDirty('manual');
    this.state = profileResult.state;
    const day = buildPreviewDayContext(dayStartUtcMs, timeZone);
    return buildDailyBudgetPreview(
      this.state,
      settings,
      day,
      { ...inputs, planningCeiling: inputs.planningCeilingAt
        ? readDayCapacity(day, inputs.planningCeilingAt) : inputs.planningCeiling },
      DEFAULT_PROFILE,
    );
  }

  /**
   * Writes tomorrow's preview to the `daily_budget` debug topic as the `next_day`
   * plan entry. The service calls this when it rebuilds the adjacent days: on a
   * forced update (settings, commands), or when the prices, the learned model,
   * the closed-day history mark or the planning ceiling move, or the day rolls
   * over. The entry therefore follows those rebuilds rather than every rebuild
   * of today's plan, and can repeat unchanged when only today's side moved (a
   * today-only price change, a closed-day mark). `inputs` are the ones `preview`
   * was built on.
   */
  logNextDayPlan(preview: DailyBudgetPreview, settings: DailyBudgetSettings, inputs: DailyBudgetPlanInputs): void {
    if (!isDailyBudgetEnabled(settings) || !this.deps.isDebugTopicEnabled('daily_budget')) return;
    logDailyBudgetPlanDebug({
      debugStructured: this.deps.debugStructured,
      snapshot: preview.snapshot,
      priceData: preview.priceData,
      priceOptimizationEnabled: inputs.priceOptimizationEnabled,
      planningCeiling: inputs.planningCeilingAt
        ? readDayCapacity(
          buildPreviewDayContext(Date.parse(preview.snapshot.dayStartUtc), preview.snapshot.timeZone),
          inputs.planningCeilingAt,
        )
        : inputs.planningCeiling,
      settings,
      state: this.state,
      defaultProfile: DEFAULT_PROFILE,
      variant: 'next_day',
      bounds: preview.bounds,
    });
  }

  private markDirty(reason: DailyBudgetStatePersistReason): void { this.persistReasons.add(reason); }
}

export { buildDefaultProfile } from './dailyBudgetMath';

import {
  getDateKeyInTimeZone, getDateKeyStartMs, getNextLocalDayStartUtcMs,
} from '../../packages/shared-domain/src/utils/dateUtils';
import type { PowerTrackerState } from '../power/tracker';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import { readCombinedPriceData } from '../price/priceStore';
import type { CombinedPricesReader } from '../price/combinedPricesReader';
import type { DailyBudgetSettingsStore } from './dailyBudgetSettingsStore';
import type { DailyBudgetStateStore } from './dailyBudgetStateStore';
import {
  MAX_DAILY_BUDGET_KWH,
  MIN_DAILY_BUDGET_KWH,
  PRICE_SHAPING_FLEX_SHARE,
  UNMANAGED_RESERVE_MODE,
} from './dailyBudgetConstants';
import { DailyBudgetManager } from './dailyBudgetManager';
import type { DailyBudgetPlanInputs } from './dailyBudgetManagerTypes';
import {
  buildTomorrowPreview as computeTomorrowPreview,
  buildYesterdayHistory as computeYesterdayHistory,
  type DailyBudgetAdjacentDayDeps,
} from './dailyBudgetAdjacentDays';
import { buildPreviewDayContext, type DailyBudgetPreview } from './dailyBudgetPreview';
import { readDayCapacity } from './dailyBudgetCapacity';
import { configuredPlanningPowerCeilingOver, type ScheduledPowerLimits } from '../power/heldCapacityLimit';
import { composeHotPathDailyBudgetSnapshot, computeAdjacentDaysSeedSignature } from './dailyBudgetSnapshotState';
import {
  DailyBudgetStatePersistencePolicy,
  maybePersistDailyBudgetState,
  persistDailyBudgetState,
} from './dailyBudgetStatePersistence';
import type {
  DailyBudgetDayPayload,
  DailyBudgetModelPreviewResponse,
  DailyBudgetSettings,
  DailyBudgetSettingsInput,
  DailyBudgetState,
  DailyBudgetStatePersistReason,
  DailyBudgetUiPayload,
  DailyBudgetUiRead,
} from './dailyBudgetTypes';
import { incPerfCounter } from '../utils/perfCounters';
import { recordOpDuration, safeRss } from '../utils/opRssTracker';
import { startRuntimeSpan } from '../utils/runtimeTrace';
import { normalizeError } from '../utils/errorUtils';
import { getDebugEmitter, isDebugTopicEnabled, type Logger as PinoLogger } from '../logging/logger';
import { resolvePlanningPowerCeiling } from '../power/capacityModel';

const discardDebug = (): void => undefined;
const emitDailyBudgetDebug = getDebugEmitter('daily_budget', 'daily_budget');

type DailyBudgetServiceDeps = {
  dailyBudgetStateStore: DailyBudgetStateStore;
  getTimeZone: () => string;
  getPowerTracker: () => PowerTrackerState;
  getPriceOptimizationEnabled: () => boolean;
  getCapacitySettings: (nowMs: number) => ScheduledPowerLimits;
  combinedPricesReader: CombinedPricesReader;
  dailyBudgetSettingsStore: DailyBudgetSettingsStore;
  structuredLog: PinoLogger;
};

type BudgetLogState = {
  enabled: boolean;
  dailyBudgetKWh: number;
  exceeded: boolean;
};

export type DailyBudgetPeriodicStatusFields = {
  event: 'daily_budget_periodic_status';
  originalBudgetKWh: number;
  currentBudgetKWh: number;
  actualKWh: number;
  budgetedKWh: number;
  remainingOriginalKWh: number;
  remainingCurrentKWh: number;
  exceeded: boolean;
};

export class DailyBudgetService {
  private manager: DailyBudgetManager;
  private settings: DailyBudgetSettings = {
    enabled: false,
    dailyBudgetKWh: 0,
    priceShapingEnabled: true,
    controlledUsageWeight: UNMANAGED_RESERVE_MODE,
    priceShapingFlexShare: PRICE_SHAPING_FLEX_SHARE,
  };
  private snapshot: DailyBudgetUiPayload | null = null;
  private daySnapshots: Record<string, DailyBudgetDayPayload> = {};
  private adjacentDaysSeedSignature: string | null = null;
  private lastBudgetLogState: BudgetLogState | null = null;
  private persistencePolicy = new DailyBudgetStatePersistencePolicy();

  constructor(private deps: DailyBudgetServiceDeps) {
    this.manager = new DailyBudgetManager({
      isDebugTopicEnabled,
      structuredDebug: (payload: Record<string, unknown>) => this.emitStructuredDailyBudgetDebug(payload),
      debugStructured: emitDailyBudgetDebug,
    });
  }

  loadSettings(): void {
    this.settings = this.deps.dailyBudgetSettingsStore.read();
  }

  loadState(): void {
    this.manager.loadState(this.deps.dailyBudgetStateStore.read());
    this.persistencePolicy.initialize(this.manager.exportState());
  }

  /** Learned gross uncontrolled background (kWh) for a local hour-of-day; the PV the
   *  always-on load consumes before any surplus is available to flexible load. */
  getGrossBackgroundKwh(hourOfDay: number): number | undefined {
    return this.manager.observedGrossBackgroundKwh(hourOfDay);
  }

  /**
   * The Budget Adjust candidate: a copy of the live manager that plans unsaved
   * settings. It writes no debug entries, which would read like the live
   * plan's; debug output never feeds what it computes.
   */
  private createCandidateManager(): DailyBudgetManager {
    const manager = new DailyBudgetManager({
      isDebugTopicEnabled: () => false,
      structuredDebug: discardDebug,
      debugStructured: discardDebug,
    });
    manager.loadState(this.manager.exportState());
    return manager;
  }

  private resolveSettingsInput(input: DailyBudgetSettingsInput): DailyBudgetSettings {
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : this.settings.enabled;
    const rawBudget = isFiniteNumber(input.dailyBudgetKWh)
      ? Math.max(0, input.dailyBudgetKWh)
      : this.settings.dailyBudgetKWh;
    if (enabled && (rawBudget < MIN_DAILY_BUDGET_KWH || rawBudget > MAX_DAILY_BUDGET_KWH)) {
      throw new Error(`Daily budget must be between ${MIN_DAILY_BUDGET_KWH} and ${MAX_DAILY_BUDGET_KWH} kWh.`);
    }
    const boundedBudget = rawBudget === 0
      ? 0
      : Math.min(MAX_DAILY_BUDGET_KWH, Math.max(MIN_DAILY_BUDGET_KWH, rawBudget));
    const controlledUsageWeight = isFiniteNumber(input.controlledUsageWeight)
      ? Math.min(1, Math.max(0, input.controlledUsageWeight))
      : this.settings.controlledUsageWeight;
    const priceShapingFlexShare = isFiniteNumber(input.priceShapingFlexShare)
      ? Math.min(1, Math.max(0, input.priceShapingFlexShare))
      : this.settings.priceShapingFlexShare;
    return {
      enabled,
      dailyBudgetKWh: boundedBudget,
      priceShapingEnabled: typeof input.priceShapingEnabled === 'boolean'
        ? input.priceShapingEnabled
        : this.settings.priceShapingEnabled,
      controlledUsageWeight,
      priceShapingFlexShare,
    };
  }

  private persistSettings(settings: DailyBudgetSettings): void {
    this.deps.dailyBudgetSettingsStore.write(settings);
  }

  private resolveTimeZone(): string {
    return this.deps.getTimeZone();
  }

  /**
   * The update's one read of the prices, price switch and ceiling
   * (`DailyBudgetPlanInputs`): today's plan, the adjacent days and tomorrow's
   * debug entry all plan on it, and so does a Budget Adjust preview on its own.
   *
   * The price reader can answer with no prices while it asks the price
   * coordinator to rebuild the cache (`createCombinedPricesReader`): a malformed
   * cache is dropped and read as `null`, and a legacy V1 cache whose entries all
   * fall outside the three-day window, or that holds none, migrates to an empty
   * store. The coordinator rebuilds synchronously, but this update keeps its
   * empty read, so today's, tomorrow's and yesterday's price series go unpriced
   * until the next update. That one reads the rebuilt prices; its price
   * signature differs, so the adjacent days, and today's plan unless it is
   * frozen, are rebuilt on them.
   */
  private readPlanInputs(nowMs: number, timeZone: string): DailyBudgetPlanInputs {
    const powerLimits = this.deps.getCapacitySettings(nowMs);
    const planningCeilingAt = (startMs: number, endMs: number) => (
      configuredPlanningPowerCeilingOver(powerLimits, startMs, endMs)
    );
    const isScheduled = powerLimits.tariffSchedule !== undefined || powerLimits.monthlyCapacityChoice !== undefined;
    const planningCeiling = isScheduled
      ? readDayCapacity(buildPreviewDayContext(
        getDateKeyStartMs(getDateKeyInTimeZone(new Date(nowMs), timeZone), timeZone), timeZone,
      ), planningCeilingAt)
      : resolvePlanningPowerCeiling(powerLimits, nowMs);
    return {
      combinedPrices: readCombinedPriceData(this.deps.combinedPricesReader, new Date(nowMs), timeZone),
      priceOptimizationEnabled: this.deps.getPriceOptimizationEnabled(),
      // `null` when no power limit is enabled: the day's hours are then capped by
      // observed peaks alone.
      planningCeiling,
      planningCeilingAt: isScheduled ? planningCeilingAt : undefined,
      tariffSelected: powerLimits.tariffSchedule !== undefined,
    };
  }

  /**
   * `forcePlanRebuild` is how commands and settings changes say an input moved.
   * It also rebuilds the adjacent days and re-checks confidence, since those
   * read the same settings and history; routine updates leave both to the
   * re-seed signature and the confidence cache.
   */
  updateState(params: {
    nowMs?: number;
    forcePlanRebuild?: boolean;
    refreshObservedStats?: boolean;
    emitStructuredEvent?: boolean;
    recomputeFrozenPlan?: boolean;
    persistReason?: DailyBudgetStatePersistReason;
  } = {}): void {
    const stopSpan = startRuntimeSpan('daily_budget_update');
    const start = Date.now();
    const updateRssBefore = safeRss();
    const nowMs = params.nowMs ?? Date.now();
    const forced = params.forcePlanRebuild === true;
    const timeZone = this.resolveTimeZone();
    const inputs = this.readPlanInputs(nowMs, timeZone);
    try {
      const computeStart = Date.now();
      const computeRssBefore = safeRss();
      const update = this.manager.update({
        nowMs,
        timeZone,
        settings: this.settings,
        powerTracker: this.deps.getPowerTracker(),
        ...inputs,
        forcePlanRebuild: params.forcePlanRebuild,
        refreshObservedStats: params.refreshObservedStats,
        refreshConfidence: forced,
        includeConfidenceBootstrapDebug: this.shouldIncludeConfidenceBootstrapDebug(),
        recomputeFrozenPlan: params.recomputeFrozenPlan,
        persistReason: params.persistReason,
      });
      incPerfCounter('daily_budget_compute_total');
      recordOpDuration('daily_budget_compute_ms', computeStart, computeRssBefore);
      this.setDaySnapshot(update.snapshot, nowMs, inputs, forced);
      const snap = update.snapshot;
      if (params.emitStructuredEvent !== false && this.shouldEmitBudgetRecomputed(snap)) {
        this.deps.structuredLog.info({
          event: 'budget_recomputed',
          newBudgetKWh: snap.budget.dailyBudgetKWh,
          actualKWh: snap.state.usedNowKWh,
          remainingNewKWh: snap.state.remainingKWh,
          exceeded: snap.state.exceeded,
        });
      }
      if (update.persistReason) this.maybePersistState(update.persistReason, nowMs);
    } catch (error) {
      this.deps.structuredLog.error({
        event: 'daily_budget_state_update_failed',
        err: normalizeError(error),
      });
    } finally {
      stopSpan();
      incPerfCounter('daily_budget_update_total');
      recordOpDuration('daily_budget_update_ms', start, updateRssBefore);
    }
  }

  // Hoisted for the same reason as `adjacentDayDeps` below: this runs on every power
  // sample, and the throttle rejects the large majority of them. It reads `this.manager`
  // at call time, so a manager swap is still picked up.
  private readonly exportStateForPersist = (): DailyBudgetState => this.manager.exportState();

  private maybePersistState(reason: DailyBudgetStatePersistReason, nowMs: number): void {
    maybePersistDailyBudgetState({
      stateStore: this.deps.dailyBudgetStateStore, policy: this.persistencePolicy,
      state: this.exportStateForPersist, reason, nowMs,
    });
  }

  persistState(reason: DailyBudgetStatePersistReason = 'manual', nowMs = Date.now()): void {
    persistDailyBudgetState({
      stateStore: this.deps.dailyBudgetStateStore, policy: this.persistencePolicy,
      state: this.manager.exportState(), reason, nowMs,
    });
  }

  resetLearning(): void { this.manager.resetLearning(); this.persistState('reset'); }

  private adjacentDayDepsCache: DailyBudgetAdjacentDayDeps | null = null;
  // Lazy-cached: the bundle's fields are stable refs / thunks that re-read `this.*` at call
  // time, so one instance is reused across rebuilds — avoids per-invocation allocation in the
  // RSS-constrained Homey runtime.
  private get adjacentDayDeps(): DailyBudgetAdjacentDayDeps {
    if (!this.adjacentDayDepsCache) {
      this.adjacentDayDepsCache = {
        resolveTimeZone: () => this.resolveTimeZone(),
        getPowerTracker: () => this.deps.getPowerTracker(),
        structuredLog: this.deps.structuredLog,
      };
    }
    return this.adjacentDayDepsCache;
  }

  // Thin delegators to the pure adjacent-day builders in `dailyBudgetAdjacentDays`. Kept as
  // instance methods so the seed/rebuild orchestration tests can stub the builders deterministically
  // (the forecast bodies themselves now live and are unit-tested in that module).
  private buildTomorrowPreview(
    nowMs: number,
    inputs: DailyBudgetPlanInputs,
    manager: DailyBudgetManager = this.manager,
    settings: DailyBudgetSettings = this.settings,
  ): DailyBudgetPreview | null {
    return computeTomorrowPreview(this.adjacentDayDeps, nowMs, inputs, manager, settings);
  }

  private buildYesterdayHistory(nowMs: number, inputs: DailyBudgetPlanInputs): DailyBudgetDayPayload | null {
    return computeYesterdayHistory(this.adjacentDayDeps, nowMs, inputs, this.manager, this.settings);
  }

  getSnapshot(): DailyBudgetUiPayload | null { return this.snapshot; }

  private shouldEmitBudgetRecomputed(snapshot: DailyBudgetDayPayload): boolean {
    const nextState: BudgetLogState = {
      enabled: snapshot.budget.enabled,
      dailyBudgetKWh: snapshot.budget.dailyBudgetKWh,
      exceeded: snapshot.state.exceeded,
    };
    const previous = this.lastBudgetLogState;
    this.lastBudgetLogState = nextState;
    if (!previous) return true;
    return previous.enabled !== nextState.enabled
      || previous.dailyBudgetKWh !== nextState.dailyBudgetKWh
      || previous.exceeded !== nextState.exceeded;
  }

  private shouldIncludeConfidenceBootstrapDebug(): boolean {
    return isDebugTopicEnabled('daily_budget');
  }

  private emitStructuredDailyBudgetDebug(payload: Record<string, unknown>): void {
    if (!this.shouldIncludeConfidenceBootstrapDebug()) return;
    this.deps.structuredLog.info({
      ...payload,
      debugTopic: 'daily_budget',
    });
  }

  getPeriodicStatusFields(): DailyBudgetPeriodicStatusFields | null {
    const nowMs = Date.now();
    this.updateState({ nowMs, forcePlanRebuild: false, emitStructuredEvent: false });
    const snapshot = this.getTodaySnapshot();
    if (!snapshot || !snapshot.budget.enabled) return null;
    const plannedKWh = snapshot.buckets?.plannedKWh ?? [];
    const currentIndex = snapshot.currentBucketIndex ?? 0;
    const plannedNow = plannedKWh[currentIndex] ?? 0;
    const actualNow = snapshot.buckets?.actualKWh?.[currentIndex];
    const currentUsage = typeof actualNow === 'number' && Number.isFinite(actualNow) ? actualNow : 0;
    const plannedRemaining = plannedKWh
      .slice(currentIndex + 1)
      .reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
      + Math.max(0, plannedNow - currentUsage);
    const originalBudget = snapshot.budget.dailyBudgetKWh;
    const usedNow = snapshot.state.usedNowKWh;
    const allowedNow = snapshot.state.allowedNowKWh;
    const currentBudget = usedNow + plannedRemaining;
    const remainingOriginal = originalBudget - usedNow;
    const remainingNew = plannedRemaining;
    return {
      event: 'daily_budget_periodic_status',
      originalBudgetKWh: originalBudget,
      currentBudgetKWh: currentBudget,
      actualKWh: usedNow,
      budgetedKWh: allowedNow,
      remainingOriginalKWh: remainingOriginal,
      remainingCurrentKWh: remainingNew,
      exceeded: snapshot.state.exceeded,
    };
  }

  getPeriodicStatusLog(): string | null {
    const fields = this.getPeriodicStatusFields();
    if (!fields) return null;
    return (
      `Daily budget: original=${fields.originalBudgetKWh.toFixed(2)}kWh, `
      + `current=${fields.currentBudgetKWh.toFixed(2)}kWh, `
      + `actual=${fields.actualKWh.toFixed(2)}kWh, `
      + `budgeted=${fields.budgetedKWh.toFixed(2)}kWh, `
      + `remaining(original)=${fields.remainingOriginalKWh.toFixed(2)}kWh, `
      + `remaining(new)=${fields.remainingCurrentKWh.toFixed(2)}kWh`
    );
  }

  /**
   * The snapshot as a named read. The settings UI and the `plan_budget` widget
   * read this while open, refetching on every realtime push, so it computes
   * nothing: it serves what the last update left. That is as fresh as the last
   * power sample, or the periodic status update while the meter is silent; the
   * adjacent days and confidence follow their own re-seed and cache rules.
   *
   * `updateState` swallows a compute failure by design (the last good snapshot
   * carries forward), so the only way to have nothing is to have never computed
   * one — the boot window, or a first compute that threw. That is
   * `unavailable`, not an empty budget.
   */
  getUiPayload(): DailyBudgetUiRead {
    return this.snapshot ? { kind: 'budget', payload: this.snapshot } : { kind: 'unavailable' };
  }

  recomputeTodayPlan(): DailyBudgetUiRead {
    const nowMs = Date.now();
    this.updateState({
      nowMs,
      forcePlanRebuild: true,
      recomputeFrozenPlan: true,
      persistReason: 'manual',
    });
    return this.getUiPayload();
  }

  previewModelSettings(input: DailyBudgetSettingsInput): DailyBudgetModelPreviewResponse {
    const nowMs = Date.now();
    const settings = this.resolveSettingsInput(input);
    const active = this.getUiPayload();
    const manager = this.createCandidateManager();
    const timeZone = this.resolveTimeZone();
    const inputs = this.readPlanInputs(nowMs, timeZone);
    const update = manager.update({
      nowMs,
      timeZone,
      settings,
      powerTracker: this.deps.getPowerTracker(),
      ...inputs,
      forcePlanRebuild: true,
      recomputeFrozenPlan: true,
      refreshObservedStats: false,
      refreshConfidence: true,
      includeConfidenceBootstrapDebug: this.shouldIncludeConfidenceBootstrapDebug(),
    });
    const tomorrowSnapshot = this.applyOverallModelConfidence(
      this.buildTomorrowPreview(nowMs, inputs, manager, settings)?.snapshot ?? null,
      update.snapshot,
    );
    const candidate: DailyBudgetUiPayload = {
      days: {
        [update.snapshot.dateKey]: update.snapshot,
        ...(tomorrowSnapshot ? { [tomorrowSnapshot.dateKey]: tomorrowSnapshot } : {}),
      },
      todayKey: update.snapshot.dateKey,
      tomorrowKey: tomorrowSnapshot?.dateKey ?? null,
      yesterdayKey: null,
    };
    return { active, candidate, settings };
  }

  applyModelSettings(input: DailyBudgetSettingsInput): DailyBudgetUiRead {
    const settings = this.resolveSettingsInput(input);
    this.persistSettings(settings);
    this.settings = settings;
    return this.recomputeTodayPlan();
  }

  /** Whether the daily budget feature is currently on. */
  isEnabled(): boolean {
    return this.settings.enabled;
  }

  /**
   * The daily budget (kWh) currently in force, or `undefined` when the feature
   * is off or the value is unusable. Read by the weather collector at day close
   * so the budget-pressure loop can measure how far under the budget was set;
   * `undefined` is a genuine "no budget applied", not a zero.
   */
  getAppliedBudgetKwh(): number | undefined {
    if (!this.settings.enabled) return undefined;
    const budgetKwh = this.settings.dailyBudgetKWh;
    return Number.isFinite(budgetKwh) && budgetKwh > 0 ? budgetKwh : undefined;
  }

  /**
   * Weather-insight auto-apply entry point: set the daily budget kWh to the
   * suggested value, keeping all other settings. Leave-off semantics — a no-op
   * returning `false` when the daily budget feature is disabled (the UI shows a
   * hint to turn it on), so auto-apply never silently enables a second feature.
   * Returns `true` when the budget was applied.
   */
  applyAutoSuggestedBudget(suggestedKwh: number): boolean {
    if (!this.settings.enabled) return false;
    // The suggestion is normally a finite value clamped to [MIN,MAX], but a sub-MIN
    // capacity cap can push it below MIN (and a NaN would slip past < / > since both
    // compare false); applyModelSettings would then throw or no-op-claim-success.
    // Skip unless it's a finite, in-range value.
    if (!Number.isFinite(suggestedKwh) || suggestedKwh < MIN_DAILY_BUDGET_KWH || suggestedKwh > MAX_DAILY_BUDGET_KWH) {
      return false;
    }
    this.applyModelSettings({ dailyBudgetKWh: suggestedKwh });
    return true;
  }

  private applyOverallModelConfidence(
    snapshot: DailyBudgetDayPayload | null,
    reference: DailyBudgetDayPayload,
  ): DailyBudgetDayPayload | null {
    if (!snapshot) return null;
    // Confidence represents the model quality as a whole, not a per-day forecast delta.
    return {
      ...snapshot,
      state: {
        ...snapshot.state,
        confidence: reference.state.confidence,
        confidenceDebug: reference.state.confidenceDebug,
      },
    };
  }

  // Hot-path compose preserves cached tomorrow but never seeds it. Rebuild
  // adjacent days whenever the seed signature changes so fresh start, price
  // reload, date rollover, a past day written late and a learned-model change
  // all reach tomorrow, yesterday and the deferred-objective policyHorizon —
  // see `computeAdjacentDaysSeedSignature` and `getAdjacentDaysInputsMark`.
  private setDaySnapshot(snap: DailyBudgetDayPayload, nowMs: number,
    inputs: DailyBudgetPlanInputs, includeAdjacentDays = false): void {
    const priceSignature = computeAdjacentDaysSeedSignature(snap.dateKey, inputs.combinedPrices);
    const tomorrowMs = getNextLocalDayStartUtcMs(nowMs, this.resolveTimeZone());
    const nextCeiling = inputs.planningCeilingAt
      ? readDayCapacity(buildPreviewDayContext(tomorrowMs, this.resolveTimeZone()), inputs.planningCeilingAt)
      : inputs.planningCeiling;
    const inputsMark = this.manager.getAdjacentDaysInputsMark();
    const seedSignature = `${priceSignature}|${inputsMark}|${JSON.stringify(nextCeiling)}`;
    if (includeAdjacentDays || seedSignature !== this.adjacentDaysSeedSignature) {
      this.adjacentDaysSeedSignature = seedSignature;
      this.rebuildSnapshotWithAdjacentDays(snap, nowMs, inputs);
      return;
    }
    ({ daySnapshots: this.daySnapshots, snapshot: this.snapshot }
      = composeHotPathDailyBudgetSnapshot(snap, this.snapshot));
  }

  // The adjacent days and tomorrow's debug entry are built on the update's own
  // `inputs`, the ones today's plan used.
  private rebuildSnapshotWithAdjacentDays(
    snapshot: DailyBudgetDayPayload, nowMs: number, inputs: DailyBudgetPlanInputs,
  ): void {
    const todayKey = snapshot.dateKey;
    const tomorrowPreview = this.buildTomorrowPreview(nowMs, inputs);
    const tomorrowSnapshot = this.applyOverallModelConfidence(tomorrowPreview?.snapshot ?? null, snapshot);
    const yesterdaySnapshot = this.applyOverallModelConfidence(this.buildYesterdayHistory(nowMs, inputs), snapshot);
    this.daySnapshots = {
      [todayKey]: snapshot,
      ...(tomorrowSnapshot ? { [tomorrowSnapshot.dateKey]: tomorrowSnapshot } : {}),
      ...(yesterdaySnapshot ? { [yesterdaySnapshot.dateKey]: yesterdaySnapshot } : {}),
    };
    this.snapshot = {
      days: { ...this.daySnapshots },
      todayKey,
      tomorrowKey: tomorrowSnapshot?.dateKey ?? null,
      yesterdayKey: yesterdaySnapshot?.dateKey ?? null,
    };
    if (tomorrowPreview) this.logTomorrowPlan(tomorrowPreview, inputs);
  }

  // Tomorrow's plan is logged when the adjacent days are rebuilt, not on every
  // rebuild of today's plan; the Budget Adjust candidate never reaches this. A
  // failed debug write must not fail the update: `manager.update` has already
  // handed over its persist reason, which a throw here would drop.
  private logTomorrowPlan(preview: DailyBudgetPreview, inputs: DailyBudgetPlanInputs): void {
    try {
      this.manager.logNextDayPlan(preview, this.settings, inputs);
    } catch (error) {
      this.deps.structuredLog.error({
        event: 'daily_budget_next_day_plan_log_failed',
        err: normalizeError(error),
      });
    }
  }

  private getTodaySnapshot(): DailyBudgetDayPayload | null {
    if (!this.snapshot) return null;
    return this.snapshot.days[this.snapshot.todayKey] ?? null;
  }
}

/** Main's budget view is available when its tracker is wired and its household meter governs the home. */
export function readMeteredDailyBudgetUi(
  service: Pick<DailyBudgetService, 'getUiPayload'> | undefined, usesMeter: boolean,
): DailyBudgetUiRead {
  return usesMeter && service ? service.getUiPayload() : { kind: 'unavailable' };
}

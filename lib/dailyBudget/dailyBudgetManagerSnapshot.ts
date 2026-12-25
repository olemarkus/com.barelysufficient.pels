import { buildPlanBreakdown } from './dailyBudgetBreakdown';
import {
  buildDailyBudgetSnapshot,
  isDailyBudgetEnabled,
  resolvePlannedSplit,
  type BudgetState,
  type DayContext,
} from './dailyBudgetState';
import { DEFAULT_PROFILE } from './dailyBudgetMath';
import { getEffectiveProfileData } from './dailyBudgetProfile';
import { logDailyBudgetPlanDebug } from './dailyBudgetManagerPlan';
import type {
  ConfidenceDebug,
  DailyBudgetDayPayload,
  DailyBudgetState,
} from './dailyBudgetTypes';
import type { DailyBudgetManagerDeps, DailyBudgetUpdateParams, PlanResult } from './dailyBudgetManagerTypes';
import type { StructuredDebugEmitter } from '../logging/logger';
import { logUncontrolledReserveDebug as logReserveDebug } from './dailyBudgetReserveLogging';

function logBudgetSummary(
  debugStructured: StructuredDebugEmitter,
  context: DayContext,
  budget: BudgetState,
): void {
  debugStructured({
    event: 'daily_budget_summary',
    usedNowKWh: context.usedNowKWh,
    allowedNowKWh: budget.allowedNowKWh,
    remainingKWh: budget.remainingKWh,
    confidence: budget.confidence,
  });
}

export function buildSnapshotAndLogDebug(
  deps: DailyBudgetManagerDeps,
  state: DailyBudgetState,
  params: DailyBudgetUpdateParams,
  context: DayContext,
  plan: PlanResult,
  budget: BudgetState,
  confidenceDebug: ConfidenceDebug | undefined,
): DailyBudgetDayPayload {
  const { settings, planningCeiling } = params;
  // Only a rebuild carries bounds, and only a rebuild is logged.
  const { bounds } = plan;
  const shouldLog = bounds !== undefined && deps.isDebugTopicEnabled('daily_budget');
  if (shouldLog) logBudgetSummary(deps.debugStructured, context, budget);
  const profileData = getEffectiveProfileData(state, settings, DEFAULT_PROFILE);
  const breakdown = plan.plannedUncontrolledKWh && plan.plannedControlledKWh
    ? {
      plannedUncontrolledKWh: plan.plannedUncontrolledKWh,
      plannedControlledKWh: plan.plannedControlledKWh,
    }
    : buildPlanBreakdown(context.bucketStartUtcMs, context.timeZone, plan.plannedKWh, profileData.breakdown);
  const snapshot = buildDailyBudgetSnapshot({
    context,
    settings,
    enabled: isDailyBudgetEnabled(settings),
    plannedKWh: plan.plannedKWh,
    plannedGrossUncontrolledKWh: plan.plannedGrossUncontrolledKWh,
    ...resolvePlannedSplit(plan.plannedKWh, breakdown),
    priceData: plan.priceData,
    budget,
    frozen: Boolean(state.frozen),
    confidenceDebug,
    planningCeiling,
    // Stable day-start weights for the single budget-pace reference + projection.
    stableWeights: profileData.combinedWeights,
  });
  if (shouldLog) {
    logDailyBudgetPlanDebug(deps.debugStructured, state, settings, params, { ...plan, bounds }, snapshot, 'current');
    if (plan.uncontrolledReserveDiagnostics) {
      logReserveDebug(plan.uncontrolledReserveDiagnostics, settings.controlledUsageWeight, deps.structuredDebug);
    }
  }
  return snapshot;
}

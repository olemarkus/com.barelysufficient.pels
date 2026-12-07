import type { PlanningPowerCeilingRead } from '../ports/planningCeilingSchedule';
import type { DailyCapacityCeiling } from './dailyBudgetCapacity';
import type { PowerTrackerState } from '../power/tracker';
import type { CombinedPriceData } from './dailyBudgetMath';
import type { UncontrolledReservePlanDiagnostics } from './dailyBudgetPlanCaps';
import type { PlanBounds } from './dailyBudgetPlanCore';
import type { PriceData } from './dailyBudgetPrices';
import type {
  DailyBudgetSettings,
  DailyBudgetState,
  DailyBudgetStatePersistReason,
} from './dailyBudgetTypes';
import { OBSERVED_HOURLY_STATS_FIELDS } from './observedHourlyStats';

/**
 * The manager's debug output, injected rather than resolved here because the
 * service runs two managers: the live one writes to the `daily_budget` topic,
 * and the Budget Adjust candidate that plans unsaved settings writes nothing,
 * since its entries would read like the live plan's.
 */
export type DailyBudgetManagerDeps = {
  isDebugTopicEnabled: (topic: 'daily_budget') => boolean;
  structuredDebug: (payload: Record<string, unknown>) => void;
  // Topic-gated (`daily_budget`) structured debug for discrete lifecycle events
  // (freeze/unfreeze/recompute/learning). Distinct from `structuredDebug`, which
  // is gated on confidence-bootstrap only.
  debugStructured: import('../logging/logger').StructuredDebugEmitter;
};

/**
 * The price and power-limit inputs one daily-budget update reads once: the
 * combined prices, the price-optimization switch and the planning ceiling
 * (`null` when no power limit is on). Today's plan, the adjacent days and
 * tomorrow's debug entry of that update are all built on this one read, so
 * they cannot disagree.
 */
export type DailyBudgetPlanInputs = {
  combinedPrices: CombinedPriceData | null;
  priceOptimizationEnabled: boolean;
  planningCeiling: DailyCapacityCeiling;
  /** One update's stable power-owner read, evaluated for each adjacent day. */
  planningCeilingAt?: PlanningPowerCeilingRead;
  /** A dated tariff shapes the allocation and needs background with Daily budget off. */
  tariffSelected?: boolean;
};

export type ExistingPlanState = {
  planStateMismatch: boolean;
  existingPlan: number[] | null;
  deviationExisting: number;
};

export type DailyBudgetUpdateParams = {
  nowMs?: number;
  timeZone: string;
  settings: DailyBudgetSettings;
  powerTracker: PowerTrackerState;
  combinedPrices?: CombinedPriceData | null;
  priceOptimizationEnabled: boolean;
  forcePlanRebuild?: boolean;
  planningCeiling: DailyCapacityCeiling;
  refreshObservedStats?: boolean;
  tariffSelected?: boolean;
  refreshConfidence?: boolean;
  includeConfidenceBootstrapDebug?: boolean;
  recomputeFrozenPlan?: boolean;
  persistReason?: DailyBudgetStatePersistReason;
};

export type PlanResult = {
  plannedKWh: number[];
  plannedUncontrolledKWh?: number[];
  plannedGrossUncontrolledKWh?: number[];
  plannedControlledKWh?: number[];
  priceData: PriceData;
  /** Present when this update rebuilt the plan; a rebuild is what the plan debug logs. */
  bounds?: PlanBounds;
  uncontrolledReserveDiagnostics?: UncontrolledReservePlanDiagnostics;
};

const isValidProfile = (profile?: DailyBudgetState['profile']): boolean => {
  if (!profile) return true;
  if (
    !Array.isArray(profile.weights)
    || profile.weights.length !== 24
    || profile.weights.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))
  ) return false;
  if (
    typeof profile.sampleCount !== 'number'
    || !Number.isFinite(profile.sampleCount)
    || profile.sampleCount < 0
  ) return false;
  return true;
};

const isNumberOrUndefined = (value: unknown): boolean => (
  value === undefined || (typeof value === 'number' && Number.isFinite(value))
);

const isNonNegativeNumberOrUndefined = (value: unknown): boolean => (
  value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
);

const isBooleanOrUndefined = (value: unknown): boolean => (
  value === undefined || typeof value === 'boolean'
);

const isNullableStringOrUndefined = (value: unknown): boolean => (
  value === undefined || value === null || typeof value === 'string'
);

const isNullableFiniteNumberOrUndefined = (value: unknown): boolean => (
  value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value))
);

const isFiniteNumberArrayOrUndefined = (value: unknown): boolean => (
  value === undefined
  || (Array.isArray(value)
    && value.every((entry) => typeof entry === 'number' && Number.isFinite(entry)))
);

const isHourlyArrayOrUndefined = (value: unknown): boolean => (
  value === undefined
  || (Array.isArray(value)
    && value.length === 24
    && value.every((entry) => typeof entry === 'number' && Number.isFinite(entry)))
);

const isPositiveFiniteOrUndefined = (value: unknown): boolean => (
  value === undefined || (typeof value === 'number' && Number.isFinite(value) && value > 0)
);

const isClosedDayBudgetOrUndefined = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const closed = value as { dateKey?: unknown; dailyBudgetKWh?: unknown };
  return typeof closed.dateKey === 'string'
    && closed.dailyBudgetKWh !== undefined
    && isPositiveFiniteOrUndefined(closed.dailyBudgetKWh);
};

export const isDailyBudgetState = (value: unknown): value is DailyBudgetState => {
  if (!value || typeof value !== 'object') return false;
  const state = value as DailyBudgetState;
  const checks = [
    isValidProfile(state.profile)
    , isValidProfile(state.profileUncontrolled)
    , isValidProfile(state.profileControlled)
    , isNumberOrUndefined(state.profileControlledShare)
    , isNonNegativeNumberOrUndefined(state.profileSampleCount)
    , isNonNegativeNumberOrUndefined(state.profileSplitSampleCount)
    , OBSERVED_HOURLY_STATS_FIELDS.every((field) => isHourlyArrayOrUndefined(state[field]))
    , isNullableStringOrUndefined(state.profileObservedStatsConfigKey)
    , isFiniteNumberArrayOrUndefined(state.plannedKWh)
    , isFiniteNumberArrayOrUndefined(state.plannedUncontrolledKWh)
    , isFiniteNumberArrayOrUndefined(state.plannedGrossUncontrolledKWh)
    , isFiniteNumberArrayOrUndefined(state.plannedControlledKWh)
    , isNullableStringOrUndefined(state.dateKey)
    , isNullableFiniteNumberOrUndefined(state.dayStartUtcMs)
    , isNullableFiniteNumberOrUndefined(state.lastPlanBucketStartUtcMs)
    , isBooleanOrUndefined(state.frozen)
    , isNumberOrUndefined(state.lastUsedNowKWh)
    , isPositiveFiniteOrUndefined(state.dayBudgetKWh)
    , isClosedDayBudgetOrUndefined(state.closedDayBudget),
  ];
  return checks.every(Boolean);
};

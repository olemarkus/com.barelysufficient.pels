import type { SettingsPort } from '../ports/homeyRuntime';
import type { DailyBudgetSettings } from './dailyBudgetTypes';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import {
  DAILY_BUDGET_CONTROLLED_WEIGHT,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_KWH,
  DAILY_BUDGET_PRICE_FLEX_SHARE,
  DAILY_BUDGET_PRICE_SHAPING_ENABLED,
} from '../utils/settingsKeys';
import { MAX_DAILY_BUDGET_KWH, MIN_DAILY_BUDGET_KWH } from './dailyBudgetConstants';
import {
  normalizePriceFlexShare,
  normalizeUnmanagedReserveMode,
  readDailyBudgetEnabledSetting,
  readDailyBudgetPriceShapingSetting,
} from '../../packages/shared-domain/src/settings/dailyBudgetSettings';

/**
 * Domain-owned read/write boundary for the daily-budget *configuration* keys
 * (enabled, budget kWh, price-shaping toggle, controlled-usage weight, flex
 * share). Consumers depend on this type, never on `homey.settings` — the
 * interface does not expose the SDK, so the service cannot read or normalise
 * the persisted scalars itself.
 *
 * `read` returns a fully-normalised `DailyBudgetSettings` (the store snaps
 * out-of-range/garbage persisted values to canonical defaults); `write`
 * persists a typed settings object. The daily-budget *state* (the day's plan
 * and the learned profiles) lives in the userdata store behind
 * `dailyBudgetStateStore.ts` and is not owned here.
 */
export type DailyBudgetSettingsStore = {
  read(): DailyBudgetSettings;
  write(settings: DailyBudgetSettings): void;
};

/**
 * Builds the {@link DailyBudgetSettingsStore}: the sole owner of the
 * settings read/write for the daily-budget configuration keys plus the
 * normalisation that snaps persisted garbage/out-of-range scalars to canonical
 * values. The service receives only a typed `DailyBudgetSettings`.
 */
export const createDailyBudgetSettingsStore = (
  settings: SettingsPort,
): DailyBudgetSettingsStore => ({
  read(): DailyBudgetSettings {
    const enabled = settings.get(DAILY_BUDGET_ENABLED);
    const budgetKWh = settings.get(DAILY_BUDGET_KWH);
    const priceShapingEnabled = settings.get(DAILY_BUDGET_PRICE_SHAPING_ENABLED);
    const controlledWeight = settings.get(DAILY_BUDGET_CONTROLLED_WEIGHT);
    const priceFlexShare = settings.get(DAILY_BUDGET_PRICE_FLEX_SHARE);
    const rawBudget = isFiniteNumber(budgetKWh) ? Math.max(0, budgetKWh) : 0;
    const boundedBudget = rawBudget === 0
      ? 0
      : Math.min(MAX_DAILY_BUDGET_KWH, Math.max(MIN_DAILY_BUDGET_KWH, rawBudget));
    return {
      enabled: readDailyBudgetEnabledSetting(enabled),
      dailyBudgetKWh: boundedBudget,
      priceShapingEnabled: readDailyBudgetPriceShapingSetting(priceShapingEnabled),
      controlledUsageWeight: normalizeUnmanagedReserveMode(controlledWeight),
      priceShapingFlexShare: normalizePriceFlexShare(priceFlexShare),
    };
  },
  write(next: DailyBudgetSettings): void {
    settings.set(DAILY_BUDGET_ENABLED, next.enabled);
    settings.set(DAILY_BUDGET_KWH, next.dailyBudgetKWh);
    settings.set(DAILY_BUDGET_PRICE_SHAPING_ENABLED, next.priceShapingEnabled);
    settings.set(DAILY_BUDGET_CONTROLLED_WEIGHT, next.controlledUsageWeight);
    settings.set(DAILY_BUDGET_PRICE_FLEX_SHARE, next.priceShapingFlexShare);
  },
});

// Integration-tier: the forecast-surplus composition that feeds the planning price.
// Outward seams (price coordinator, daily-budget background) are faked; the real
// surplus math + timezone hour mapping run.
import { describe, expect, it } from 'vitest';
import { wireBudgetPrice } from '../../setup/appInit/wireBudgetPrice';
import type { AppContext } from '../../lib/app/appContext';
import type { TariffCapacitySchedule } from '../../lib/power/heldCapacityLimit';
import { resolveExpectedManagedDrawKwh, type BudgetPriceInputs } from '../../lib/price/budgetPrice';
import { capacityOnlyPowerLimits, powerLimits } from '../helpers/powerLimitSettings';
import { createTestMainCapacity, NO_TARIFF_STORE } from '../helpers/mainCapacityFixture';

const makeCtx = (params: {
  capture: (inputs: BudgetPriceInputs) => void;
  grossByHour?: Record<number, number>;
  limitKw?: number;
  tariffSchedule?: TariffCapacitySchedule;
  followMonthPeak?: boolean;
}): AppContext => ({
  priceCoordinator: { setBudgetPriceInputs: params.capture },
  dailyBudgetService: { getGrossBackgroundKwh: (hour: number) => params.grossByHour?.[hour] },
  capacity: createTestMainCapacity(
    { ...capacityOnlyPowerLimits(params.limitKw ?? 5), dryRun: false, followMonthPeak: params.followMonthPeak ?? false },
    () => ({}),
    NO_TARIFF_STORE,
    // The budget price never reads the live cap, only planning and configuration.
    { applyTo: () => { throw new Error('live capacity read'); }, forPlanning: (scalars) => scalars },
    () => ({ peakKw: 10, observedAtMs: Date.now() }),
    'UTC',
  ),
  capacitySettingsStore: { tariffSchedule: () => params.tariffSchedule },
  getTimeZone: () => 'UTC',
} as unknown as AppContext);

const noon = Date.UTC(2026, 5, 27, 12, 0, 0);

describe('wireBudgetPrice — forecast-surplus composition', () => {
  it('injects surplus = max(0, forecast − gross background), capacity as the denominator', () => {
    let captured: BudgetPriceInputs | undefined;
    const ctx = makeCtx({ capture: (i) => { captured = i; }, grossByHour: { 12: 0.5 }, limitKw: 7 });
    wireBudgetPrice(ctx, (ms) => (ms === noon ? 3 : undefined));

    expect(resolveExpectedManagedDrawKwh(captured!.getPowerLimitSettings())).toBe(7);
    expect(captured?.getSurplusKwh(noon)).toBeCloseTo(2.5, 9); // 3 − 0.5
  });

  it('reflects a runtime power-limit change (live read, not frozen at boot)', () => {
    let captured: BudgetPriceInputs | undefined;
    const ctx = makeCtx({ capture: (i) => { captured = i; }, limitKw: 5 });
    wireBudgetPrice(ctx, () => 1);
    ctx.capacity.install({ ...ctx.capacity.scalars(), limitKw: 9 });
    expect(resolveExpectedManagedDrawKwh(captured!.getPowerLimitSettings())).toBe(9);
    // A grid import limit, once on, sizes the appetite instead of the switched-off hard cap.
    ctx.capacity.install({ ...ctx.capacity.scalars(), ...powerLimits({ enabled: false, limitKw: 9, marginKw: 0 }, 6) });
    expect(resolveExpectedManagedDrawKwh(captured!.getPowerLimitSettings())).toBe(6);
  });

  it('uses the selected tariff target for each dated appetite, without the safety margin', () => {
    let captured: BudgetPriceInputs | undefined;
    const ctx = makeCtx({
      capture: (i) => { captured = i; },
      limitKw: 9,
      tariffSchedule: {
        at: (atMs) => atMs < noon ? 3 : 9,
        transitions: (start, end) => noon > start && noon < end ? [noon] : [],
        fingerprint: 'synthetic-tariff',
      },
    });
    wireBudgetPrice(ctx, () => 1);
    ctx.capacity.install({ ...ctx.capacity.scalars(), marginKw: 0.5, gridImportLimitKw: 7, gridImportCeiling: { kind: 'on', limitKw: 7, source: 'grid_import_limit' } });
    const settings = captured!.getPowerLimitSettings();
    expect(resolveExpectedManagedDrawKwh(settings, noon - 1)).toBe(3);
    expect(resolveExpectedManagedDrawKwh(settings, noon)).toBe(7);
  });

  it('keeps the configured appetite under Belgian month-peak following', () => {
    let captured: BudgetPriceInputs | undefined;
    const ctx = makeCtx({ capture: (i) => { captured = i; }, limitKw: 5, followMonthPeak: true });
    ctx.capacity.install({ ...ctx.capacity.scalars(), periodMinutes: 15, marginKw: 0.5 });
    wireBudgetPrice(ctx, () => 1);
    expect(resolveExpectedManagedDrawKwh(captured!.getPowerLimitSettings(), noon)).toBe(5);
  });

  it('reports no surplus when the forecast is unavailable', () => {
    let captured: BudgetPriceInputs | undefined;
    wireBudgetPrice(makeCtx({ capture: (i) => { captured = i; } }), () => undefined);
    expect(captured?.getSurplusKwh(noon)).toBeUndefined();
  });

  it('reports no surplus until the gross background is learned (no fabricated 0)', () => {
    let captured: BudgetPriceInputs | undefined;
    // grossByHour omitted ⇒ getGrossBackgroundKwh returns undefined for every hour
    wireBudgetPrice(makeCtx({ capture: (i) => { captured = i; } }), () => 3);
    expect(captured?.getSurplusKwh(noon)).toBeUndefined();
  });

  it('clamps surplus to zero when the background exceeds the forecast', () => {
    let captured: BudgetPriceInputs | undefined;
    const ctx = makeCtx({ capture: (i) => { captured = i; }, grossByHour: { 12: 5 } });
    wireBudgetPrice(ctx, () => 1); // forecast 1 < background 5
    expect(captured?.getSurplusKwh(noon)).toBe(0);
  });

  it('is a no-op (no throw) before the price coordinator exists', () => {
    const ctx = { dailyBudgetService: {}, getTimeZone: () => 'UTC' } as unknown as AppContext;
    expect(() => wireBudgetPrice(ctx, () => 1)).not.toThrow();
  });
});

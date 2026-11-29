import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../contracts/src/dailyBudgetTypes';
import {
  resolveChartData,
  resolveComparisonDay,
  resolveConfidenceData,
  resolveDecisionLine,
  resolveDeltaPill,
  resolveDominantCause,
  resolveEffectiveLocalView,
  resolveBudgetRemainingLine,
  resolveEstimatedCostHeadline,
  resolveHeroRecourse,
  resolveHeroData,
  resolvePlanPayload,
  resolveSplitData,
  resolveStatus,
} from '../src/ui/budgetRedesignResolvers.ts';
import { resolveExportPriceNowLine } from '../src/ui/budgetExportPriceLine.ts';
import { resolveAllocationWarning } from '../src/ui/dailyBudgetAllocationWarning.ts';
import {
  BUDGET_CHART_TITLE_HOURLY_PLAN,
  BUDGET_CHART_TITLE_PROGRESS,
  BUDGET_COMPARISON_SHOWING_TODAY,
  BUDGET_COMPARISON_SHOWING_TOMORROW,
  BUDGET_CONFIDENCE_LABEL_HIGH,
  BUDGET_CONFIDENCE_LABEL_LOW,
  BUDGET_CONFIDENCE_LABEL_MEDIUM,
  BUDGET_NO_PLAN_ENABLE_FOR_TODAY,
  BUDGET_NO_PLAN_ENABLE_FOR_TOMORROW,
  BUDGET_NO_PLAN_TODAY_PREPARING,
  BUDGET_NO_PLAN_TOMORROW_WAITING,
  BUDGET_NO_PLAN_YESTERDAY_WAITING,
  BUDGET_TOMORROW_PLAN_READY,
  BUDGET_TOMORROW_PRICE_SHAPED,
  DAILY_BUDGET_DISABLED_WAITING,
  YESTERDAY_FINISHED_OVER_BUDGET,
  YESTERDAY_FINISHED_WITHIN_BUDGET,
  YESTERDAY_NO_BUDGET_RECORDED,
  composeBackgroundSplitLabel,
  composeBudgetHeroOverBy,
  composeManagedSplitLabel,
  resolveNoPlanLine,
  resolveTomorrowLine,
} from '../../shared-domain/src/dailyBudgetHeroStrings';

const costDisplay = { unit: 'kr', divisor: 100 } as const;

const enabledPayload = {
  budget: { enabled: true },
} as unknown as DailyBudgetDayPayload;

const buildPayload = (overrides: {
  budgetKWh?: number;
  priceShapingEnabled?: boolean;
  plannedKWh?: number[];
  actualKWh?: number[];
  actualControlledKWh?: Array<number | null>;
  actualUncontrolledKWh?: Array<number | null>;
  plannedControlledKWh?: number[];
  plannedUncontrolledKWh?: number[];
  price?: Array<number | null>;
  currentBucketIndex?: number;
  remainingKWh?: number;
  confidence?: number;
  confidenceDebug?: DailyBudgetDayPayload['state']['confidenceDebug'];
  enabled?: boolean;
} = {}): DailyBudgetDayPayload => ({
  dateKey: '2026-05-11',
  timeZone: 'Europe/Oslo',
  nowUtc: '2026-05-11T12:00:00Z',
  dayStartUtc: '2026-05-10T22:00:00Z',
  currentBucketIndex: overrides.currentBucketIndex ?? 12,
  budget: {
    enabled: overrides.enabled ?? true,
    dailyBudgetKWh: overrides.budgetKWh ?? 60,
    priceShapingEnabled: overrides.priceShapingEnabled ?? false,
  },
  state: {
    usedNowKWh: 25,
    allowedNowKWh: 25,
    remainingKWh: overrides.remainingKWh ?? 35,
    deviationKWh: 0,
    exceeded: false,
    frozen: false,
    confidence: overrides.confidence ?? 1,
    priceShapingActive: false,
    ...(overrides.confidenceDebug ? { confidenceDebug: overrides.confidenceDebug } : {}),
  },
  buckets: {
    startUtc: [],
    startLocalLabels: [],
    plannedWeight: [],
    plannedKWh: overrides.plannedKWh ?? Array.from({ length: 24 }, () => 2.5),
    actualKWh: overrides.actualKWh ?? Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.1 : 0)),
    plannedControlledKWh: overrides.plannedControlledKWh
      ?? Array.from({ length: 24 }, () => 0),
    plannedUncontrolledKWh: overrides.plannedUncontrolledKWh
      ?? (overrides.plannedKWh ?? Array.from({ length: 24 }, () => 2.5)),
    actualControlledKWh: overrides.actualControlledKWh
      ?? Array.from({ length: 24 }, () => null),
    actualUncontrolledKWh: overrides.actualUncontrolledKWh
      ?? Array.from({ length: 24 }, () => null),
    allowedCumKWh: [],
    price: overrides.price,
  },
} as DailyBudgetDayPayload);

describe('resolveDecisionLine', () => {
  it('asks to wait when budget is enabled but data is missing', () => {
    expect(resolveDecisionLine(enabledPayload, 'today', 'noPlan'))
      .toBe(BUDGET_NO_PLAN_TODAY_PREPARING);
  });

  it('asks to enable daily budget when off', () => {
    expect(resolveDecisionLine(null, 'today', 'noPlan')).toBe(BUDGET_NO_PLAN_ENABLE_FOR_TODAY);
  });

  it('points to price setup without assuming prices are the only missing tomorrow input', () => {
    expect(resolveDecisionLine(null, 'tomorrow', 'noPlan', true))
      .toBe(BUDGET_NO_PLAN_TOMORROW_WAITING);
  });

  it('does not imply budget is off when persisted settings say it is enabled', () => {
    expect(resolveDecisionLine(null, 'today', 'noPlan', true)).not.toContain('Enable daily budget');
  });

  it('is silent on within-budget today', () => {
    const payload = buildPayload();
    expect(resolveDecisionLine(payload, 'today', 'within')).toBeNull();
  });

  it('cites background usage when tight and background-dominant', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.4 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.7 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDecisionLine(payload, 'today', 'tight'))
      .toBe('Close to budget — driven by background usage.');
  });

  it('credits PELS shaping when tight and managed-dominant', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.5 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.6 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDecisionLine(payload, 'today', 'tight'))
      .toBe('PELS is shaping flexible use to stay within budget.');
  });

  it('blames background when over and background-dominant', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.4 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.0 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDecisionLine(payload, 'today', 'over'))
      .toBe('Background usage is higher than expected today.');
  });

  it('points at device priorities when over and managed-dominant', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.0 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.5 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDecisionLine(payload, 'today', 'over'))
      .toBe('Managed devices used more than expected today.');
  });

  it('defaults to background-dominant copy when split arrays are missing', () => {
    const payload = buildPayload();
    expect(resolveDecisionLine(payload, 'today', 'over'))
      .toBe('Background usage is higher than expected today.');
  });

  it('summarises yesterday outcomes', () => {
    const payload = buildPayload();
    expect(resolveDecisionLine(payload, 'yesterday', 'over')).toBe(YESTERDAY_FINISHED_OVER_BUDGET);
    expect(resolveDecisionLine(payload, 'yesterday', 'within')).toBe(YESTERDAY_FINISHED_WITHIN_BUDGET);
  });

  it('points to cheaper hours for tomorrow when shaped', () => {
    const payload = buildPayload({
      priceShapingEnabled: true,
      price: Array.from({ length: 24 }, () => 1.0),
    });
    expect(resolveDecisionLine(payload, 'tomorrow', 'within'))
      .toBe(BUDGET_TOMORROW_PRICE_SHAPED);
  });

  it('uses generic ready line for tomorrow when not shaped', () => {
    const payload = buildPayload();
    expect(resolveDecisionLine(payload, 'tomorrow', 'within')).toBe(BUDGET_TOMORROW_PLAN_READY);
  });
});

describe('resolveHeroData', () => {
  it('uses persisted disabled state even when the day payload is still enabled', () => {
    const hero = resolveHeroData({ viewPayload: buildPayload({ enabled: true }), view: 'today', costDisplay, status: 'within', budgetEnabled: false });
    expect(hero.comparison).toBe('Daily budget off');
    expect(hero.decision).toBe(BUDGET_NO_PLAN_ENABLE_FOR_TODAY);
    expect(hero.headlineLabel).toBeNull();
  });

  it('labels the today headline as projected so it does not read as used-so-far', () => {
    const payload = buildPayload();
    const hero = resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status: 'within', budgetEnabled: true });
    expect(hero.headlineLabel).toBe('Projected today');
  });

  it("labels yesterday's headline as a finished total", () => {
    const payload = buildPayload();
    const hero = resolveHeroData({ viewPayload: payload, view: 'yesterday', costDisplay, status: 'within', budgetEnabled: true });
    expect(hero.headlineLabel).toBe("Yesterday's total");
  });

  it('shows yesterday\'s usage and says no budget was recorded, instead of waiting for data', () => {
    // A day closed with no recorded budget (it ran without one, or closed
    // before PELS kept the day's budget) arrives with the budget off.
    const payload = buildPayload({ enabled: false, budgetKWh: 0, actualKWh: Array.from({ length: 24 }, () => 0.5) });
    const status = resolveStatus(payload, 'yesterday');
    const hero = resolveHeroData({ viewPayload: payload, view: 'yesterday', costDisplay, status, budgetEnabled: true });
    expect(hero.headlineLabel).toBe("Yesterday's total");
    expect(hero.comparison).toBe('12.0 kWh');
    expect(hero.decision).toBe(YESTERDAY_NO_BUDGET_RECORDED);
    expect(hero.delta).toBeNull();
    expect(hero.heroTone).toBe('ok');
    expect(hero.comparison).not.toBe(DAILY_BUDGET_DISABLED_WAITING);
    expect(hero.decision).not.toBe(BUDGET_NO_PLAN_YESTERDAY_WAITING);
    // Today without a plan still waits for it.
    expect(resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status, budgetEnabled: true }).comparison)
      .toBe(DAILY_BUDGET_DISABLED_WAITING);
  });

  it("labels tomorrow's headline as planned", () => {
    const payload = buildPayload();
    const hero = resolveHeroData({ viewPayload: payload, view: 'tomorrow', costDisplay, status: 'within', budgetEnabled: true });
    expect(hero.headlineLabel).toBe('Planned for tomorrow');
  });

  it('carries the export subline on the today view only, including the disabled-budget hero', () => {
    const line = 'Export price now: 0.34 kr/kWh';
    const payload = buildPayload();
    expect(resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status: 'within', budgetEnabled: true, exportPriceNowLine: line }).exportPriceLine).toBe(line);
    expect(resolveHeroData({ viewPayload: payload, view: 'tomorrow', costDisplay, status: 'within', budgetEnabled: true, exportPriceNowLine: line }).exportPriceLine).toBeNull();
    expect(resolveHeroData({ viewPayload: payload, view: 'yesterday', costDisplay, status: 'within', budgetEnabled: true, exportPriceNowLine: line }).exportPriceLine).toBeNull();
    // A prosumer without the daily budget enabled still sees today's export price.
    expect(resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status: 'within', budgetEnabled: false, exportPriceNowLine: line }).exportPriceLine).toBe(line);
    expect(resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status: 'within', budgetEnabled: true }).exportPriceLine).toBeNull();
  });
});

describe('resolveExportPriceNowLine', () => {
  const nowMs = Date.parse('2026-05-17T10:30:00.000Z');
  const hourRow = (hourIso: string, exportPrice?: number) => ({
    startsAt: hourIso,
    total: 50,
    ...(exportPrice === undefined ? {} : { exportPrice }),
  });

  it('formats the current hour through the CostDisplay divisor (øre never rendered as kr)', () => {
    const line = resolveExportPriceNowLine(
      [hourRow('2026-05-17T09:00:00.000Z', 99), hourRow('2026-05-17T10:00:00.000Z', 34)],
      nowMs,
      costDisplay,
    );
    expect(line).toBe('Export price now: 0.34 kr/kWh');
  });

  it('renders a negative (you-pay) export price correctly', () => {
    const line = resolveExportPriceNowLine([hourRow('2026-05-17T10:00:00.000Z', -2)], nowMs, costDisplay);
    expect(line).toBe('Export price now: -0.02 kr/kWh');
  });

  it('snaps sub-half-cent magnitudes to zero so a tiny negative never renders "-0.00"', () => {
    // -0.4 øre scales to -0.004 kr — toFixed(2) alone would print "-0.00".
    const line = resolveExportPriceNowLine([hourRow('2026-05-17T10:00:00.000Z', -0.4)], nowMs, costDisplay);
    expect(line).toBe('Export price now: 0.00 kr/kWh');
  });

  it('returns null when no export price covers the current hour', () => {
    expect(resolveExportPriceNowLine([], nowMs, costDisplay)).toBeNull();
    // Rows exist but none carries an export price (non-prosumer payload).
    expect(resolveExportPriceNowLine([hourRow('2026-05-17T10:00:00.000Z')], nowMs, costDisplay)).toBeNull();
    // An export price exists only for a different hour.
    expect(resolveExportPriceNowLine([hourRow('2026-05-17T11:00:00.000Z', 34)], nowMs, costDisplay)).toBeNull();
  });

  it('renders the bare scaled number when the display unit is blank (flow/homey placeholder)', () => {
    const line = resolveExportPriceNowLine(
      [hourRow('2026-05-17T10:00:00.000Z', 0.25)],
      nowMs,
      { unit: '', divisor: 1 },
    );
    expect(line).toBe('Export price now: 0.25');
  });
});

describe('resolveChartData', () => {
  it('hides plan visuals when persisted settings say budget is disabled', () => {
    const payload = buildPayload({ enabled: true });
    expect(resolvePlanPayload(payload, false)).toBeNull();
  });

  it('uses the shared-domain chart titles so the toggle and heading stay in lockstep', () => {
    const payload = buildPayload();
    const hourly = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'hourlyPlan', status: 'within', costDisplay,
    });
    const progress = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'progress', status: 'within', costDisplay,
    });
    expect(hourly?.chartTitle).toBe(BUDGET_CHART_TITLE_HOURLY_PLAN);
    expect(progress?.chartTitle).toBe(BUDGET_CHART_TITLE_PROGRESS);
  });

  it('falls the kWh⇄kr unit back to energy and hides the cost view on an unpriced day', () => {
    const payload = buildPayload();
    const progress = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'progress', status: 'within', costDisplay, requestedUnit: 'money',
    });
    // No producer cost series ⇒ cost view unavailable ⇒ requested money resolves
    // back to energy so the chart never branches on availability itself.
    expect(progress?.costViewAvailable).toBe(false);
    expect(progress?.unit).toBe('energy');
    // The cost view is a progress-mode affordance — never offered in hourly mode.
    const hourly = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'hourlyPlan', status: 'within', costDisplay, requestedUnit: 'money',
    });
    expect(hourly?.costViewAvailable).toBe(false);
    expect(hourly?.unit).toBe('energy');
  });

  // Build a fully-priced, price-shaped day whose buckets carry real UTC starts
  // so a combined-price row can join by timestamp.
  const buildPricedHourlyPayload = (): DailyBudgetDayPayload => {
    const startUtc = Array.from({ length: 24 }, (_v, i) => (
      new Date(Date.UTC(2026, 4, 11, i, 0, 0, 0)).toISOString()
    ));
    const base = buildPayload({ priceShapingEnabled: true, price: Array.from({ length: 24 }, () => 100) });
    return {
      ...base,
      buckets: {
        ...base.buckets,
        startUtc,
        startLocalLabels: Array.from({ length: 24 }, (_v, i) => `${String(i).padStart(2, '0')}:00`),
      },
    } as DailyBudgetDayPayload;
  };

  it('overlays the hourly price curve with the planning price where a prosumer hour diverges', () => {
    const payload = buildPricedHourlyPayload();
    const priceRows = [
      // Hour 3 self-consumes solar → planning price far below the import 100.
      { startsAt: payload.buckets.startUtc[3], total: 100, budgetPrice: 10 },
    ];
    const chart = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'hourlyPlan', status: 'within', costDisplay, priceRows,
    });
    expect(chart?.showPrice).toBe(true);
    // Only the diverging hour flips; the rest stay on the import price.
    expect(chart?.payload.buckets.price?.[3]).toBe(10);
    expect(chart?.payload.buckets.price?.[2]).toBe(100);
    expect(chart?.planningPriceNote).toBe('using your solar');
  });

  it('is byte-identical (payload untouched, no note) when no hour diverges from import', () => {
    const payload = buildPricedHourlyPayload();
    // No rows at all.
    const noRows = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'hourlyPlan', status: 'within', costDisplay,
    });
    expect(noRows?.payload).toBe(payload); // reference-equal → untouched
    expect(noRows?.planningPriceNote).toBeNull();
    // Rows whose budgetPrice equals total must also leave the payload untouched.
    const equalRows = resolveChartData({
      viewPayload: payload, view: 'today', mode: 'hourlyPlan', status: 'within', costDisplay,
      priceRows: [{ startsAt: payload.buckets.startUtc[3], total: 100, budgetPrice: 100 }],
    });
    expect(equalRows?.payload).toBe(payload);
    expect(equalRows?.planningPriceNote).toBeNull();
  });

  it('offers the money view only when fully priced AND a real display unit is set', () => {
    const base = buildPayload();
    const priced = {
      ...base,
      buckets: {
        ...base.buckets,
        startLocalLabels: ['00:00', '01:00', '02:00'],
        budgetPaceCostCumMinor: [100, 200, 300],
      },
    } as DailyBudgetDayPayload;
    // Fully priced + a real unit (kr) ⇒ money view available and selected.
    const kr = resolveChartData({
      viewPayload: priced, view: 'today', mode: 'progress', status: 'within',
      costDisplay: { unit: 'kr', divisor: 100 }, requestedUnit: 'money',
    });
    expect(kr?.costViewAvailable).toBe(true);
    expect(kr?.unit).toBe('money');
    // Same priced day but a blank display unit (flow/homey without a price unit)
    // ⇒ no money view — it would render unit-less numbers under a "kr" label.
    const noUnit = resolveChartData({
      viewPayload: priced, view: 'today', mode: 'progress', status: 'within',
      costDisplay: { unit: '', divisor: 1 }, requestedUnit: 'money',
    });
    expect(noUnit?.costViewAvailable).toBe(false);
    expect(noUnit?.unit).toBe('energy');
  });
});

describe('resolveDeltaPill', () => {
  it('returns alert pill with delta for over budget today', () => {
    const payload = buildPayload({
      plannedKWh: Array.from({ length: 24 }, () => 2.6),
      actualKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.6 : 0)),
    });
    const pill = resolveDeltaPill(payload, 'today', 'over');
    expect(pill?.tone).toBe('alert');
    expect(pill?.label).toMatch(/^Over by /);
    // Confirm the pill label matches the shared-domain helper byte-for-byte so
    // a runtime log quoting the pill stays in lockstep with the UI.
    // computeProjectedUse: usedNow(25) + max(0, plannedTotal(62.4) - allowedNow(25)) = 62.4.
    const projected = 25 + Math.max(0, 24 * 2.6 - 25);
    expect(pill?.label).toBe(composeBudgetHeroOverBy(projected - 60));
  });

  it('returns warn pill labelled "Close to budget" for tight', () => {
    const payload = buildPayload();
    expect(resolveDeltaPill(payload, 'today', 'tight')).toEqual({
      label: 'Close to budget',
      tone: 'warn',
    });
  });

  it('returns ok pill with headroom for within today', () => {
    const payload = buildPayload({
      plannedKWh: Array.from({ length: 24 }, () => 1.0),
    });
    const pill = resolveDeltaPill(payload, 'today', 'within');
    expect(pill?.tone).toBe('ok');
    expect(pill?.label).toMatch(/kWh to spare$/);
  });

  it('reports yesterday under savings as ok pill', () => {
    const payload = buildPayload({
      actualKWh: Array.from({ length: 24 }, () => 2.0),
    });
    const pill = resolveDeltaPill(payload, 'yesterday', 'within');
    expect(pill?.tone).toBe('ok');
    expect(pill?.label).toMatch(/kWh under$/);
  });
});

describe('resolveSplitData', () => {
  it('returns the display-rounded structured split feeding the hero split bar', () => {
    const payload = buildPayload({
      actualKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.5 : 0)),
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.0 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.5 : null)),
    });
    expect(resolveSplitData(payload)).toEqual({
      managedKWh: 12.0,
      backgroundKWh: 18.0,
      beforeSolar: false,
      budgetKWh: 60,
      usedKWh: 30.0,
    });
  });

  it('zero-fills managed when split arrays are missing', () => {
    const split = resolveSplitData(buildPayload());
    expect(split.managedKWh).toBe(0);
    expect(split.beforeSolar).toBe(false);
  });

  it('includes the in-progress current bucket so the split tracks the headline', () => {
    const payload = buildPayload({
      currentBucketIndex: 12,
      actualKWh: Array.from({ length: 24 }, (_, i) => {
        if (i < 12) return 2.5;
        if (i === 12) return 1.2;
        return 0;
      }),
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => {
        if (i < 12) return 1.0;
        if (i === 12) return 0.5;
        return null;
      }),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => {
        if (i < 12) return 1.5;
        if (i === 12) return 0.7;
        return null;
      }),
    });
    const split = resolveSplitData(payload);
    expect(split.managedKWh).toBe(12.5);
    expect(split.backgroundKWh).toBe(18.7);
  });

  it('keeps the split summing to the rounded actual total (residual rounding)', () => {
    // 0.14 + 0.22 = 0.36 displays as "Actual 0.4 kWh" in the chart readout,
    // but independent one-decimal rounding would render "Managed 0.1 kWh ·
    // Background 0.2 kWh" — a visible self-contradiction. Background must
    // absorb the rounding residual: 0.4 − 0.1 = 0.3.
    const payload = buildPayload({
      currentBucketIndex: 0,
      actualKWh: [0.36, ...Array.from({ length: 23 }, () => 0)],
      actualControlledKWh: [0.14, ...Array.from({ length: 23 }, () => null)],
      actualUncontrolledKWh: [0.22, ...Array.from({ length: 23 }, () => null)],
    });
    const split = resolveSplitData(payload);
    expect(split.managedKWh).toBe(0.1);
    expect(split.backgroundKWh).toBe(0.3);
    expect(split.managedKWh + split.backgroundKWh).toBeCloseTo(split.usedKWh, 9);
  });

  it('clamps rounded managed to the rounded total so no component overstates it', () => {
    // Measurement noise can leave managed (0.35) above the actual total
    // (0.34). Rounded independently they'd render "Managed 0.4 kWh ·
    // Background 0.0 kWh" against a displayed "Actual 0.3 kWh" — the split
    // would exceed the total it explains. Managed must clamp to the rounded
    // total (0.3) first, leaving Background the 0.0 residual.
    const payload = buildPayload({
      currentBucketIndex: 0,
      actualKWh: [0.34, ...Array.from({ length: 23 }, () => 0)],
      actualControlledKWh: [0.35, ...Array.from({ length: 23 }, () => null)],
      actualUncontrolledKWh: [0, ...Array.from({ length: 23 }, () => null)],
    });
    const split = resolveSplitData(payload);
    expect(split.managedKWh).toBe(0.3);
    expect(split.backgroundKWh).toBe(0);
    expect(split.usedKWh).toBe(0.3);
  });

  it('flags before-solar attribution when the gross split exceeds the measured net', () => {
    const payload = buildPayload({
      currentBucketIndex: 0,
      actualKWh: [0.5, ...Array.from({ length: 23 }, () => 0)],
      actualControlledKWh: [2.0, ...Array.from({ length: 23 }, () => null)],
      actualUncontrolledKWh: [1.0, ...Array.from({ length: 23 }, () => null)],
    });
    // Gross labels stay unscaled; `usedKWh` carries the NET total the bar
    // paints against the budget.
    expect(resolveSplitData(payload)).toEqual({
      managedKWh: 2.0,
      backgroundKWh: 1.0,
      beforeSolar: true,
      budgetKWh: 60,
      usedKWh: 0.5,
    });
  });

  it('flags gross attribution when solar fully offsets the measured net', () => {
    const payload = buildPayload({
      currentBucketIndex: 0,
      actualKWh: [0, ...Array.from({ length: 23 }, () => 0)],
      actualControlledKWh: [2.0, ...Array.from({ length: 23 }, () => null)],
      actualUncontrolledKWh: [1.0, ...Array.from({ length: 23 }, () => null)],
    });
    const split = resolveSplitData(payload);
    expect(split.beforeSolar).toBe(true);
    expect(split.managedKWh).toBe(2.0);
    expect(split.backgroundKWh).toBe(1.0);
    expect(split.usedKWh).toBe(0);
  });

  it('does not flag negative net with no gross split as before-solar attribution', () => {
    const payload = buildPayload({
      currentBucketIndex: 0,
      actualKWh: [-1, ...Array.from({ length: 23 }, () => 0)],
      actualControlledKWh: [0, ...Array.from({ length: 23 }, () => null)],
      actualUncontrolledKWh: [0, ...Array.from({ length: 23 }, () => null)],
    });
    const split = resolveSplitData(payload);
    expect(split.beforeSolar).toBe(false);
    expect(split.managedKWh).toBe(0);
    expect(split.backgroundKWh).toBe(0);
    expect(split.usedKWh).toBe(0);
  });

  it('feeds the hero split only on the today view', () => {
    const payload = buildPayload({
      actualKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 2.5 : 0)),
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.0 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.5 : null)),
    });
    const today = resolveHeroData({ viewPayload: payload, view: 'today', costDisplay, status: 'within', budgetEnabled: true });
    expect(today.split).toEqual({
      managedKWh: 12.0,
      backgroundKWh: 18.0,
      beforeSolar: false,
      budgetKWh: 60,
      usedKWh: 30.0,
    });
    const yesterday = resolveHeroData({ viewPayload: payload, view: 'yesterday', costDisplay, status: 'within', budgetEnabled: true });
    expect(yesterday.split).toBeNull();
  });
});

describe('resolveDominantCause', () => {
  it('returns background when actual background share exceeds plan', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.4 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.7 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDominantCause(payload)).toBe('background');
  });

  it('returns managed when background share is in line with plan', () => {
    const payload = buildPayload({
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 1.5 : null)),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => (i < 12 ? 0.6 : null)),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    expect(resolveDominantCause(payload)).toBe('managed');
  });

  it('defaults to background when split arrays are missing', () => {
    const payload = buildPayload();
    expect(resolveDominantCause(payload)).toBe('background');
  });

  it('lets the current bucket flip the dominant-cause judgment', () => {
    const payload = buildPayload({
      currentBucketIndex: 12,
      actualControlledKWh: Array.from({ length: 24 }, (_, i) => {
        if (i < 12) return 1.5;
        if (i === 12) return 0.0;
        return null;
      }),
      actualUncontrolledKWh: Array.from({ length: 24 }, (_, i) => {
        if (i < 12) return 0.6;
        if (i === 12) return 50.0;
        return null;
      }),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1.0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1.5),
    });
    // Buckets 0..11 alone would be managed-dominant (0.6/(1.5+0.6) = 0.286 vs
    // planned 0.6). Including the in-progress bucket 12 pushes the background
    // share past the planned threshold, flipping the cause to background.
    expect(resolveDominantCause(payload)).toBe('background');
  });
});

describe('resolveBudgetRemainingLine', () => {
  it('frames a positive remainder as consumption (used so far), not a second "left" number', () => {
    // Budget 60, remaining 7.7 → 52.3 kWh used so far. The delta chip is the
    // single "how much is left" answer; this line names USED instead.
    const payload = buildPayload({ remainingKWh: 7.7 });
    expect(resolveBudgetRemainingLine(payload)).toBe('52.3 kWh used so far today');
  });

  it('never restates the remainder as a second "left" number (the delta chip owns that)', () => {
    const line = resolveBudgetRemainingLine(buildPayload({ remainingKWh: 7.7 }));
    expect(line).not.toMatch(/left/i);
  });

  it('frames negative remaining as already-used overdraw', () => {
    const payload = buildPayload({ remainingKWh: -1.3 });
    expect(resolveBudgetRemainingLine(payload)).toBe('1.3 kWh over budget already used');
  });

  it('carries no cost figure — the estimate moved to the headline row', () => {
    const payload = buildPayload({
      remainingKWh: 7.7,
      priceShapingEnabled: true,
      price: Array.from({ length: 24 }, () => 100),
    });
    payload.state.projection = { endOfDayKWh: 58, endOfDayCostMinor: 9000, status: 'within' };
    expect(resolveBudgetRemainingLine(payload)).not.toMatch(/kr/);
  });
});

describe('resolveEstimatedCostHeadline', () => {
  it('sources the cost from the producer projection so kWh and cost share one forecast', () => {
    const payload = buildPayload({
      remainingKWh: 7.7,
      priceShapingEnabled: true,
      price: Array.from({ length: 24 }, () => 100),
    });
    // Producer projection cost in øre (9000 ÷ 100 = 90.00 kr), deliberately
    // distinct from the plan-based computeEstimatedCost (5520 øre = 55.20 kr).
    payload.state.projection = { endOfDayKWh: 58, endOfDayCostMinor: 9000, status: 'within' };
    expect(resolveEstimatedCostHeadline(payload, costDisplay)).toBe('≈ 90.00 kr');
  });

  it('renders no cost figure when the price scheme has no usable money unit', () => {
    const payload = buildPayload({
      remainingKWh: 7.7,
      priceShapingEnabled: true,
      price: Array.from({ length: 24 }, () => 100),
    });
    payload.state.projection = { endOfDayKWh: 58, endOfDayCostMinor: 9000, status: 'within' };
    // Flow/Homey placeholder scheme: empty unit → a unitless "≈ 90.00" would
    // be a number with no meaning, so the figure is suppressed entirely.
    expect(resolveEstimatedCostHeadline(payload, { unit: '', divisor: 1 })).toBeNull();
  });

  it('falls back to the plan-based estimate when the projection carries no cost', () => {
    const payload = buildPayload({
      remainingKWh: 7.7,
      priceShapingEnabled: true,
      price: Array.from({ length: 24 }, () => 100),
    });
    payload.state.projection = { endOfDayKWh: 58, endOfDayCostMinor: null, status: 'within' };
    // (12 past × 2.1 actual + 12 future × 2.5 planned) × 100 øre = 5520 → 55.20 kr.
    expect(resolveEstimatedCostHeadline(payload, costDisplay)).toBe('≈ 55.20 kr');
  });
});

describe('resolveHeroRecourse', () => {
  it('routes a background-driven over-budget day to Usage', () => {
    // Background dominates: actual background well above its planned share.
    const payload = buildPayload({ remainingKWh: -2 });
    payload.buckets.actualKWh = Array.from({ length: 24 }, () => 2.1);
    payload.buckets.actualUncontrolledKWh = Array.from({ length: 24 }, () => 2);
    payload.buckets.actualControlledKWh = Array.from({ length: 24 }, () => 0.1);
    payload.buckets.plannedKWh = Array.from({ length: 24 }, () => 1);
    payload.buckets.plannedUncontrolledKWh = Array.from({ length: 24 }, () => 0.4);
    expect(resolveHeroRecourse(payload, 'today', 'over')).toEqual({ label: 'Open Usage', action: 'usage' });
  });

  it('routes a managed-driven over-budget day to Adjust', () => {
    const payload = buildPayload({ remainingKWh: -2 });
    payload.buckets.actualKWh = Array.from({ length: 24 }, () => 2.1);
    payload.buckets.actualControlledKWh = Array.from({ length: 24 }, () => 2);
    payload.buckets.actualUncontrolledKWh = Array.from({ length: 24 }, () => 0.1);
    payload.buckets.plannedKWh = Array.from({ length: 24 }, () => 1);
    payload.buckets.plannedUncontrolledKWh = Array.from({ length: 24 }, () => 0.4);
    expect(resolveHeroRecourse(payload, 'today', 'over')).toEqual({ label: 'Adjust budget', action: 'adjust' });
  });

  it('renders no recourse unless the today view is actually over budget', () => {
    const payload = buildPayload({ remainingKWh: 5 });
    expect(resolveHeroRecourse(payload, 'today', 'within')).toBeNull();
    expect(resolveHeroRecourse(payload, 'today', 'tight')).toBeNull();
    expect(resolveHeroRecourse(payload, 'yesterday', 'over')).toBeNull();
    expect(resolveHeroRecourse(null, 'today', 'over')).toBeNull();
  });
});

describe('resolveConfidenceData', () => {
  const confidenceDebug = {
    confidenceRegularity: 0.82,
    confidenceAdaptability: 0.6,
    confidenceAdaptabilityInfluence: 0.3,
    confidenceWeightedControlledShare: 0.25,
    confidenceValidActualDays: 12,
    confidenceValidPlannedDays: 4,
    confidenceBootstrapLow: 0.45,
    confidenceBootstrapHigh: 0.75,
    profileBlendConfidence: 0.72,
  };

  it('labels high confidence at the upper threshold', () => {
    const payload = buildPayload({ confidence: 0.75, confidenceDebug });
    expect(resolveConfidenceData(payload, 'today', 'within')).toEqual({
      label: BUDGET_CONFIDENCE_LABEL_HIGH,
      percent: '75%',
      details: [
        { label: 'Usage days', value: '12' },
        { label: 'Forecasted days', value: '4' },
        { label: 'Usage regularity', value: BUDGET_CONFIDENCE_LABEL_HIGH },
        { label: 'Managed-device fit', value: BUDGET_CONFIDENCE_LABEL_MEDIUM },
      ],
    });
  });

  it('does not round the shown percent into the next band', () => {
    const payload = buildPayload({ confidence: 0.749 });
    expect(resolveConfidenceData(payload, 'today', 'within')).toMatchObject({
      label: BUDGET_CONFIDENCE_LABEL_MEDIUM,
      percent: '74%',
    });
  });

  it('labels medium confidence from the lower threshold', () => {
    const payload = buildPayload({ confidence: 0.45 });
    expect(resolveConfidenceData(payload, 'today', 'within')?.label).toBe(BUDGET_CONFIDENCE_LABEL_MEDIUM);
    expect(resolveConfidenceData(payload, 'today', 'within')?.percent).toBe('45%');
  });

  it('labels low confidence below the medium threshold', () => {
    const payload = buildPayload({ confidence: 0.44 });
    expect(resolveConfidenceData(payload, 'today', 'within')?.label).toBe(BUDGET_CONFIDENCE_LABEL_LOW);
  });

  it('shows the main value without details when debug data is missing', () => {
    const payload = buildPayload({ confidence: 0.72 });
    expect(resolveConfidenceData(payload, 'today', 'within')).toEqual({
      label: BUDGET_CONFIDENCE_LABEL_MEDIUM,
      percent: '72%',
      details: [],
    });
  });

  it('hides confidence when the value is missing', () => {
    const payload = buildPayload({ confidence: Number.NaN });
    expect(resolveConfidenceData(payload, 'today', 'within')).toBeNull();
  });

  it('hides confidence outside today', () => {
    const payload = buildPayload({ confidence: 0.72 });
    expect(resolveConfidenceData(payload, 'tomorrow', 'within')).toBeNull();
    expect(resolveConfidenceData(payload, 'yesterday', 'within')).toBeNull();
  });

  it('hides confidence when daily budget is off or no plan exists', () => {
    expect(resolveConfidenceData(buildPayload({ enabled: false }), 'today', 'noPlan')).toBeNull();
    expect(resolveConfidenceData(buildPayload({ confidence: 0.72 }), 'today', 'noPlan')).toBeNull();
  });

  it('hides confidence when persisted settings say budget is disabled', () => {
    const payload = resolvePlanPayload(buildPayload({ enabled: true, confidence: 0.72 }), false);
    expect(resolveConfidenceData(payload, 'today', 'within')).toBeNull();
  });
});

describe('resolveEffectiveLocalView', () => {
  it('honours the requested view when the budget feature is on', () => {
    expect(resolveEffectiveLocalView(true, 'plan', false)).toBe('plan');
    expect(resolveEffectiveLocalView(true, 'adjust', false)).toBe('adjust');
  });

  it('forces the adjust view when the feature is off so the enable toggle surfaces', () => {
    expect(resolveEffectiveLocalView(false, 'plan', false)).toBe('adjust');
    expect(resolveEffectiveLocalView(false, 'adjust', false)).toBe('adjust');
  });

  it('honours the weather view only while a readout is loaded', () => {
    expect(resolveEffectiveLocalView(true, 'weather', true)).toBe('weather');
    expect(resolveEffectiveLocalView(true, 'weather', false)).toBe('plan');
    expect(resolveEffectiveLocalView(false, 'weather', true)).toBe('adjust');
  });
});

describe('resolveComparisonDay', () => {
  const buildDayWithPrice = (price: Array<number | null>): DailyBudgetDayPayload => buildPayload({
    plannedKWh: Array.from({ length: 24 }, () => 1),
    price,
  });

  const wrapAsUiPayload = (
    todayDay: DailyBudgetDayPayload,
    tomorrowDay: DailyBudgetDayPayload | null,
  ): DailyBudgetUiPayload => ({
    days: {
      '2026-05-11': todayDay,
      ...(tomorrowDay ? { '2026-05-12': tomorrowDay } : {}),
    },
    todayKey: '2026-05-11',
    tomorrowKey: tomorrowDay ? '2026-05-12' : null,
    yesterdayKey: null,
  });

  const reliablePrice = Array.from({ length: 24 }, (_, i) => 0.5 + (i % 12) * 0.02);

  it('routes to tomorrow when both active and candidate have reliable tomorrow prices', () => {
    const today = buildDayWithPrice(reliablePrice);
    const tomorrow = buildDayWithPrice(reliablePrice);
    const active = wrapAsUiPayload(today, tomorrow);
    const candidate = wrapAsUiPayload(today, tomorrow);
    const result = resolveComparisonDay(active, candidate);
    expect(result.dayView).toBe('tomorrow');
    expect(result.activeDay).toBe(tomorrow);
    expect(result.candidateDay).toBe(tomorrow);
    // Anchor on the shared-domain constant so a runtime log quoting the
    // comparison label stays in lockstep with the UI byte-for-byte.
    expect(result.label).toBe(BUDGET_COMPARISON_SHOWING_TOMORROW);
  });

  it('falls back to today when tomorrow payload is missing', () => {
    const today = buildDayWithPrice(reliablePrice);
    const active = wrapAsUiPayload(today, null);
    const candidate = wrapAsUiPayload(today, null);
    const result = resolveComparisonDay(active, candidate);
    expect(result.dayView).toBe('today');
    expect(result.activeDay).toBe(today);
    expect(result.label).toBe(BUDGET_COMPARISON_SHOWING_TODAY);
  });

  it("falls back to today when tomorrow's prices are not reliable", () => {
    const today = buildDayWithPrice(reliablePrice);
    const tomorrowWithNullPrice = buildDayWithPrice(Array.from({ length: 24 }, () => null));
    const active = wrapAsUiPayload(today, tomorrowWithNullPrice);
    const candidate = wrapAsUiPayload(today, tomorrowWithNullPrice);
    const result = resolveComparisonDay(active, candidate);
    expect(result.dayView).toBe('today');
  });

  it('falls back to today when one side has tomorrow prices and the other does not', () => {
    const today = buildDayWithPrice(reliablePrice);
    const tomorrowReliable = buildDayWithPrice(reliablePrice);
    const tomorrowUnreliable = buildDayWithPrice(Array.from({ length: 24 }, () => null));
    const active = wrapAsUiPayload(today, tomorrowReliable);
    const candidate = wrapAsUiPayload(today, tomorrowUnreliable);
    const result = resolveComparisonDay(active, candidate);
    expect(result.dayView).toBe('today');
  });
});

describe('resolveAllocationWarning', () => {
  it('returns null when no allocation pressure is present', () => {
    const payload = buildPayload();
    expect(resolveAllocationWarning(payload)).toBeNull();
  });

  it('returns null when pressure is not constrained', () => {
    const payload = buildPayload();
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 12,
      plannedBudgetKWh: 12,
      unallocatedBudgetKWh: 0,
      saturationRatio: 0,
      constrained: false,
      powerLimitCeiling: { limit: 'capacity', maxFittingDailyBudgetKWh: 48 },
    };
    expect(resolveAllocationWarning(payload)).toBeNull();
  });

  it('quotes the fitting daily budget when usable capacity is known', () => {
    const payload = buildPayload({ budgetKWh: 60 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 12,
      plannedBudgetKWh: 4.5,
      unallocatedBudgetKWh: 7.5,
      saturationRatio: 0.375,
      constrained: true,
      powerLimitCeiling: { limit: 'capacity', maxFittingDailyBudgetKWh: 48 },
    };
    const result = resolveAllocationWarning(payload);
    expect(result?.title).toBe('Daily budget is too high for your peak demand target');
    expect(result?.title).not.toMatch(/hourly/i);
    expect(result?.body).toContain('peak demand target');
    expect(result?.body).not.toMatch(/hourly/i);
    expect(result?.body).toContain('60.0 kWh');
    expect(result?.body).toContain('48.0 kWh');
    expect(result?.body).toContain('shift usage to cheaper hours');
  });

  it('suppresses the warning when constrained but the configured budget is below the ceiling', () => {
    // `constrained` can fire on remaining-day saturation even when the configured
    // daily budget is below the full-day ceiling (e.g., budget burned early).
    // Lowering the setting would not help that case, so suppress the warning.
    const payload = buildPayload({ budgetKWh: 12 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 8,
      plannedBudgetKWh: 2,
      unallocatedBudgetKWh: 6,
      saturationRatio: 0.25,
      constrained: true,
      powerLimitCeiling: { limit: 'capacity', maxFittingDailyBudgetKWh: 48 },
    };
    expect(resolveAllocationWarning(payload)).toBeNull();
  });

  it('falls back to a generic body when usable capacity is unavailable', () => {
    const payload = buildPayload({ budgetKWh: 60 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 12,
      plannedBudgetKWh: 4.5,
      unallocatedBudgetKWh: 7.5,
      saturationRatio: 0.375,
      constrained: true,
      powerLimitCeiling: { limit: 'capacity', maxFittingDailyBudgetKWh: 0 },
    };
    const result = resolveAllocationWarning(payload);
    expect(result?.body).toContain('60.0 kWh');
    expect(result?.body).toContain('Lower the daily budget');
    expect(result?.body).toContain('peak demand target');
    expect(result?.body).not.toMatch(/hourly/i);
    expect(result?.body).not.toContain('48.0');
  });

  it('names the grid import limit, not the peak demand target, when its target sets the ceiling', () => {
    // Capacity limit off (or a grid limit below hard cap minus margin): the day's
    // ceiling is the grid import target, and blaming the hard cap would name a
    // limit that is not binding.
    const payload = buildPayload({ budgetKWh: 200 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 200,
      plannedBudgetKWh: 168,
      unallocatedBudgetKWh: 32,
      saturationRatio: 0.84,
      constrained: true,
      powerLimitCeiling: { limit: 'grid', maxFittingDailyBudgetKWh: 168 },
    };
    const result = resolveAllocationWarning(payload);
    expect(result?.title).toBe('Daily budget exceeds what your grid import limit can deliver');
    expect(result?.body).toContain('grid import limit');
    expect(result?.body).toContain('168.0 kWh');
    expect(`${result?.title} ${result?.body}`).not.toMatch(/peak demand target/i);
  });

  it('shows no limit warning when no power limit is enabled', () => {
    // Observed-peak caps can still leave the plan short, but with no power limit
    // there is no limit to blame and no ceiling to lower the budget to.
    const payload = buildPayload({ budgetKWh: 60 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 12,
      plannedBudgetKWh: 4.5,
      unallocatedBudgetKWh: 7.5,
      saturationRatio: 0.375,
      constrained: true,
      powerLimitCeiling: null,
    };
    expect(resolveAllocationWarning(payload)).toBeNull();
  });

  it('quotes the configured daily budget, not the remaining requestedBudgetKWh', () => {
    // requestedBudgetKWh is the remaining budget after consumption (see
    // computeAllocationPressure in lib/dailyBudget/dailyBudgetState.ts) — mid-day
    // it diverges from payload.budget.dailyBudgetKWh. The warning must show
    // the configured value so the user can match it to their setting.
    const payload = buildPayload({ budgetKWh: 60 });
    (payload.state as { allocationPressure?: unknown }).allocationPressure = {
      requestedBudgetKWh: 20,
      plannedBudgetKWh: 5,
      unallocatedBudgetKWh: 15,
      saturationRatio: 0.25,
      constrained: true,
      powerLimitCeiling: { limit: 'capacity', maxFittingDailyBudgetKWh: 48 },
    };
    const result = resolveAllocationWarning(payload);
    expect(result?.body).toContain('60.0 kWh');
    expect(result?.body).not.toContain('20.0 kWh');
  });

  it('returns null for null payload', () => {
    expect(resolveAllocationWarning(null)).toBeNull();
  });
});

describe('composeBudgetHeroOverBy', () => {
  it('formats positive overage to one decimal kWh', () => {
    expect(composeBudgetHeroOverBy(3.2)).toBe('Over by 3.2 kWh');
  });

  it('rounds to one decimal so the pill matches the displayed precision', () => {
    expect(composeBudgetHeroOverBy(1.27)).toBe('Over by 1.3 kWh');
  });

  it('falls back to a placeholder when the value is not finite', () => {
    expect(composeBudgetHeroOverBy(Number.NaN)).toBe('Over by -- kWh');
    expect(composeBudgetHeroOverBy(Number.POSITIVE_INFINITY)).toBe('Over by -- kWh');
  });
});

describe('split label helpers', () => {
  it('renders each side to one decimal with the canonical split word', () => {
    expect(composeManagedSplitLabel(12.46)).toBe('Managed 12.5 kWh');
    expect(composeBackgroundSplitLabel(18.74)).toBe('Background 18.7 kWh');
  });

  it('substitutes a placeholder for non-finite values instead of NaN', () => {
    expect(composeManagedSplitLabel(Number.NaN)).toBe('Managed -- kWh');
    expect(composeBackgroundSplitLabel(Number.NaN)).toBe('Background -- kWh');
  });
});

describe('resolveNoPlanLine', () => {
  it('asks the user to wait for tomorrow when the feature is on', () => {
    expect(resolveNoPlanLine('tomorrow', true)).toBe(BUDGET_NO_PLAN_TOMORROW_WAITING);
  });

  it('cites missing yesterday history when the feature is on', () => {
    expect(resolveNoPlanLine('yesterday', true)).toBe(BUDGET_NO_PLAN_YESTERDAY_WAITING);
  });

  it('announces today preparation when the feature is on', () => {
    expect(resolveNoPlanLine('today', true)).toBe(BUDGET_NO_PLAN_TODAY_PREPARING);
  });

  it('nudges to enable the feature for tomorrow when off', () => {
    expect(resolveNoPlanLine('tomorrow', false)).toBe(BUDGET_NO_PLAN_ENABLE_FOR_TOMORROW);
  });

  it('nudges to enable the feature for today/yesterday when off', () => {
    expect(resolveNoPlanLine('today', false)).toBe(BUDGET_NO_PLAN_ENABLE_FOR_TODAY);
    expect(resolveNoPlanLine('yesterday', false)).toBe(BUDGET_NO_PLAN_ENABLE_FOR_TODAY);
  });
});

describe('resolveTomorrowLine', () => {
  it('names the price shift when shaping is active', () => {
    expect(resolveTomorrowLine(true)).toBe(BUDGET_TOMORROW_PRICE_SHAPED);
  });

  it('falls back to the generic ready line when shaping is not active', () => {
    expect(resolveTomorrowLine(false)).toBe(BUDGET_TOMORROW_PLAN_READY);
  });
});

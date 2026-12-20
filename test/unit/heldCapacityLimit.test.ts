import {
  createHeldCapacityLimitRead, planningCeilingSchedule, planningPowerCeilingOver, powerLimitsAt, resolveHeldPowerLimits,
  resolveScheduledPowerLimits,
} from '../../lib/power/heldCapacityLimit';
import type { CapacityMonthPeak } from '../../lib/power/capacityPeak';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { gridLimitCeiling } from '../helpers/powerLimitSettings';

const SCALARS: CapacityScalarSettings = {
  capacityEnabled: true,
  gridImportLimitKw: 11, gridImportCeiling: { kind: 'on', limitKw: 11, source: 'grid_import_limit' },
  limitKw: 5,
  marginKw: 0.3,
  periodMinutes: 15,
  dryRun: false,
  followMonthPeak: true,
};
const PEAK_ABOVE: CapacityMonthPeak = { state: 'recorded', peakKw: 7.5, source: 'tracked' };

const configured = (scalars: CapacityScalarSettings) => ({
  capacityEnabled: scalars.capacityEnabled,
  gridImportLimitKw: scalars.gridImportLimitKw, gridImportCeiling: gridLimitCeiling(scalars.gridImportLimitKw),
  limitKw: scalars.limitKw,
  marginKw: scalars.marginKw,
  periodMinutes: scalars.periodMinutes,
  hardCapSource: 'configured',
  configuredLimitKw: scalars.limitKw,
});

describe('resolveHeldPowerLimits', () => {
  it('holds this month\'s peak once it is above the configured hard cap', () => {
    expect(resolveHeldPowerLimits(SCALARS, PEAK_ABOVE)).toEqual({
      capacityEnabled: true,
      gridImportLimitKw: 11, gridImportCeiling: { kind: 'on', limitKw: 11, source: 'grid_import_limit' },
      limitKw: 7.5,
      marginKw: 0.3,
      periodMinutes: 15,
      hardCapSource: 'month_peak',
      configuredLimitKw: 5,
    });
  });

  it('never moves the grid import limit or the margin', () => {
    const held = resolveHeldPowerLimits(SCALARS, { state: 'recorded', peakKw: 20, source: 'tracked' });
    expect(held.gridImportLimitKw).toBe(11);
    expect(held.marginKw).toBe(0.3);
  });

  it.each<[string, CapacityScalarSettings, CapacityMonthPeak]>([
    ['the switch is off', { ...SCALARS, followMonthPeak: false }, PEAK_ABOVE],
    ['the period is hourly', { ...SCALARS, periodMinutes: 60 }, PEAK_ABOVE],
    ['Capacity limit is off', { ...SCALARS, capacityEnabled: false }, PEAK_ABOVE],
    ['the month has no completed quarter', SCALARS, { state: 'no_completed_quarter' }],
    ['the peak is below the hard cap', SCALARS, { state: 'recorded', peakKw: 4.2, source: 'meter' }],
    ['the peak equals the hard cap', SCALARS, { state: 'recorded', peakKw: 5, source: 'tracked' }],
  ])('keeps the configured hard cap when %s', (_label, scalars, peak) => {
    expect(resolveHeldPowerLimits(scalars, peak)).toEqual(configured(scalars));
    const atMs = Date.parse('2026-09-30T21:58:00Z');
    expect(resolveScheduledPowerLimits(scalars, () => peak, 'Europe/Brussels', atMs).monthPeak)
      .toBeUndefined();
  });
});

describe('resolveScheduledPowerLimits', () => {
  it.each([
    ['Europe/Brussels', '2026-09-30T21:58:00Z', '2026-09-30T22:00:00Z'],
    ['Europe/Brussels', '2026-12-31T22:58:00Z', '2026-12-31T23:00:00Z'],
    ['Asia/Kolkata', '2026-12-31T18:28:00Z', '2026-12-31T18:30:00Z'],
  ])('uses the configured cap at local month-end in %s', (timeZone, now, monthEnd) => {
    const nowMs = Date.parse(now);
    const endsAtMs = Date.parse(monthEnd);
    const readPeak = vi.fn(() => PEAK_ABOVE);
    const limits = resolveScheduledPowerLimits(SCALARS, readPeak, timeZone, nowMs);

    expect(readPeak).toHaveBeenCalledWith(nowMs);
    expect(limits).toMatchObject({ limitKw: 5, monthPeak: { limitKw: 7.5, endsAtMs } });
    expect(powerLimitsAt(limits, endsAtMs - 1)).toMatchObject({ limitKw: 7.5, marginKw: 0.3, gridImportLimitKw: 11, gridImportCeiling: { kind: 'on', limitKw: 11, source: 'grid_import_limit' } });
    expect(powerLimitsAt(limits, endsAtMs).limitKw).toBe(5);
  });
});

describe('a monthly capacity choice in the schedule', () => {
  const choiceLimits = { ...SCALARS, periodMinutes: 60 as const, gridImportLimitKw: null,
    monthlyCapacityChoice: { startsAtMs: Date.parse('2026-10-31T23:00:00Z'),
      endsAtMs: Date.parse('2026-11-30T23:00:00Z'), limitKw: 9.9 } };
  it('applies the chosen cap until the Oslo month ends', () => {
    expect(powerLimitsAt(choiceLimits, Date.parse('2026-11-30T22:00:00Z')).limitKw).toBe(9.9);
    expect(powerLimitsAt(choiceLimits, Date.parse('2026-11-30T23:00:00Z')).limitKw).toBe(5);
    const schedule = planningCeilingSchedule(choiceLimits);
    expect(schedule.transitions(Date.parse('2026-11-30T22:00:00Z'), Date.parse('2026-12-01T00:00:00Z'))).toEqual([Date.parse('2026-11-30T23:00:00Z')]);
    expect(schedule.at(Date.parse('2026-11-30T22:00:00Z'))).toBeCloseTo(9.6);
    expect(schedule.at(Date.parse('2026-11-30T23:00:00Z'))).toBeCloseTo(4.7);
  });
});

describe('createHeldCapacityLimitRead', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves against the peak of the month it is read in', () => {
    vi.setSystemTime(Date.parse('2026-09-30T21:50:00.000Z'));
    const read = createHeldCapacityLimitRead({
      readScalars: () => SCALARS,
      readTracker: () => ({ capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 7.5 } }),
      readMeterPeak: () => null,
      readTimeZone: () => 'Europe/Brussels',
    });

    expect(read().limitKw).toBe(7.5);
    // Local midnight in Brussels: the September peak is no longer this month's.
    vi.setSystemTime(Date.parse('2026-09-30T22:00:00.000Z'));
    expect(read()).toEqual(configured(SCALARS));
  });

  it('holds the meter\'s own month peak when it is above the tracked one', () => {
    vi.setSystemTime(Date.parse('2026-09-17T10:08:00.000Z'));
    const read = createHeldCapacityLimitRead({
      readScalars: () => SCALARS,
      readTracker: () => ({ capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 5.5 } }),
      readMeterPeak: () => ({ peakKw: 6.8, observedAtMs: Date.parse('2026-09-04T19:00:00.000Z') }),
      readTimeZone: () => 'Europe/Brussels',
    });

    expect(read()).toMatchObject({ limitKw: 6.8, hardCapSource: 'month_peak', configuredLimitKw: 5 });
  });
});

describe('tariff capacity schedule', () => {
  it('splits every effective boundary and excludes Belgian and monthly choices', () => {
    const boundaries = [1000, 2000, 3000, 4000];
    const tariff = {
      fingerprint: 'calendar',
      at: (ms: number) => boundaries.filter((boundary) => boundary <= ms).length % 2 === 0 ? 3 : 9,
      transitions: () => boundaries,
    };
    const scalars = { ...SCALARS, monthlyCapacityChoice: { startsAtMs: 0, endsAtMs: 5000, limitKw: 10 } };
    const limits = resolveScheduledPowerLimits(scalars, () => PEAK_ABOVE, 'Europe/Stockholm', 0, tariff);
    expect(limits.periodMinutes).toBe(60);
    expect(limits.monthlyCapacityChoice).toBeUndefined();
    expect(limits.monthPeak).toBeUndefined();
    const schedule = planningCeilingSchedule(limits);
    expect(schedule.transitions(0, 5000)).toEqual(boundaries);
    expect(schedule.at(1000)).toBeCloseTo(8.7);
    expect(schedule.at(2000)).toBeCloseTo(2.7);
    expect(resolveHeldPowerLimits(scalars, PEAK_ABOVE, tariff, 2000).limitKw).toBe(3);
    expect(resolveHeldPowerLimits(scalars, PEAK_ABOVE, tariff, 1000).limitKw).toBe(9);
  });
  it('integrates a planning bucket spanning a transition instead of reading only its start', () => {
    const transition = 3_600_000;
    const tariff = {
      fingerprint: 'fixture',
      at: (ms: number) => ms < transition ? 3 : 9,
      transitions: () => [transition],
    };
    const limits = resolveScheduledPowerLimits({ ...SCALARS, marginKw: 0 }, () => PEAK_ABOVE, 'Asia/Kolkata', 0, tariff);
    expect(planningPowerCeilingOver(limits, transition - 1_800_000, transition + 1_800_000))
      .toEqual({ limit: 'capacity', kw: 6 });
  });
});

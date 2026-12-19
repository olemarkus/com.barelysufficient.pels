import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { TariffReadings } from '../../drivers/pels_insights/tariffReadings';
import { readingGroups } from '../../drivers/pels_insights/readings';
import type { PelsHost } from '../../lib/app/pelsHost';
import { resolveCurrentMonthCapacityPeak } from '../../lib/power/capacityPeak';
import { resolveNorwayMonthlyCapacity } from '../../lib/power/norwayMonthlyCapacity';
import { projectNorwayMonthHistory } from '../../lib/power/norwayMonthlyCapacityHistory';
import { PeakHoursTariffSchedule } from '../../lib/power/peakHoursTariffCalendar';
import { parseGridTariffCatalogue } from '../../lib/tariff/gridTariffCalendar';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { HomeOperatingMode } from '../../packages/contracts/src/homeOperatingMode';
import {
  GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME, goteborgTariffFixture,
} from '../helpers/goteborgTariffFixture';
import { partialDouble } from '../helpers/partialDouble';
import { pelsHostDouble } from '../helpers/pelsHostDouble';

const scalars: CapacityScalarSettings = {
  limitKw: 5, marginKw: 0.2, periodMinutes: 60, capacityEnabled: true,
  gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, followMonthPeak: false, dryRun: false,
};

function device(ids: string[], host: PelsHost, mode: () => HomeOperatingMode | undefined = () => 'metered') {
  const values = new Map<string, number | boolean | null>();
  const installed = new Set(ids);
  const enqueue = vi.fn();
  const readings = new TariffReadings(host, id => installed.has(id), async (id, value) => {
    values.set(id, value);
  }, enqueue, mode);
  onTestFinished(() => readings.destroy());
  return { readings, values, installed, enqueue };
}

const accepted = () => partialDouble<PelsHost['capacitySettingsStore']>({ hasAcceptedScalars: () => true });

describe('PELS Insights tariff readings', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('uses the Oslo peaks, including the running hour, and resets at the billing month boundary', async () => {
    vi.setSystemTime(new Date('2026-09-30T21:59:59Z'));
    const buckets: Record<string, number> = { '2026-09-01T10:00:00Z': 3, '2026-09-30T21:00:00Z': 6 };
    const host = pelsHostDouble({
      getCapacityScalars: () => scalars,
      capacitySettingsStore: accepted(),
      getTimeZone: () => 'UTC',
      readNorwayMonthlyCapacity: () => resolveNorwayMonthlyCapacity(
        projectNorwayMonthHistory({ buckets }, Date.now()),
        { identity: 'grid', boundariesKw: [0, 2, 5], thresholdIncluded: true }, scalars, 5, Date.now(),
      ),
    });
    const { readings, values, enqueue } = device(readingGroups.monthlyCapacity, host);
    await readings.refresh();
    expect(Object.fromEntries(values)).toEqual({
      pels_monthly_average: null, pels_tier_lower: 2, pels_tier_upper: 5,
      pels_daily_peak_1: 6, pels_daily_peak_2: 3, pels_daily_peak_3: null,
    });
    buckets['2026-09-02T10:00:00Z'] = 9;
    await readings.refresh();
    expect(Object.fromEntries(values)).toEqual({
      pels_monthly_average: 6, pels_tier_lower: 5, pels_tier_upper: null,
      pels_daily_peak_1: 9, pels_daily_peak_2: 6, pels_daily_peak_3: 3,
    });
    vi.advanceTimersByTime(1_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await readings.refresh();
    expect([...values.values()]).toEqual([null, null, null, null, null, null]);
  });

  it('follows the higher meter peak, holds during unavailable reads and clears at local month rollover', async () => {
    vi.setSystemTime(new Date('2026-09-30T18:29:59Z'));
    const settings = { ...scalars, periodMinutes: 15 as const, followMonthPeak: true };
    const observedAtMs = Date.now();
    const detach = vi.fn();
    const subscribe = vi.fn((_listener: () => void) => detach);
    const zone = 'Asia/Kolkata';
    const host = pelsHostDouble({
      getCapacityScalars: () => settings,
      capacitySettingsStore: accepted(),
      getTimeZone: () => zone,
      subscribeMeterMonthlyPeak: subscribe,
      getCurrentMonthCapacityPeak: (now: number) => resolveCurrentMonthCapacityPeak(
        { capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4 } }, { observedAtMs, peakKw: 6 }, zone, now,
      ),
    });
    let mode: HomeOperatingMode | undefined = 'metered';
    const { readings, values, enqueue, installed } = device(readingGroups.monthPeak, host, () => mode);
    await readings.refresh();
    expect(Object.fromEntries(values)).toEqual({ pels_month_peak: 6, pels_following_month_peak: true });
    subscribe.mock.calls[0][0]();
    expect(enqueue).toHaveBeenCalledTimes(1);
    values.clear();
    mode = undefined;
    await readings.refresh();
    expect(values.size).toBe(0);
    mode = 'metered';
    settings.followMonthPeak = false;
    await readings.refresh();
    expect(Object.fromEntries(values)).toEqual({ pels_month_peak: 6, pels_following_month_peak: null });
    settings.followMonthPeak = true;
    vi.advanceTimersByTime(1_000);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await readings.refresh();
    expect(Object.fromEntries(values)).toEqual({ pels_month_peak: null, pels_following_month_peak: false });
    expect(subscribe).toHaveBeenCalledTimes(1);
    installed.clear();
    await readings.refresh();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('queues tariff changes at equal targets and clears the reading when coverage ends', async () => {
    const companyOrgNo = GOTEBORG_TEST_COMPANY_ORG_NO;
    const schedule = new PeakHoursTariffSchedule(
      parseGridTariffCatalogue(goteborgTariffFixture(), companyOrgNo, 'fetch'),
      { kind: 'peakHours', companyOrgNo, tariffName: GOTEBORG_TEST_TARIFF_NAME, peakLimitKw: 5 }, 5,
    );
    const host = pelsHostDouble({
      getCapacityScalars: () => scalars,
      capacitySettingsStore: partialDouble<PelsHost['capacitySettingsStore']>({
        hasAcceptedScalars: () => true,
        readPeakHours: (_, now) => schedule.readPeakHours(now),
      }),
    });
    let mode: HomeOperatingMode = 'metered';
    const { readings, values, enqueue } = device(readingGroups.peakHours, host, () => mode);
    vi.setSystemTime(new Date('2026-12-07T06:59:59+01:00'));
    await readings.refresh();
    expect(values.get('pels_peak_hours')).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await readings.refresh();
    expect(values.get('pels_peak_hours')).toBe(true);
    mode = 'price_only';
    await readings.refresh();
    expect(values.get('pels_peak_hours')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    mode = 'metered';
    vi.setSystemTime(new Date('2026-12-31T23:59:59+01:00'));
    await readings.refresh();
    vi.advanceTimersByTime(1_000);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await readings.refresh();
    expect(values.get('pels_peak_hours')).toBeNull();
    readings.destroy();
    values.clear();
    await readings.refresh();
    expect(values.size).toBe(0);
  });
});

it('retries failed reads and still clears sibling readings if a write fails', async () => {
  vi.useFakeTimers();
  const read = vi.fn<PelsHost['readNorwayMonthlyCapacity']>()
    .mockImplementationOnce(() => { throw new Error('Owner unavailable'); })
    .mockReturnValue({ state: 'unavailable', reason: 'grid_company' });
  const host = pelsHostDouble({
    getCapacityScalars: () => scalars,
    capacitySettingsStore: accepted(),
    readNorwayMonthlyCapacity: read,
  });
  const write = vi.fn<ConstructorParameters<typeof TariffReadings>[2]>()
    .mockRejectedValueOnce(new Error('SDK failed')).mockResolvedValue(undefined);
  const enqueue = vi.fn();
  const readings = new TariffReadings(host, id => readingGroups.monthlyCapacity.includes(id), write,
    enqueue, () => 'metered');
  onTestFinished(() => {
    readings.destroy();
    vi.useRealTimers();
  });
  await expect(readings.refresh()).rejects.toThrow('Owner unavailable');
  vi.advanceTimersByTime(30_000);
  expect(enqueue).toHaveBeenCalledTimes(1);
  await expect(readings.refresh()).rejects.toThrow('SDK failed');
  expect(write).toHaveBeenCalledWith('pels_daily_peak_3', null);
  vi.advanceTimersByTime(30_000);
  expect(enqueue).toHaveBeenCalledTimes(2);
});

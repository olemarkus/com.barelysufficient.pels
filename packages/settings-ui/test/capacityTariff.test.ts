import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapacityTariffStatus } from '../../contracts/src/capacityTariff.ts';
import {
  goteborgChargeableTargetKw,
  resolveCapacityTariffSelection,
} from '../../shared-domain/src/settings/capacityTariff.ts';
import { classifyCapacityTariffStatus } from '../src/ui/capacityTariffRead.ts';
import { formatTariffCoverage, formatTariffNextTransition } from '../src/ui/capacityTariffCopy.ts';
import { recommendedDailyMaxHint, resolveBudgetDayHours } from '../src/ui/budgetLimitSummary.ts';

const selection = { kind: 'goteborg', productCode: 'GN6KW', chargeableLimitKw: 3 } as const;
const now = Date.parse('2026-03-30T16:00:00Z');
const status: Extract<CapacityTariffStatus, { kind: 'goteborg' }> = {
  kind: 'goteborg',
  selection,
  currentLimitKw: 3,
  nextTransition: { atMs: Date.parse('2026-03-30T19:00:00Z'), limitKw: 6 },
  coverage: { kind: 'covered', endsAtMs: Date.parse('2026-12-31T23:00:00Z') },
};

describe('Göteborg tariff settings and readout', () => {
  it('accepts only supported static products and positive finite targets', () => {
    expect(resolveCapacityTariffSelection(selection)).toEqual(selection);
    expect(resolveCapacityTariffSelection({ kind: 'none' })).toEqual({ kind: 'none' });
    expect(resolveCapacityTariffSelection({ ...selection, productCode: 'dynamic' })).toBeNull();
    for (const chargeableLimitKw of [0, -1, Infinity, NaN, '3']) {
      expect(resolveCapacityTariffSelection({ ...selection, chargeableLimitKw })).toBeNull();
    }
    expect(goteborgChargeableTargetKw(9, { ...selection, chargeableLimitKw: 9 })).toBe(6);
  });

  it('uses producer-resolved effective limits and displays the summer-time transition', () => {
    expect(classifyCapacityTariffStatus(status)).toEqual(status);
    expect(formatTariffNextTransition(status, now, 'Europe/Stockholm')).toBe('Until 21:00, then 6 kW.');
    expect(formatTariffCoverage(status, 'Europe/Stockholm')).toContain('1 Jan 2027');
  });

  it('explains missing coverage without suggesting that a higher target will return', () => {
    const uncovered = { ...status, coverage: { kind: 'uncovered' }, nextTransition: null } as const;
    expect(classifyCapacityTariffStatus(uncovered)).toEqual(uncovered);
    expect(formatTariffCoverage(uncovered, 'Europe/Stockholm')).toContain('lower target');
    expect(formatTariffNextTransition(uncovered, now, 'Europe/Stockholm')).toBe('No change in target scheduled.');
    expect(classifyCapacityTariffStatus({ ...status, currentLimitKw: NaN })).toBeUndefined();
    expect(classifyCapacityTariffStatus({ ...status, coverage: { kind: 'covered' } })).toBeUndefined();
    expect(classifyCapacityTariffStatus({ ...status, nextTransition: { atMs: now, limitKw: '9' } })).toBeUndefined();
  });

  it('uses the integrated daily cap rather than multiplying a scalar rate by 24', () => {
    const scalar = { limit: 'capacity', kw: 9 } as const;
    expect(recommendedDailyMaxHint(scalar, { limit: 'capacity', maxFittingDailyBudgetKWh: 115 }, 23))
      .toContain('115.0 kWh');
    expect(recommendedDailyMaxHint(scalar, null, 23)).toBeNull();
    expect(recommendedDailyMaxHint(scalar, undefined, 24)).toContain('216.0 kWh');
  });

  it('sizes a normal limit using the local day, including DST and before a budget snapshot exists', () => {
    const timeZone = 'Europe/Stockholm';
    const spring = Date.parse('2026-03-29T12:00:00Z');
    const autumn = Date.parse('2026-10-25T12:00:00Z');
    expect(resolveBudgetDayHours('today', spring, timeZone)).toBe(23);
    expect(resolveBudgetDayHours('today', autumn, timeZone)).toBe(25);
    expect(resolveBudgetDayHours('tomorrow', spring, timeZone)).toBe(24);
    expect(resolveBudgetDayHours('yesterday', autumn, timeZone)).toBe(24);
    const grid = { limit: 'grid', kw: 5 } as const;
    expect(recommendedDailyMaxHint(grid, undefined, 23)).toContain('115.0 kWh');
    expect(recommendedDailyMaxHint(grid, undefined, 25)).toContain('125.0 kWh');
    expect(recommendedDailyMaxHint(grid, undefined, null)).toBeNull();
  });
});

const { setSetting, showToast, showToastError } = vi.hoisted(() => ({
  setSetting: vi.fn<(key: string, value: unknown) => Promise<void>>().mockResolvedValue(undefined),
  showToast: vi.fn(async () => undefined),
  showToastError: vi.fn(async () => undefined),
}));
vi.mock('../src/ui/homey.ts', () => ({
  getHomeyTimezone: () => 'Europe/Stockholm',
  setSetting,
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast, showToastError }));

const field = (suffix: string) => document.getElementById(`settings-capacity-${suffix}`) as HTMLElement & {
  value: string; disabled: boolean;
};

describe('tariff form', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = [
      '<md-filled-select id="settings-capacity-tariff"></md-filled-select>',
      '<small id="settings-capacity-tariff-hint"></small>',
      '<span id="settings-capacity-tariff-status-label"></span>',
      '<md-filled-select id="settings-capacity-tariff-product"></md-filled-select>',
      '<md-filled-text-field id="settings-capacity-tariff-target"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-limit"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-margin"></md-filled-text-field>',
      '<md-filled-button id="settings-capacity-tariff-save"></md-filled-button>',
      '<div id="settings-capacity-tariff-fields" hidden></div>',
      '<div id="settings-capacity-tariff-save-row" hidden></div>',
      '<div id="settings-capacity-tariff-status" hidden></div>',
      '<span id="settings-capacity-tariff-current"></span>',
      '<span id="settings-capacity-tariff-next"></span>',
      '<span id="settings-capacity-tariff-coverage"></span>',
    ].join('');
    field('limit').value = '9';
    field('margin').value = '0.2';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('writes only an explicitly completed tariff selection and displays the clamped readout', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    expect(field('tariff').value).toBe('none');
    expect(field('tariff-fields').hidden).toBe(true);
    const refresh = vi.fn(async () => { controls.syncCapacityTariffStatus(status); });
    controls.initCapacityTariffControls(refresh);
    field('tariff').value = 'goteborg';
    field('tariff').dispatchEvent(new Event('change'));
    expect(field('tariff-fields').hidden).toBe(false);
    expect(field('tariff-save').disabled).toBe(true);
    field('tariff-product').value = 'GN6KW';
    field('tariff-product').dispatchEvent(new Event('change'));
    field('tariff-target').value = '3';
    field('tariff-target').dispatchEvent(new Event('input'));
    expect(field('tariff-save').disabled).toBe(false);
    expect(setSetting).not.toHaveBeenCalled();
    await controls.saveCapacityTariff(refresh);
    expect(setSetting.mock.calls).toEqual([['capacity_tariff', selection]]);
    expect(field('tariff-current').textContent).toBe('3 kW');
    expect(field('tariff-next').textContent).toBe('Until 21:00, then 6 kW.');
    expect(field('tariff-save-row').hidden).toBe(true);
    controls.syncCapacityTariffStatus(undefined);
    expect(field('tariff-status-label').textContent).toBe('Last known effective target');
    expect(field('tariff-hint').textContent).toContain('unavailable');
    expect(controls.isCapacityTariffStatusFresh()).toBe(false);
    controls.syncCapacityTariffStatus({ kind: 'none' }, false);
    expect(field('tariff').value).toBe('goteborg');
  });

  it('keeps an unfinished draft across a calendar refresh and rejects a too-large safety margin', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(status);
    field('tariff-target').value = '0.1';
    controls.syncCapacityTariffStatus({ ...status, nextTransition: null });
    expect(field('tariff-target').value).toBe('0.1');
    await controls.saveCapacityTariff(async () => undefined);
    expect(setSetting).not.toHaveBeenCalled();
    expect(showToastError).toHaveBeenCalled();
  });
});

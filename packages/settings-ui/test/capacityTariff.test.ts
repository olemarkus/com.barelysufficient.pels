import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapacityTariffStatus } from '../../contracts/src/capacityTariff.ts';
import {
  peakHoursTargetKw,
  resolveCapacityTariffSelection,
} from '../../shared-domain/src/settings/capacityTariff.ts';
import { classifyCapacityTariffCatalogue, classifyCapacityTariffStatus } from '../src/ui/capacityTariffRead.ts';
import {
  formatOverviewPeakHoursTarget, formatTariffCoverage, formatTariffNextTransition, resolveCapacityTariffNotice,
} from '../src/ui/capacityTariffCopy.ts';
import { recommendedDailyMaxHint, resolveBudgetDayHours } from '../src/ui/budgetLimitSummary.ts';

const companyOrgNo = '123456-7890';
const tariffName = 'Residential hourly peaks';
const selection = { kind: 'peakHours', companyOrgNo, tariffName, peakLimitKw: 3 } as const;
const now = Date.parse('2026-03-30T16:00:00Z');
const status: Extract<CapacityTariffStatus, { kind: 'peakHours' }> = {
  kind: 'peakHours', selection,
  currentLimitKw: 3,
  nextTransition: { atMs: Date.parse('2026-03-30T19:00:00Z'), limitKw: 9 },
  coverage: { kind: 'covered', endsAtMs: Date.parse('2026-12-31T23:00:00Z') },
  peakHoursDescription: 'Weekdays, 08:00–21:00',
  tariffNameListed: true,
};
const directory = {
  capacityTariffCatalogue: {
    kind: 'directory',
    companies: [
      { companyOrgNo, companyName: 'First grid company' },
    ],
  },
};
const companyCatalogue = (orgNo: string, name: string) => ({
  capacityTariffCatalogue: { kind: 'company', companyOrgNo: orgNo, tariffs: [{ tariffName: name, hasPeakHours: true }] },
});

describe('Swedish peak-hours tariff settings and readout', () => {
  it('labels the held target and suppresses mismatched or expired transition details', () => {
    const format = (read: typeof status, heldKw: number, atMs = now) =>
      formatOverviewPeakHoursTarget(read, heldKw, 9, atMs, 'Europe/Stockholm');
    expect(format(status, 3)).toBe('Peak hours · 3 kW hourly average. Until 21:00, then 9 kW.');
    expect(format(status, 9)).toBe('Peak demand target this hour · 9 kW hourly average.');
    expect(format(status, 3, status.nextTransition!.atMs)).toBe('Peak demand target this hour · 3 kW hourly average.');
    expect(format({ ...status, currentLimitKw: 9, nextTransition: null }, 9))
      .toBe('Outside peak hours · 9 kW hourly average.');
    expect(format({ ...status, coverage: { kind: 'uncovered' } }, 3))
      .toBe('Peak demand target this hour · 3 kW hourly average.');
  });

  it('accepts a complete company/tariff identity and positive finite targets', () => {
    expect(resolveCapacityTariffSelection(selection)).toEqual({ kind: 'peakHours', peakLimitKw: 3 });
    expect(resolveCapacityTariffSelection({ kind: 'none' })).toEqual({ kind: 'none' });
    for (const peakLimitKw of [0, -1, Infinity, NaN, '3']) {
      expect(resolveCapacityTariffSelection({ ...selection, peakLimitKw })).toBeNull();
    }
    expect(peakHoursTargetKw(5, { ...selection, peakLimitKw: 9 })).toBe(5);
  });

  it('validates directory/company payloads, including successful empty lists', () => {
    expect(classifyCapacityTariffCatalogue(directory)).toEqual(directory.capacityTariffCatalogue);
    const company = companyCatalogue(companyOrgNo, tariffName);
    expect(classifyCapacityTariffCatalogue(company)).toEqual(company.capacityTariffCatalogue);
    expect(classifyCapacityTariffCatalogue({ capacityTariffCatalogue: { kind: 'directory', companies: [] } }))
      .toEqual({ kind: 'directory', companies: [] });
    expect(classifyCapacityTariffCatalogue(companyCatalogue('invalid', tariffName))).toBeUndefined();
    expect(classifyCapacityTariffCatalogue(companyCatalogue(companyOrgNo, ''))).toBeUndefined();
  });

  it('uses producer-resolved effective limits and displays the summer-time transition', () => {
    expect(classifyCapacityTariffStatus(status)).toEqual(status);
    expect(formatTariffNextTransition(status, now, 'Europe/Stockholm')).toBe('Until 21:00, then 9 kW.');
    expect(formatTariffCoverage(status, 'Europe/Stockholm')).toContain('1 Jan 2027');
  });

  it('explains missing coverage without suggesting that a higher target will return', () => {
    const uncovered = {
      ...status, coverage: { kind: 'uncovered' }, nextTransition: null,
      tariffNameListed: null, peakHoursDescription: null,
    } as const;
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

const mocks = vi.hoisted(() => ({
  setSetting: vi.fn<(key: string, value: unknown) => Promise<void>>().mockResolvedValue(undefined),
  showToast: vi.fn(async () => undefined),
  showToastError: vi.fn(async () => undefined),
  scope: { selectedHomeId: 'main' },
  state: { activePanel: 'limits' },
  publishSetupPeakHoursTariffAvailable: vi.fn(),
}));
vi.mock('../src/ui/homey.ts', () => ({
  getHomeyTimezone: () => 'Europe/Stockholm',
  setSetting: mocks.setSetting,
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast: mocks.showToast, showToastError: mocks.showToastError }));
vi.mock('../src/ui/setupPathFacts.ts', () => ({
  publishSetupPeakHoursTariffAvailable: mocks.publishSetupPeakHoursTariffAvailable,
}));
vi.mock('../src/ui/homeScope.ts', () => ({
  getHomeScope: () => mocks.scope,
  subscribeToHomeScope: vi.fn(),
}));
vi.mock('../src/ui/state.ts', () => ({ state: mocks.state }));

const available: CapacityTariffStatus = {
  kind: 'available', coverage: status.coverage, peakHoursDescription: status.peakHoursDescription, tariffNameListed: true,
};
const field = (suffix: string) => document.getElementById(`settings-capacity-${suffix}`) as HTMLElement & {
  value: string; selected: boolean; disabled: boolean;
};
const setTarget = (value: string): void => {
  const input = field('tariff-target');
  input.value = value;
  input.dispatchEvent(new Event('input'));
};
const toggle = (enabled: boolean): void => {
  const element = field('tariff');
  element.selected = enabled;
  element.dispatchEvent(new Event('change'));
};

describe('peak hours target settings', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(document, 'addEventListener');
    mocks.scope.selectedHomeId = 'main';
    mocks.state.activePanel = 'limits';
    document.body.innerHTML = [
      '<div id="settings-capacity-tariff-section" hidden></div>',
      '<md-switch id="settings-capacity-tariff"></md-switch>',
      '<md-switch id="settings-capacity-enabled"></md-switch>',
      '<small id="settings-capacity-tariff-hint"></small>',
      '<span id="settings-capacity-tariff-status-label"></span>',
      '<md-filled-text-field id="settings-capacity-tariff-target"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-limit"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-margin"></md-filled-text-field>',
      '<md-filled-button id="settings-capacity-tariff-save"></md-filled-button>',
      '<div id="settings-capacity-tariff-target-row" hidden></div>',
      '<div id="settings-capacity-tariff-save-row" hidden></div>',
      '<div id="settings-capacity-tariff-status" hidden></div>',
      '<span id="settings-capacity-tariff-current"></span>',
      '<span id="settings-capacity-tariff-next"></span>',
      '<div id="settings-capacity-tariff-window" hidden><small id="settings-capacity-tariff-peak-hours"></small></div>',
      '<span id="settings-capacity-tariff-coverage"></span>',
      '<span id="settings-capacity-tariff-listing"></span>',
    ].join('');
    field('enabled').selected = true;
    field('limit').value = '9';
    field('margin').value = '0.2';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });

  afterEach(() => {
    for (const [type, listener] of vi.mocked(document.addEventListener).mock.calls) {
      if (type === 'pels:tab-shown') document.removeEventListener(type, listener);
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('offers the switch only when the runtime made the selected tariff eligible', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.initCapacityTariffControls(async () => undefined);
    controls.syncCapacityTariffStatus({ kind: 'none' });
    expect(field('tariff-section').hidden).toBe(true);
    field('enabled').selected = false;
    controls.syncCapacityTariffStatus(available);
    expect(field('tariff-section').hidden).toBe(false);
    expect(field('tariff-status').hidden).toBe(true);
    expect(field('tariff-window').hidden).toBe(false);
    expect(field('tariff-peak-hours').textContent).toBe(available.peakHoursDescription);
    expect(mocks.publishSetupPeakHoursTariffAvailable).toHaveBeenLastCalledWith(true);
    mocks.scope.selectedHomeId = 'area';
    document.dispatchEvent(new Event('pels:tab-shown'));
    expect(field('tariff-section').hidden).toBe(true);
    expect(field('tariff-window').hidden).toBe(true);
  });

  it('opens a blank peak hours draft after Peak demand target is turned on', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(available);
    controls.initCapacityTariffControls(async () => undefined);
    const input = field('tariff-target');
    input.scrollIntoView = vi.fn();
    input.tabIndex = -1;

    controls.openPeakHoursTargetDraft();

    expect(field('tariff-target-row').hidden).toBe(false);
    expect(field('tariff-save').disabled).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(controls.prepareTariffDraftForContinue).toThrow('Save the peak-hours settings before continuing.');
    expect(mocks.setSetting).not.toHaveBeenCalled();
    toggle(false);
    expect(controls.prepareTariffDraftForContinue).not.toThrow();
  });

  it('saves only the peak target and preserves the guided setup draft guard', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(available);
    const refresh = vi.fn(async () => { controls.syncCapacityTariffStatus(status); });
    controls.initCapacityTariffControls(refresh);
    toggle(true);
    expect(field('tariff-target-row').hidden).toBe(false);
    expect(field('tariff-save').disabled).toBe(true);
    setTarget('3');
    expect(field('tariff-save').disabled).toBe(false);
    expect(controls.prepareTariffDraftForContinue).toThrow('Save the peak-hours settings before continuing.');
    await controls.saveCapacityTariff(refresh);
    expect(mocks.setSetting.mock.calls).toEqual([['capacity_tariff', { kind: 'peakHours', peakLimitKw: 3 }]]);
    expect(field('tariff-current').textContent).toBe('3 kW');
    expect(field('tariff-next').textContent).toBe('Until 21:00, then 9 kW.');
    expect(field('tariff-peak-hours').textContent).toBe(status.peakHoursDescription);
    expect(field('tariff-save-row').hidden).toBe(true);
  });

  it('allows explicitly switching off a saved tariff during missing calendar coverage', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    const uncovered = { ...status, coverage: { kind: 'uncovered' }, nextTransition: null, tariffNameListed: false } as const;
    controls.syncCapacityTariffStatus(uncovered);
    const refresh = vi.fn(async () => { controls.syncCapacityTariffStatus({ kind: 'none' }); });
    controls.initCapacityTariffControls(refresh);
    expect(field('tariff-listing').textContent).toBe(resolveCapacityTariffNotice(uncovered, true)?.body);
    expect(field('tariff-coverage').hidden).toBe(true);
    controls.syncCapacityTariffStatus(undefined);
    expect(field('tariff-listing').textContent).toBe(resolveCapacityTariffNotice(uncovered, false)?.body);
    toggle(false);
    await controls.saveCapacityTariff(refresh);
    expect(mocks.setSetting.mock.calls).toEqual([['capacity_tariff', { kind: 'none' }]]);
  });

  it('keeps a draft across calendar refresh and guards the safety margin', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(status);
    controls.initCapacityTariffControls(async () => undefined);
    setTarget('0.1');
    controls.syncCapacityTariffStatus({ ...status, nextTransition: null });
    expect(field('tariff-target').value).toBe('0.1');
    await controls.saveCapacityTariff(async () => undefined);
    expect(mocks.setSetting).not.toHaveBeenCalled();
    expect(mocks.showToastError).toHaveBeenCalled();
  });
});

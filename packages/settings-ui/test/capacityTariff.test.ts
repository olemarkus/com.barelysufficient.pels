import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapacityTariffStatus } from '../../contracts/src/capacityTariff.ts';
import type { SettingsUiHubMarketRead } from '../../contracts/src/settingsUi/webApp.ts';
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
const secondOrgNo = '234567-8901';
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
const directoryUri = '/ui_power?capacityTariffs=options';
const companyUri = (orgNo: string): string => `${directoryUri}&companyOrgNo=${orgNo}`;
const directory = {
  capacityTariffCatalogue: {
    kind: 'directory',
    companies: [
      { companyOrgNo, companyName: 'First grid company' },
      { companyOrgNo: secondOrgNo, companyName: 'Second grid company' },
    ],
  },
};
const companyCatalogue = (orgNo: string, name: string) => ({
  capacityTariffCatalogue: { kind: 'company', companyOrgNo: orgNo, tariffs: [{ tariffName: name }] },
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
    expect(resolveCapacityTariffSelection(selection)).toEqual(selection);
    expect(resolveCapacityTariffSelection({ kind: 'none' })).toEqual({ kind: 'none' });
    expect(resolveCapacityTariffSelection({ ...selection, companyOrgNo: 'invalid' })).toBeNull();
    expect(resolveCapacityTariffSelection({ ...selection, tariffName: '' })).toBeNull();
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
  callApi: vi.fn<(method: string, uri: string) => Promise<unknown>>(),
  setSetting: vi.fn<(key: string, value: unknown) => Promise<void>>().mockResolvedValue(undefined),
  showToast: vi.fn(async () => undefined),
  showToastError: vi.fn(async () => undefined),
  market: { state: 'resolved', country: 'SE' } as SettingsUiHubMarketRead,
  marketListener: undefined as (() => void) | undefined,
  scope: { selectedHomeId: 'main' },
  scopeListener: undefined as (() => void) | undefined,
  state: { activePanel: 'limits' },
}));
vi.mock('../src/ui/homey.ts', () => ({
  getHomeyTimezone: () => 'Europe/Stockholm',
  callApi: mocks.callApi,
  setSetting: mocks.setSetting,
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast: mocks.showToast, showToastError: mocks.showToastError }));
vi.mock('../src/ui/setupPathFacts.ts', () => ({
  readSetupMarket: () => mocks.market,
  onSetupPathChange: (listener: () => void) => { mocks.marketListener = listener; },
}));
vi.mock('../src/ui/homeScope.ts', () => ({
  getHomeScope: () => mocks.scope,
  isHomeScopeHealthy: () => true,
  subscribeToHomeScope: (listener: () => void) => { mocks.scopeListener = listener; },
}));
vi.mock('../src/ui/state.ts', () => ({ state: mocks.state }));

const field = (suffix: string) => document.getElementById(`settings-capacity-${suffix}`) as HTMLElement & {
  value: string; selected: boolean; disabled: boolean;
};
const change = (suffix: string, value: string, event = 'change'): void => {
  const element = field(suffix);
  element.value = value;
  element.dispatchEvent(new Event(event));
};
const toggle = (enabled: boolean): void => {
  const element = field('tariff');
  element.selected = enabled;
  element.dispatchEvent(new Event('change'));
};
const selectCompany = async (orgNo = companyOrgNo): Promise<void> => {
  await vi.waitFor(() => expect(field('tariff-company').disabled).toBe(false));
  change('tariff-company', orgNo);
  await vi.waitFor(() => expect(field('tariff-name').disabled).toBe(false));
};

describe('tariff form', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(document, 'addEventListener');
    mocks.marketListener = undefined;
    mocks.scopeListener = undefined;
    mocks.market = { state: 'resolved', country: 'SE' };
    mocks.scope.selectedHomeId = 'main';
    mocks.state.activePanel = 'limits';
    mocks.callApi.mockReset().mockImplementation(async (...[, uri]) => (
      uri === directoryUri ? directory
        : companyCatalogue(uri === companyUri(companyOrgNo) ? companyOrgNo : secondOrgNo,
          uri === companyUri(companyOrgNo) ? tariffName : 'Second tariff')
    ));
    document.body.innerHTML = [
      '<div id="settings-capacity-tariff-section" hidden></div>',
      '<md-switch id="settings-capacity-tariff"></md-switch>',
      '<md-switch id="settings-capacity-enabled"></md-switch>',
      '<small id="settings-capacity-tariff-hint"></small>',
      '<span id="settings-capacity-tariff-status-label"></span>',
      '<md-filled-select id="settings-capacity-tariff-company"></md-filled-select>',
      '<small id="settings-capacity-tariff-company-hint"></small>',
      '<md-text-button id="settings-capacity-tariff-company-retry" hidden></md-text-button>',
      '<md-filled-select id="settings-capacity-tariff-name"></md-filled-select>',
      '<small id="settings-capacity-tariff-name-hint"></small>',
      '<md-text-button id="settings-capacity-tariff-name-retry" hidden></md-text-button>',
      '<md-filled-text-field id="settings-capacity-tariff-target"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-limit"></md-filled-text-field>',
      '<md-filled-text-field id="settings-capacity-margin"></md-filled-text-field>',
      '<md-filled-button id="settings-capacity-tariff-save"></md-filled-button>',
      '<div id="settings-capacity-tariff-fields" hidden></div>',
      '<div id="settings-capacity-tariff-name-row" hidden></div>',
      '<div id="settings-capacity-tariff-target-row" hidden></div>',
      '<div id="settings-capacity-tariff-save-row" hidden></div>',
      '<div id="settings-capacity-tariff-status" hidden></div>',
      '<span id="settings-capacity-tariff-current"></span>',
      '<span id="settings-capacity-tariff-next"></span>',
      '<span id="settings-capacity-tariff-peak-hours"></span>',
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

  it('reads options only as needed and writes one complete selection', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    const refresh = vi.fn(async () => { controls.syncCapacityTariffStatus(status); });
    controls.initCapacityTariffControls(refresh);
    expect(field('tariff-section').hidden).toBe(false);
    expect(field('tariff').selected).toBe(false);
    expect(field('tariff-fields').hidden).toBe(true);
    expect(mocks.callApi).not.toHaveBeenCalled();

    toggle(true);
    expect(field('tariff-fields').hidden).toBe(false);
    expect(field('tariff-save').disabled).toBe(true);
    await selectCompany();
    expect(mocks.callApi.mock.calls).toEqual([['GET', directoryUri], ['GET', companyUri(companyOrgNo)]]);
    expect(field('tariff-save').disabled).toBe(true);
    change('tariff-name', tariffName);
    change('tariff-target', '3', 'input');
    expect(field('tariff-save').disabled).toBe(false);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('pending');
    expect(controls.prepareTariffDraftForContinue).toThrow('Save the peak-hours settings before continuing.');
    expect(field('tariff').selected).toBe(true);
    expect(mocks.setSetting).not.toHaveBeenCalled();
    await controls.saveCapacityTariff(refresh);
    expect(mocks.setSetting.mock.calls).toEqual([['capacity_tariff', selection]]);
    expect(field('tariff-current').textContent).toBe('3 kW');
    expect(field('tariff-next').textContent).toBe('Until 21:00, then 9 kW.');
    expect(field('tariff-peak-hours').textContent).toBe(status.peakHoursDescription);
    expect(field('tariff-save-row').hidden).toBe(true);

    controls.syncCapacityTariffStatus(undefined);
    expect(field('tariff-status-label').textContent).toBe('Last known effective target');
    expect(field('tariff-hint').textContent).toContain('unavailable');
    expect(controls.isCapacityTariffStatusFresh()).toBe(false);
    controls.syncCapacityTariffStatus({ kind: 'none' }, false);
    expect(field('tariff').selected).toBe(true);
  });

  it('retries unavailable directory and company reads with the same choices', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    controls.initCapacityTariffControls(async () => undefined);
    mocks.callApi.mockRejectedValueOnce(new Error('directory offline'));
    toggle(true);
    await vi.waitFor(() => expect(field('tariff-company-retry').hidden).toBe(false));
    expect(field('tariff-company').disabled).toBe(true);
    expect(field('tariff-company-hint').textContent).toBe('Grid company list unavailable.');
    expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToOrdinary');

    field('tariff-company-retry').click();
    expect(field('tariff-company-retry').hidden).toBe(true);
    await vi.waitFor(() => expect(field('tariff-company').disabled).toBe(false));
    expect(controls.readCapacityTariffDraftDisposition()).toBe('pending');

    mocks.callApi.mockRejectedValueOnce(new Error('company offline'));
    change('tariff-company', companyOrgNo);
    await vi.waitFor(() => expect(field('tariff-name-retry').hidden).toBe(false));
    expect(field('tariff-name').disabled).toBe(true);
    expect(field('tariff-name-hint').textContent).toBe('Tariff list unavailable.');
    expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToOrdinary');
    field('tariff-name-retry').click();
    await vi.waitFor(() => expect(field('tariff-name').disabled).toBe(false));
    expect(field('tariff-name-retry').hidden).toBe(true);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('pending');
    expect(mocks.callApi.mock.calls).toEqual([
      ['GET', directoryUri], ['GET', directoryUri],
      ['GET', companyUri(companyOrgNo)], ['GET', companyUri(companyOrgNo)],
    ]);
    expect(mocks.setSetting).not.toHaveBeenCalled();
  });

  it('lets setup discard an unavailable new draft without saving a tariff', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    controls.initCapacityTariffControls(async () => undefined);
    mocks.callApi.mockResolvedValueOnce({
      capacityTariffCatalogue: { kind: 'unavailable', reason: 'directory' },
    });
    toggle(true);
    await vi.waitFor(() => expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToOrdinary'));
    controls.prepareTariffDraftForContinue();
    expect(controls.readCapacityTariffDraftDisposition()).toBe('none');
    expect(field('tariff').selected).toBe(false);
    expect(field('tariff-fields').hidden).toBe(true);
    expect(field('tariff-save-row').hidden).toBe(true);
    expect(field('limit').getAttribute('aria-label')).toBe('Target');
    expect(mocks.setSetting).not.toHaveBeenCalled();
  });

  it('keeps successful empty lists separate from unavailable lists', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    controls.initCapacityTariffControls(async () => undefined);
    mocks.callApi.mockResolvedValueOnce({ capacityTariffCatalogue: { kind: 'directory', companies: [] } });
    toggle(true);
    await vi.waitFor(() => expect(field('tariff-company-hint').textContent).toContain('No grid companies'));
    expect(field('tariff-company').disabled).toBe(true);
    expect(field('tariff-company-retry').hidden).toBe(true);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToOrdinary');
    toggle(false);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('none');

    toggle(true);
    await vi.waitFor(() => expect(field('tariff-company').disabled).toBe(false));
    mocks.callApi.mockResolvedValueOnce({
      capacityTariffCatalogue: { kind: 'company', companyOrgNo, tariffs: [] },
    });
    change('tariff-company', companyOrgNo);
    await vi.waitFor(() => expect(field('tariff-name-hint').textContent).toContain('No tariff with peak hours'));
    expect(field('tariff-name').disabled).toBe(true);
    expect(field('tariff-name-retry').hidden).toBe(true);
    expect(field('tariff-company').disabled).toBe(false);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToOrdinary');
    controls.prepareTariffDraftForContinue();
    expect(controls.readCapacityTariffDraftDisposition()).toBe('none');
    expect(mocks.setSetting).not.toHaveBeenCalled();
  });

  it('restores the saved identity when setup discards a blocked replacement', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(status);
    controls.initCapacityTariffControls(async () => undefined);
    await vi.waitFor(() => expect(field('tariff-name').disabled).toBe(false));
    mocks.callApi.mockResolvedValueOnce({
      capacityTariffCatalogue: { kind: 'unavailable', reason: 'company' },
    });
    change('tariff-company', secondOrgNo);
    await vi.waitFor(() => expect(controls.readCapacityTariffDraftDisposition()).toBe('discardToSaved'));
    controls.prepareTariffDraftForContinue();
    expect(controls.readCapacityTariffDraftDisposition()).toBe('none');
    expect(field('tariff').selected).toBe(true);
    expect(field('tariff-company').value).toBe(companyOrgNo);
    expect(field('tariff-name').value).toBe(tariffName);
    expect(field('tariff-target').value).toBe('3');
    expect(mocks.setSetting).not.toHaveBeenCalled();

    toggle(false);
    expect(controls.readCapacityTariffDraftDisposition()).toBe('pending');
    expect(controls.prepareTariffDraftForContinue).toThrow('Save the peak-hours settings before continuing.');
    expect(controls.readCapacityTariffDraftDisposition()).toBe('pending');
    expect(field('tariff').selected).toBe(false);
    expect(mocks.setSetting).not.toHaveBeenCalled();
  });

  it('ignores an obsolete company response after choosing a different company', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ kind: 'none' });
    controls.initCapacityTariffControls(async () => undefined);
    let resolveObsolete: (value: unknown) => void = () => undefined;
    mocks.callApi.mockImplementation(async (...[, uri]) => {
      if (uri === directoryUri) return directory;
      if (uri === companyUri(companyOrgNo)) return new Promise((resolve) => { resolveObsolete = resolve; });
      return companyCatalogue(secondOrgNo, 'Second tariff');
    });
    toggle(true);
    await vi.waitFor(() => expect(field('tariff-company').disabled).toBe(false));
    change('tariff-company', companyOrgNo);
    expect(field('tariff-name').disabled).toBe(true);
    change('tariff-company', secondOrgNo);
    await vi.waitFor(() => expect(field('tariff-name').disabled).toBe(false));
    resolveObsolete(companyCatalogue(companyOrgNo, tariffName));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(field('tariff-name').querySelector('md-select-option[value="Second tariff"]')).not.toBeNull();
    expect(field('tariff-name').querySelector(`md-select-option[value="${tariffName}"]`)).toBeNull();
    expect(field('tariff-save').disabled).toBe(true);
  });

  it('does not discover outside the resolved Swedish Main Limits page', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    mocks.state.activePanel = 'overview';
    mocks.market = { state: 'unavailable' };
    controls.syncCapacityTariffStatus(status);
    controls.initCapacityTariffControls(async () => undefined);
    expect(field('tariff-section').hidden).toBe(true);
    mocks.state.activePanel = 'limits';
    document.dispatchEvent(new Event('pels:tab-shown'));
    expect(field('tariff-section').hidden).toBe(true); // saved selection still does not guess the market
    mocks.market = { state: 'resolved', country: 'NO' };
    mocks.marketListener?.();
    expect(field('tariff-section').hidden).toBe(true);
    expect(mocks.callApi).not.toHaveBeenCalled();

    mocks.market = { state: 'resolved', country: 'SE' };
    mocks.scope.selectedHomeId = 'area';
    mocks.marketListener?.();
    expect(field('tariff-section').hidden).toBe(true);
    expect(mocks.callApi).not.toHaveBeenCalled();
    mocks.scope.selectedHomeId = 'main';
    mocks.scopeListener?.();
    await vi.waitFor(() => expect(field('tariff-name').disabled).toBe(false));
    expect(field('tariff-section').hidden).toBe(false);
    expect(mocks.callApi).toHaveBeenCalledTimes(2);

    mocks.market = { state: 'unavailable' };
    mocks.marketListener?.();
    expect(field('tariff-section').hidden).toBe(false);
    expect(field('tariff').selected).toBe(true);
    expect(field('tariff-name').value).toBe(tariffName);
    expect(mocks.callApi).toHaveBeenCalledTimes(2);
  });

  it('keeps a saved absent tariff visible and allows explicitly switching off', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus({ ...status, tariffNameListed: false });
    mocks.callApi.mockResolvedValue({ capacityTariffCatalogue: { kind: 'unavailable', reason: 'company' } });
    const refresh = vi.fn(async () => { controls.syncCapacityTariffStatus({ kind: 'none' }); });
    controls.initCapacityTariffControls(refresh);
    await vi.waitFor(() => expect(field('tariff-company-hint').textContent).toContain('unavailable'));
    expect(field('tariff-name').value).toBe(tariffName);
    expect(field('tariff-listing').textContent)
      .toBe(resolveCapacityTariffNotice({ ...status, tariffNameListed: false }, true)?.body);
    expect(field('tariff-coverage').hidden).toBe(false);
    toggle(false);
    expect(mocks.setSetting).not.toHaveBeenCalled();
    await controls.saveCapacityTariff(refresh);
    expect(mocks.setSetting.mock.calls).toEqual([['capacity_tariff', { kind: 'none' }]]);
  });

  it('shows the uncovered notice and updates it to last known when status becomes unavailable', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    const uncovered = {
      ...status, coverage: { kind: 'uncovered' }, nextTransition: null, peakHoursDescription: null,
      tariffNameListed: null,
    } as const;
    controls.syncCapacityTariffStatus(uncovered);
    expect(field('tariff-listing').hidden).toBe(false);
    expect(field('tariff-listing').textContent).toBe(resolveCapacityTariffNotice(uncovered, true)?.body);
    expect(field('tariff-coverage').hidden).toBe(true);

    controls.syncCapacityTariffStatus(undefined);
    expect(field('tariff-listing').textContent).toBe(resolveCapacityTariffNotice(uncovered, false)?.body);
    expect(field('tariff-listing').textContent).toContain('last known');
    controls.syncCapacityTariffStatus(status);
    expect(field('tariff-listing').hidden).toBe(true);
    expect(field('tariff-coverage').hidden).toBe(false);
  });

  it('keeps an unfinished draft across a calendar refresh and rejects a too-large safety margin', async () => {
    const controls = await import('../src/ui/capacityTariffControls.ts');
    controls.syncCapacityTariffStatus(status);
    controls.initCapacityTariffControls(async () => undefined);
    change('tariff-target', '0.1', 'input');
    controls.syncCapacityTariffStatus({ ...status, nextTransition: null });
    expect(field('tariff-target').value).toBe('0.1');
    await controls.saveCapacityTariff(async () => undefined);
    expect(mocks.setSetting).not.toHaveBeenCalled();
    expect(mocks.showToastError).toHaveBeenCalled();
  });
});

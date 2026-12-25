import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { SettingsUiDeviceDetailItem } from '../src/ui/deviceUtils.ts';
import { buildOverviewDeviceRows } from '../src/ui/overviewDeviceRows.ts';
import { ERROR_DURATION_MS } from '../src/ui/toast.ts';
import type { AfterSetupFactsRead } from '../src/ui/afterSetupFacts.ts';
import {
  SETTINGS_UI_DEVICES_PATH,
  SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH,
  SETTINGS_UI_POWER_PATH,
  SETTINGS_UI_RECOMMENDATION_CARS_PATH,
  SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH,
  SETTINGS_UI_REFRESH_FLOW_CONFLICTS_PATH,
  SETTINGS_UI_SMART_TASK_DEVICES_PATH,
} from '../../contracts/src/settingsUi/paths.ts';
import type { PriceTimelineRead } from '../../contracts/src/priceTimeline.ts';

const OTHER_MODULES_API_PATH = '/ui_hub_market';
const callApi = vi.fn();
const historyApi = vi.fn();
const chargingApi = vi.fn();
const acknowledgeApi = vi.fn();
const refreshFlowConflictsApi = vi.fn();
const smartTaskDevicesApi = vi.fn();
let priceTimeline: PriceTimelineRead = { state: 'unavailable', reason: 'no_prices' };
const getSetting = vi.fn();
const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const sleep = vi.fn().mockResolvedValue(undefined);
const logSettingsError = vi.fn().mockResolvedValue(undefined);
let afterSetupRead: AfterSetupFactsRead;
let activePeakHoursTarget = false;
let publishHomeScopeChange = (): void => {
  throw new Error('Recommendations did not subscribe to home-scope changes.');
};

vi.mock('../src/ui/homey.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts');
  return {
    ...actual,
    // Routed by path for the same reason as the settings below: this spec counts
    // the CAR inventory calls, and the hub-market read shares the seam.
    callApi: (...args: unknown[]) => {
      if (args[1] === SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH) return acknowledgeApi(...args);
      if (args[1] === '/ui_charging_current') return chargingApi(...args);
      if (args[1] === '/ui_charging_access') return Promise.resolve({ configured: false, state: 'not_configured' });
      if (args[1] === OTHER_MODULES_API_PATH) return Promise.resolve({ state: 'unavailable' });
      if (args[1] === SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH) return historyApi(...args);
      if (args[1] === SETTINGS_UI_REFRESH_FLOW_CONFLICTS_PATH) return refreshFlowConflictsApi(...args);
      if (args[1] === SETTINGS_UI_SMART_TASK_DEVICES_PATH) return smartTaskDevicesApi(...args);
      return callApi(...args);
    },
    getSetting: (...args: unknown[]) => getSetting(...args),
    getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
    setSetting: (...args: unknown[]) => setSetting(...args),
    sleep: (...args: unknown[]) => sleep(...args),
  };
});

vi.mock('../src/ui/logging.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/logging.ts')>('../src/ui/logging.ts');
  return {
    ...actual,
    logSettingsError: (...args: unknown[]) => logSettingsError(...args),
  };
});

vi.mock('../src/ui/setupPathFacts.ts', () => ({
  publishSetupPeakHoursTariffAvailable: vi.fn(),
  isBelgianHomeOnHourlyPeriod: () => false,
  hasActivePeakHoursTarget: () => activePeakHoursTarget,
  notifySetupPathChange: () => undefined,
  onSetupPathChange: () => undefined,
  readSetupMarket: () => ({ state: 'unavailable' }),
  readSetupPath: () => ({ state: 'complete' }),
}));

// The charging-breaks card reads only the price series from the prices payload.
vi.mock('../src/ui/prices.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/prices.ts')>(),
  getPricesReadModel: async () => ({ priceTimeline }),
}));

vi.mock('../src/ui/setupPricesLoad.ts', () => ({
  loadSetupPrices: () => Promise.resolve(),
}));

// The hard-cap read is the power payload's; it has its own spec.
vi.mock('../src/ui/hardCapReachRecommendation.ts', () => ({
  loadHardCapReachFacts: () => Promise.resolve(),
  readHardCapReachFacts: () => null,
  readHardCapReachStatus: () => 'resolved',
  resolveHardCapReachRecommendations: () => [],
}));

// The outdoor device read is the weather readout's; it has its own spec.
vi.mock('../src/ui/outdoorSensorRecommendation.ts', () => ({
  loadOutdoorSensorFacts: () => Promise.resolve(),
  readOutdoorSensorRecommendations: () => [],
  readOutdoorSensorRecommendationStatus: () => 'resolved',
}));

vi.mock('../src/ui/deferredObjectiveSettings.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/deferredObjectiveSettings.ts')>(),
  loadDeferredObjectiveSettings: async () => undefined,
}));

const loadAfterSetupFacts = vi.fn(() => Promise.resolve());
vi.mock('../src/ui/afterSetupFacts.ts', () => ({
  loadAfterSetupFacts: () => loadAfterSetupFacts(),
  loadDailyDiagnosticsReport: () => Promise.resolve(),
  readAfterSetupFacts: () => afterSetupRead,
}));

vi.mock('../src/ui/homeScope.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/homeScope.ts')>('../src/ui/homeScope.ts');
  return {
    ...actual,
    subscribeToHomeScope: (listener: () => void) => { publishHomeScopeChange = listener; },
  };
});

const device = (overrides: Partial<SettingsUiDeviceDetailItem> = {}): SettingsUiDeviceDetailItem => (
  withDescriptorIdentity<SettingsUiDeviceDetailItem>({
    id: 'device-1',
    name: 'Connected 300',
    targets: [],
    ...overrides,
  } as SettingsUiDeviceDetailItem)
);

const installSurfaces = () => {
  document.body.innerHTML = `
    <div id="setup-recommendations-banner-root"></div>
    <div id="setup-recommendations-root"></div>
    <div id="settings-nav-group-recommendations" hidden>
      <span id="settings-nav-chip-recommendations"></span>
    </div>
    <div id="toast"></div>
  `;
};

const loadSubject = async (devices: SettingsUiDeviceDetailItem[]) => {
  const [{ state }, recommendations] = await Promise.all([
    import('../src/ui/state.ts'),
    import('../src/ui/recommendations.ts'),
  ]);
  state.devicesLoaded = true;
  state.latestDevices = devices;
  // Device fixes are for devices PELS manages; the fixtures are the owner's.
  state.managedMap = Object.fromEntries(devices.map((device) => [device.id, true]));
  state.evCarAssociations = {};
  state.evCarAssociationsLoaded = true;
  state.nativeWiringMap = {};
  return {
    ...recommendations,
    initRecommendationSurfaces: (
      navigation: Parameters<typeof recommendations.initRecommendationSurfaces>[0],
      retrySetupPath = async () => {},
    ) => recommendations.initRecommendationSurfaces(navigation, retrySetupPath),
  };
};

// Every fixture car has been matched to the fixture chargers: Setup offers a
// car, and calls a battery-reporting Flow a leftover, only after a match.
const MATCHED_TO_FIXTURE_CHARGERS = ['device-1', 'charger-1']
  .map((chargerId) => ({ chargerId, lastMatchedAtMs: 1_000 }));

const resolvedCars = (cars: Array<{ id: string; name: string }> = []) => ({
  state: 'resolved' as const,
  cars: cars.map((car) => ({
    ...car,
    available: true,
    matchHistory: { state: 'resolved' as const, chargerMatches: MATCHED_TO_FIXTURE_CHARGERS },
  })),
});

// The car the Flow-conflict specs select for `charger-1`.
const SELECTED_CAR = [{ id: 'car-1', name: 'Polestar 3' }];

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  activePeakHoursTarget = false;
  installSurfaces();
  sleep.mockResolvedValue(undefined);
  acknowledgeApi.mockReset();
  chargingApi.mockReset();
  chargingApi.mockResolvedValue([]);
  historyApi.mockReset();
  historyApi.mockResolvedValue({ version: 1, entriesByDeviceId: {} });
  refreshFlowConflictsApi.mockReset();
  smartTaskDevicesApi.mockReset();
  smartTaskDevicesApi.mockResolvedValue({ state: 'ready', devices: [] });
  priceTimeline = { state: 'unavailable', reason: 'no_prices' };
  refreshFlowConflictsApi.mockResolvedValue({ devices: [], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });
  getSettingFresh.mockResolvedValue(undefined);
  setSetting.mockResolvedValue(undefined);
  afterSetupRead = {
    state: 'resolved',
    facts: {
      setupComplete: true,
      devices: [],
      priceOptimizationEnabled: true,
      priceSource: { kind: 'needs_setup' },
      solarSurplusAvailable: false,
      smartTaskConfigured: false,
      market: { state: 'unavailable' },
      belgianHomeOnHourlyPeriod: false,
      solarExportUnpriced: false,
      dailyDiagnosticsReportOff: false,
    },
  };
  publishHomeScopeChange = () => {
    throw new Error('Recommendations did not subscribe to home-scope changes.');
  };
});

describe('recommendation loading', () => {
  it('counts a saved unusable tariff as a global recommendation and clears it after recovery', async () => {
    const recommendations = await loadSubject([]);
    const { syncCapacityTariffStatus } = await import('../src/ui/capacityTariffControls.ts');
    activePeakHoursTarget = true;
    afterSetupRead = { state: 'unavailable' };
    const openPanel = vi.fn();
    const listeners = vi.spyOn(document, 'addEventListener');
    try {
      recommendations.initRecommendationSurfaces({ openPanel, openDevice: vi.fn(), useQuarterHour: vi.fn() });
      getSetting.mockResolvedValue({});
      await recommendations.loadRecommendationDismissals();
      const coverage = {
        kind: 'peakHours' as const,
        selection: { kind: 'peakHours' as const, companyOrgNo: '123456-7890', tariffName: 'Synthetic tariff', peakLimitKw: 3 },
        currentLimitKw: 3,
        nextTransition: null,
        coverage: { kind: 'uncovered' as const },
        peakHoursDescription: null,
        tariffNameListed: false,
      };
      syncCapacityTariffStatus(coverage);
      const banner = document.getElementById('setup-recommendations-banner-root');
      const list = document.getElementById('setup-recommendations-root');
      await vi.waitFor(() => expect(banner?.textContent).toContain('1 recommendation'));
      expect(list?.textContent).toContain('PELS uses the lower target of 3 kW');
      expect(document.getElementById('settings-nav-chip-recommendations')?.textContent).toBe('1');
      // The hub row shows while it has a suggestion to count.
      expect(document.getElementById('settings-nav-group-recommendations')?.hidden).toBe(false);
      const action = [...(list?.querySelectorAll('md-filled-tonal-button') ?? [])]
        .find((button) => button.textContent?.includes('Review tariff'));
      expect(action).toBeDefined();
      (action as HTMLElement).click();
      expect(openPanel).toHaveBeenCalledWith('electricity-prices');
      syncCapacityTariffStatus({
        ...coverage, coverage: { kind: 'covered', endsAtMs: Date.now() + 3_600_000 }, tariffNameListed: true,
      });
      await vi.waitFor(() => expect(banner?.textContent).toBe(''));
      expect(list?.textContent).not.toContain('Peak-hours calendar unavailable');
      // With nothing open, the row leaves the hub together with its chip.
      expect(document.getElementById('settings-nav-group-recommendations')?.hidden).toBe(true);
      expect(document.getElementById('settings-nav-chip-recommendations')?.hidden).toBe(true);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('shares persisted conflict acknowledgements with Overview and keeps a failed write visible', async () => {
    const heater = device({
      controlContest: { setting: 'temperature', commanded: 22, observed: 28, count: 4, sinceMs: 1000, lastAtMs: 61_000 },
    });
    const recommendations = await loadSubject([heater]);
    const { resolveOverviewControlWarnings } = await import('../src/ui/overviewControlWarnings.ts');
    const warningsFor = (devices: readonly SettingsUiDeviceDetailItem[]) => resolveOverviewControlWarnings({
      state: 'resolved', rows: buildOverviewDeviceRows({ devices, plan: null }),
    });
    const listeners = vi.spyOn(document, 'addEventListener');
    try {
      recommendations.initRecommendationSurfaces({
        openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn().mockResolvedValue(undefined),
      });
      expect(warningsFor([heater]).size).toBe(0);
      getSetting.mockResolvedValue({});
      await recommendations.loadRecommendationDismissals();
      const warning = warningsFor([heater]).get(heater.id)!;
      acknowledgeApi.mockRejectedValueOnce(new Error('write unavailable')).mockResolvedValueOnce({
        'after-setup:goals': 1, 'control-contest:device-1': 1000,
      });
      await warning.onDismiss!();
      expect(warningsFor([heater]).has(heater.id)).toBe(true);
      await warning.onDismiss!();
      expect(acknowledgeApi).toHaveBeenLastCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
        id: 'control-contest:device-1', expectedVersion: null, version: 1000,
      });
      expect(warningsFor([heater]).size).toBe(0);
      // The next read, including one from another WebView, uses the saved episode.
      getSetting.mockResolvedValue({ 'control-contest:device-1': 1000 });
      await recommendations.loadRecommendationDismissals();
      expect(warningsFor([heater]).size).toBe(0);
      expect(warningsFor([{
        ...heater, controlContest: { ...heater.controlContest!, sinceMs: 2000 },
      }]).has(heater.id)).toBe(true);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
    }
  });

  it('reads the acknowledgements first when a dismissal is asked for before they loaded', async () => {
    const recommendations = await loadSubject([]);
    const card = {
      id: 'charging-breaks:charger-1', version: 1, category: 'recommendation' as const,
      title: 'Avoid charging breaks for Garage', body: 'Body', actionLabel: 'Review device',
      target: { kind: 'device' as const, deviceId: 'charger-1', focus: 'charging-breaks' as const },
    };
    getSetting.mockResolvedValue({ other: 3 });
    acknowledgeApi.mockResolvedValueOnce({ other: 3, [card.id]: 1 });
    await recommendations.dismissSetupRecommendation(card);
    expect(getSetting).toHaveBeenCalled();
    expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
      id: card.id, expectedVersion: null, version: 1,
    });
  });

  it('says so when a dismissal cannot read the acknowledgements', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockRejectedValue(new Error('settings unavailable'));
    getSettingFresh.mockRejectedValue(new Error('settings unavailable'));
    // The read retries run at once; the error toast stays up to be read, and the dismissal does not wait for it.
    sleep.mockImplementation((ms: number) => (ms === ERROR_DURATION_MS ? new Promise(() => {}) : Promise.resolve()));
    await recommendations.dismissSetupRecommendation({ id: 'charging-breaks:charger-1', version: 1 });
    expect(document.getElementById('toast')?.textContent).toBe('Could not update the recommendation. Try again.');
    expect(acknowledgeApi).not.toHaveBeenCalled();
    expect(logSettingsError).toHaveBeenCalledWith('Failed to update recommendation acknowledgement',
      expect.objectContaining({ message: 'Could not update the recommendation. Try again.' }), 'setup recommendations');
  });

  it('keeps a warning visible when another session has acknowledged a different episode', async () => {
    const recommendations = await loadSubject([device({
      controlContest: { setting: 'temperature', commanded: 22, observed: 28, count: 4, sinceMs: 2000, lastAtMs: 62_000 },
    })]);
    const id = 'control-contest:device-1';
    getSetting.mockResolvedValue({ [id]: 1000 });
    await recommendations.loadRecommendationDismissals();
    const active = recommendations.readActiveRecommendation(id)!;
    expect(active.version).toBe(2000);
    acknowledgeApi.mockResolvedValueOnce({ [id]: 3000 });
    await recommendations.dismissSetupRecommendation(active);
    expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
      id, expectedVersion: 1000, version: 2000,
    });
    expect(recommendations.readActiveRecommendation(id)).toEqual(active);
    expect(logSettingsError).toHaveBeenCalledWith('Failed to update recommendation acknowledgement',
      expect.objectContaining({ message: 'This recommendation changed. Review it again.' }), 'setup recommendations');
  });

  it('reviews and dismisses Automatic without changing the existing charger control', async () => {
    const charger = device({
      id: 'charger-1', name: 'Garage', isEvCharger: true,
      targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
      automaticPowerControl: { mode: 'manual', profile: { steps: [
        { id: 'off', planningPowerW: 0 }, { id: '2530w', planningPowerW: 2530 },
      ] } },
    });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.devicePowerControlModes = {};
    state.devicePowerControlModesLoaded = false;
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    chargingApi.mockResolvedValue([{
      deviceId: charger.id, name: charger.name, setup: { method: 'flow', confirmation: 'none' },
      usesHomeyApiKey: false, supportsAppAction: true, capabilityWritable: false, scope: 'installation', sharedInstallation: false,
      flowCheck: 'clear', flowNames: [], currentRoute: 'flow',
    }]);
    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).not.toContain('Automatic charging control is available');

    state.devicePowerControlModesLoaded = true;
    recommendations.refreshRecommendationSurfaces();
    expect(surface?.textContent).toContain('Automatic charging control is available for Garage');
    expect(surface?.textContent).not.toContain('Set up charging-current control');
    const openPanel = vi.fn();
    const openDevice = vi.fn();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn(), openPanel, openDevice });
    try {
      const action = [...surface!.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Review automatic control');
      action?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(openPanel).toHaveBeenCalledWith('devices');
      expect(openDevice).toHaveBeenCalledWith(charger.id, 'control-model');
      expect(setSetting).not.toHaveBeenCalled();

      const card = [...surface!.querySelectorAll('article')]
        .find((entry) => entry.textContent?.includes('Automatic charging control is available for Garage'));
      const dismiss = [...card!.querySelectorAll('md-text-button')]
        .find((button) => button.textContent?.trim() === 'Dismiss');
      acknowledgeApi.mockResolvedValueOnce({ 'automatic-charging-control:charger-1': 1 });
      dismiss?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
          id: 'automatic-charging-control:charger-1', expectedVersion: null, version: 1,
        });
        const dismissedCard = [...surface!.querySelectorAll('article')]
          .find((entry) => entry.textContent?.includes('Automatic charging control is available for Garage'));
        expect(dismissedCard?.textContent).toContain('Dismissed');
      });
      expect(state.devicePowerControlModes).toEqual({});
      expect(charger.automaticPowerControl?.mode).toBe('manual');
      expect(charger.targetPowerConfig?.preset).toBe('ev_charger_3_phase');
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
      listeners.mockRestore();
    }
  });

  it.each([
    ['its charging setup card', undefined],
    ['the Automatic review that replaces it', { mode: 'manual' as const, profile: { steps: [
      { id: 'off', planningPowerW: 0 }, { id: '2530w', planningPowerW: 2530 },
    ] } }],
  ])('a charger nothing controls shows %s, not a report-back Flow card', async (_case, automaticPowerControl) => {
    const charger = device({
      id: 'charger-1', name: 'Garage', isEvCharger: true, levelUnconfirmed: true,
      targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
      ...(automaticPowerControl ? { automaticPowerControl } : {}),
    } as Parameters<typeof device>[0]);
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.devicePowerControlModes = {};
    state.devicePowerControlModesLoaded = true;
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    chargingApi.mockResolvedValue([{
      deviceId: charger.id, name: charger.name, setup: { method: 'flow', confirmation: 'none' },
      usesHomeyApiKey: false, supportsAppAction: true, capabilityWritable: false, scope: 'installation', sharedInstallation: false,
      flowCheck: 'clear', flowNames: [], currentRoute: 'flow', missingCompanion: 'none',
    }]);
    await recommendations.loadRecommendationData();
    recommendations.refreshRecommendationSurfaces();
    const text = document.getElementById('setup-recommendations-root')?.textContent ?? '';
    expect(text).toContain(automaticPowerControl
      ? 'Automatic charging control is available for Garage' : 'Set up charging-current control for Garage');
    expect(text).not.toContain('does not report its level');
    expect(text).not.toContain('Level change not confirmed for');
  });

  it('turns on the daily report from its card without raising the banner or the Settings chip', async () => {
    if (afterSetupRead.state !== 'resolved') throw new Error('Expected resolved after-setup facts.');
    afterSetupRead = { state: 'resolved', facts: { ...afterSetupRead.facts, dailyDiagnosticsReportOff: true } };
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    await recommendations.loadRecommendationData();
    const openPanel = vi.fn();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn(), openPanel, openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      expect(surface?.textContent).toContain('Send a daily report');
      expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
      expect(document.getElementById('settings-nav-chip-recommendations')?.hidden).toBe(true);
      // A card that waits on the page does not open the hub row either.
      expect(document.getElementById('settings-nav-group-recommendations')?.hidden).toBe(true);

      const action = [...surface!.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Send daily reports');
      action?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => expect(setSetting).toHaveBeenCalledWith('daily_diagnostics_report', true));
      expect(openPanel).not.toHaveBeenCalled();
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
      listeners.mockRestore();
    }
  });

  it('redraws the daily report suggestion without waiting on the price read', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).not.toContain('Send a daily report');

    // The owner cleared the setting elsewhere; only that fact is re-read.
    if (afterSetupRead.state !== 'resolved') throw new Error('Expected resolved after-setup facts.');
    afterSetupRead = { state: 'resolved', facts: { ...afterSetupRead.facts, dailyDiagnosticsReportOff: true } };
    loadAfterSetupFacts.mockClear();
    await recommendations.refreshDailyReportSuggestion();
    expect(loadAfterSetupFacts).not.toHaveBeenCalled();
    expect(surface?.textContent).toContain('Send a daily report');
  });

  it('keeps a real paused-current warning in Manual and removes it while Automatic is active', async () => {
    const charger = device({
      id: 'charger-1', name: 'Garage', isEvCharger: true,
      automaticPowerControl: { mode: 'manual', profile: { steps: [
        { id: 'off', planningPowerW: 0 }, { id: '2530w', planningPowerW: 2530 },
      ] } },
    });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.devicePowerControlModes = { [charger.id]: 'manual' };
    state.devicePowerControlModesLoaded = true;
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    chargingApi.mockResolvedValue([{
      deviceId: charger.id, name: charger.name, setup: { method: 'built_in', confirmation: 'single_charger' },
      usesHomeyApiKey: false, supportsAppAction: true, capabilityWritable: false, scope: 'installation', sharedInstallation: false,
      flowCheck: 'conflict', flowNames: ['Existing charging Flow'], currentRoute: 'flow',
    }]);
    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Built-in current control is paused for Garage');
    expect(surface?.textContent).not.toContain('Automatic charging control is available');

    charger.automaticPowerControl = { ...charger.automaticPowerControl!, mode: 'automatic' };
    state.devicePowerControlModes = { [charger.id]: 'automatic' };
    recommendations.refreshRecommendationSurfaces();
    expect(surface?.textContent).not.toContain('Built-in current control is paused');
    expect(surface?.textContent).not.toContain('Automatic charging control is available');
  });

  it.each(['success', 'failure'] as const)(
    'ignores an older history %s after a newer read settles', async (olderResult) => {
      const recommendations = await loadSubject([]);
      getSetting.mockResolvedValue({});
      callApi.mockResolvedValue(resolvedCars());
      type History = { version: 1; entriesByDeviceId: Record<string, never[]> };
      let resolveOlder!: (value: History) => void;
      let rejectOlder!: (error: Error) => void;
      let resolveNewer!: (value: History) => void;
      let rejectNewer!: (error: Error) => void;
      historyApi.mockReturnValueOnce(new Promise<History>((resolve, reject) => {
        resolveOlder = resolve;
        rejectOlder = reject;
      }));
      historyApi.mockReturnValueOnce(new Promise<History>((resolve, reject) => {
        resolveNewer = resolve;
        rejectNewer = reject;
      }));
      const older = recommendations.loadRecommendationData();
      const newer = recommendations.loadRecommendationData();
      const empty: History = { version: 1, entriesByDeviceId: {} };
      if (olderResult === 'success') rejectNewer(new Error('Current read unavailable'));
      else resolveNewer(empty);
      await newer;
      if (olderResult === 'success') resolveOlder(empty);
      else rejectOlder(new Error('Obsolete read unavailable'));
      await older;
      const text = document.getElementById('setup-recommendations-root')?.textContent;
      if (olderResult === 'success') {
        expect(text).toContain('Some recommendation checks couldn’t be refreshed');
        expect(text).not.toContain('No setup suggestions right now');
      } else {
        expect(text).toContain('No setup suggestions right now');
        expect(text).not.toContain('Some recommendation checks couldn’t be refreshed');
      }
    },
  );

  it('does not claim an all-clear when Smart task history is unavailable, and can retry', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    historyApi.mockRejectedValue(new Error('History unavailable'));
    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Some recommendation checks couldn’t be refreshed');
    expect(surface?.textContent).not.toContain('No setup suggestions right now');
    historyApi.mockResolvedValue({ version: 1, entriesByDeviceId: {} });
    const retry = [...document.querySelectorAll('md-text-button')]
      .find((button) => button.textContent?.trim() === 'Try again');
    retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => { expect(surface?.textContent).toContain('No setup suggestions right now'); });
    expect(historyApi).toHaveBeenCalledTimes(2);
  });

  it.each(['ev_soc', 'temperature', 'energy'] as const)(
    'offers and updates the start-policy hint for a current %s task', async (kind) => {
      const recommendations = await loadSubject([device({ binaryControllable: true, powerCapable: true })]);
      const { state } = await import('../src/ui/state.ts');
      state.managedMap = { 'device-1': true };
      state.smartTaskReport = smartTaskReportFixture({ objectivesByDeviceId: { 'device-1': {
        enabled: true, deadlineAtMs: Date.now() + 60_000,
        ...(kind === 'ev_soc'
          ? { kind, enforcement: 'soft', targetPercent: 80 }
          : kind === 'temperature'
            ? { kind, enforcement: 'soft', targetTemperatureC: 60 }
            : { kind, enforcement: 'soft', targetEnergyKWh: 5 }),
      } } });
      getSetting.mockResolvedValue({});
      callApi.mockResolvedValue(resolvedCars());
      await recommendations.loadRecommendationData();
      const surface = document.getElementById('setup-recommendations-root');
      expect(surface?.textContent).toContain('Keep Connected 300 within Smart tasks');
      expect(surface?.textContent).toContain('PELS turns it off if it is turned on outside a Smart task');

      state.controllableMap = { 'device-1': true };
      recommendations.refreshRecommendationSurfaces();
      expect(surface?.textContent).not.toContain('Keep Connected 300 within Smart tasks');
      state.controllableMap = {};
      recommendations.refreshRecommendationSurfaces();
      expect(surface?.textContent).toContain('Keep Connected 300 within Smart tasks');
      state.deviceStartPolicyMap = { 'device-1': 'pels_only' };
      recommendations.refreshRecommendationSurfaces();
      expect(surface?.textContent).not.toContain('Keep Connected 300 within Smart tasks');
      state.deviceStartPolicyMap = {};
      recommendations.refreshRecommendationSurfaces();
      expect(surface?.textContent).toContain('Keep Connected 300 within Smart tasks');
    },
  );

  it('offers a past-task hint with device navigation and persistent dismissal', async () => {
    const recommendations = await loadSubject([device({ binaryControllable: true, powerCapable: true })]);
    const { state } = await import('../src/ui/state.ts');
    state.managedMap = { 'device-1': true };
    historyApi.mockResolvedValue({ version: 1, entriesByDeviceId: { 'device-1': [{ deviceId: 'device-1' }] } });
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    const openDevice = vi.fn();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice });
    try {
      await recommendations.loadRecommendationData();
      document.querySelector('md-filled-tonal-button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      // Lands on the setting the suggestion names, not the collapsed page top.
      expect(openDevice).toHaveBeenCalledWith('device-1', 'start-policy');
      const dismiss = [...document.querySelectorAll('md-text-button')]
        .find((button) => button.textContent?.trim() === 'Dismiss');
      acknowledgeApi.mockResolvedValueOnce({ 'smart-task-start-policy:device-1': 1 });
      dismiss?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
          id: 'smart-task-start-policy:device-1', expectedVersion: null, version: 1,
        });
      });
      expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
      state.deviceStartPolicyMap = { 'device-1': 'pels_only' };
      recommendations.refreshRecommendationSurfaces();
      expect(document.getElementById('setup-recommendations-root')?.textContent)
        .not.toContain('Keep Connected 300 within Smart tasks');
      state.deviceStartPolicyMap = {};
      recommendations.refreshRecommendationSurfaces();
      expect(document.getElementById('setup-recommendations-root')?.textContent).toContain('Dismissed');
      getSetting.mockResolvedValue({ 'smart-task-start-policy:device-1': 1 });
      historyApi.mockRejectedValue(new Error('History unavailable'));
      await recommendations.loadRecommendationData();
      expect(document.getElementById('setup-recommendations-root')?.textContent).toContain('Dismissed');
      acknowledgeApi.mockResolvedValueOnce({});
      const restore = [...document.querySelectorAll('md-text-button')]
        .find((button) => button.textContent?.trim() === 'Show again');
      restore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(acknowledgeApi).toHaveBeenLastCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
          id: 'smart-task-start-policy:device-1', expectedVersion: 1, version: null,
        });
      });
      expect(document.getElementById('setup-recommendations-root')?.textContent).not.toContain('Dismissed');
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('offers Avoid charging breaks on 15-minute prices, opens the switch and stays dismissed', async () => {
    const charger = device({ id: 'charger-1', name: 'Garage charger', isEvCharger: true, deviceClass: 'evcharger' });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evChargingSessionSmoothingSettings = {};
    state.evChargingSessionSmoothingLoaded = true;
    priceTimeline = {
      state: 'ready', priceUnit: 'kr/kWh', hasExportPrice: false,
      lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
      periods: [0.9, 1.3].map((importPrice, index) => ({
        startsAt: `2026-12-19T00:${String(index * 15).padStart(2, '0')}:00.000Z`,
        durationMinutes: 15, importPrice, level: 'normal' as const,
      })),
    };
    smartTaskDevicesApi.mockResolvedValue({ state: 'ready', devices: [{ deviceId: 'charger-1' }] });
    getSetting.mockResolvedValue({});
    getSettingFresh.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    const openDevice = vi.fn();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice });
    try {
      await recommendations.loadRecommendationData();
      const page = () => document.getElementById('setup-recommendations-root')?.textContent ?? '';
      expect(page()).toContain('Avoid charging breaks for Garage charger');
      expect(page()).toContain('Charges in one go when that costs little extra. On 15‑minute prices, each break can make the car heat its battery again.');
      const action = [...document.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Review device');
      action?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(openDevice).toHaveBeenCalledWith('charger-1', 'charging-breaks');
      expect(setSetting).not.toHaveBeenCalled();

      const dismiss = [...document.querySelectorAll('md-text-button')]
        .find((button) => button.textContent?.trim() === 'Dismiss');
      acknowledgeApi.mockResolvedValueOnce({ 'charging-breaks:charger-1': 1 });
      dismiss?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
          id: 'charging-breaks:charger-1', expectedVersion: null, version: 1,
        });
      });
      expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
      // A later visit reads the saved dismissal and keeps it there.
      getSetting.mockResolvedValue({ 'charging-breaks:charger-1': 1 });
      await recommendations.loadRecommendationData();
      expect(page()).toContain('Dismissed');
      expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');

      // Turning it on removes the card.
      state.evChargingSessionSmoothingSettings = { 'charger-1': true };
      recommendations.refreshRecommendationSurfaces();
      expect(page()).not.toContain('Avoid charging breaks for Garage charger');
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('does not let a narrow Flow refresh claim the full device list loaded during cold boot', async () => {
    const [{ state }, flowRefresh] = await Promise.all([
      import('../src/ui/state.ts'),
      import('../src/ui/flowConflictRefresh.ts'),
    ]);
    state.devicesLoaded = false;
    state.latestDevices = [];
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [{ id: 'charger-1' }],
      evSocReporters: [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    });

    await flowRefresh.refreshFlowConflictFacts();

    expect(state.devicesLoaded).toBe(false);
    expect(state.latestDevices).toEqual([]);
    expect(flowRefresh.readEvSocFlowReporters()).toEqual({
      state: 'resolved',
      reporters: [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    });
  });

  it('shows the global banner for disabled built-in control without Flow metadata', async () => {
    const recommendations = await loadSubject([device({
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: false,
      },
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());

    await recommendations.loadRecommendationData();

    expect(document.getElementById('setup-recommendations-banner-root')?.textContent)
      .toContain('1 recommendation');
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('If you use a Flow');
  });

  it('does not count an optional car as a recommendation in a mixed banner', async () => {
    const recommendations = await loadSubject([device({
      deviceClass: 'evcharger',
      isEvCharger: true,
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: false,
      },
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Polestar 3' }]));

    await recommendations.loadRecommendationData();

    expect(document.getElementById('setup-recommendations-banner-root')?.textContent)
      .toContain('1 recommendation');
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent)
      .not.toContain('2 recommendations');
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Select Polestar 3 on ');
  });

  it('shows the built-in-control migration while optional car inventory is unavailable', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['target_charger_current'], flowName: 'Easee current' },
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue({ state: 'unavailable' });

    await recommendations.loadRecommendationData();

    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Use built-in device control for Connected 300');
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Some recommendation checks couldn’t be refreshed right now');
  });

  it('offers no device fix for a device PELS does not manage', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['target_charger_current'], flowName: 'Easee current' },
    })]);
    const { state } = await import('../src/ui/state.ts');
    state.managedMap = {};
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());

    await recommendations.loadRecommendationData();

    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .not.toContain('Use built-in device control for Connected 300');
  });

  it('lists what PELS can do before the fixes for a managed device', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['target_charger_current'], flowName: 'Easee current' },
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    afterSetupRead = {
      state: 'resolved',
      facts: {
        setupComplete: true,
        devices: [{
          temperature: true,
          limitable: true,
          taskCapable: true,
          heatsWaterOnTask: false,
          priceConfigured: false,
          usesSolarSurplus: false,
        }],
        priceOptimizationEnabled: true,
        priceSource: { kind: 'priced', scheme: 'homey', chosen: true },
        solarSurplusAvailable: false,
        smartTaskConfigured: true,
        market: { state: 'resolved', country: 'NL' },
        belgianHomeOnHourlyPeriod: false,
        solarExportUnpriced: false,
        dailyDiagnosticsReportOff: false,
      },
    };

    await recommendations.loadRecommendationData();

    const text = document.getElementById('setup-recommendations-root')?.textContent ?? '';
    expect(text.indexOf('Choose what PELS does')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Choose what PELS does')).toBeLessThan(text.indexOf('Use built-in device control for Connected 300'));
  });

  it('does not claim an all-clear or offer a retry while price setup is loading', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    afterSetupRead = { state: 'loading' };

    await recommendations.loadRecommendationData();

    const text = document.getElementById('setup-recommendations-root')?.textContent ?? '';
    expect(text).toContain('Checking for more suggestions');
    expect(text).not.toContain('Try again');
    expect(text).not.toContain('No setup suggestions right now');
  });

  it.each(['retry', 'revisit'])('recovers after-setup recommendations on %s', async (action) => {
    const recommendations = await loadSubject([]);
    const resolved = afterSetupRead;
    afterSetupRead = { state: 'unavailable' };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    const listeners = vi.spyOn(document, 'addEventListener');
    try {
      recommendations.initRecommendationSurfaces({ openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() });
      await recommendations.loadRecommendationData();
      const page = document.getElementById('setup-recommendations-root')!;
      const retry = [...page.querySelectorAll('md-text-button')].find(button => button.textContent === 'Try again');
      expect(retry).toBeDefined();
      loadAfterSetupFacts.mockImplementationOnce(async () => { afterSetupRead = resolved; });
      if (action === 'retry') retry!.dispatchEvent(new MouseEvent('click'));
      else document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => expect(page.textContent).toContain('No setup suggestions right now'));
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
      listeners.mockRestore();
    }
  });

  it('retries setup prices even when sibling after-setup facts resolved', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    if (afterSetupRead.state !== 'resolved') throw new Error('Expected resolved setup facts');
    const resolved = afterSetupRead;
    afterSetupRead = { ...resolved, checksIncomplete: true };
    await recommendations.loadRecommendationData();
    const prices = await import('../src/ui/setupPricesLoad.ts');
    const retryPrices = vi.spyOn(prices, 'loadSetupPrices').mockResolvedValue();
    try {
      const page = document.getElementById('setup-recommendations-root')!;
      const retry = [...page.querySelectorAll('md-text-button')].find(button => button.textContent === 'Try again');
      expect(retry).toBeDefined();
      loadAfterSetupFacts.mockImplementationOnce(async () => { afterSetupRead = resolved; });
      retry!.dispatchEvent(new MouseEvent('click'));
      await vi.waitFor(() => expect(page.textContent).toContain('No setup suggestions right now'));
      expect(retryPrices).toHaveBeenCalledOnce();
    } finally {
      retryPrices.mockRestore();
    }
  });

  it('retries the power, capacity and battery-plan reads for an unavailable setup path', async () => {
    const recommendations = await loadSubject([]);
    const path = await import('../src/ui/setupPathFacts.ts');
    const homey = await import('../src/ui/homey.ts');
    const powerAdvice = await import('../src/ui/hardCapReachRecommendation.ts');
    const pathRead = vi.spyOn(path, 'readSetupPath').mockReturnValue({ state: 'unavailable' });
    const powerStatus = vi.spyOn(powerAdvice, 'readHardCapReachStatus').mockReturnValue('unavailable');
    const invalidate = vi.spyOn(homey, 'invalidateApiCache');
    const retrySetupPathReads = vi.fn().mockResolvedValue(undefined);
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces(
      { openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() }, retrySetupPathReads,
    );
    try {
      afterSetupRead = { state: 'unavailable' };
      getSetting.mockResolvedValue({});
      callApi.mockResolvedValue(resolvedCars());
      await recommendations.loadRecommendationData();
      const page = document.getElementById('setup-recommendations-root')!;
      const retry = [...page.querySelectorAll('md-text-button')].find(button => button.textContent === 'Try again');
      expect(retry).toBeDefined();
      retry!.dispatchEvent(new MouseEvent('click'));
      await vi.waitFor(() => expect(retrySetupPathReads).toHaveBeenCalledOnce());
      expect(invalidate.mock.calls.filter(([route]) => route === SETTINGS_UI_POWER_PATH)).toHaveLength(1);
    } finally {
      invalidate.mockRestore();
      powerStatus.mockRestore();
      pathRead.mockRestore();
      for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
      listeners.mockRestore();
    }
  });

  it('shows the failed charger check and retries it from the page', async () => {
    const recommendations = await loadSubject([device({ isEvCharger: true })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    chargingApi.mockRejectedValueOnce(new Error('Charging service unavailable'));
    await recommendations.loadRecommendationData();
    const page = document.getElementById('setup-recommendations-root')!;
    expect(page.textContent).toContain('couldn’t be refreshed');
    expect(page.textContent).not.toContain('No setup suggestions right now');
    const retry = [...page.querySelectorAll('md-text-button')].find(button => button.textContent === 'Try again');
    retry!.dispatchEvent(new MouseEvent('click'));
    await vi.waitFor(() => expect(page.textContent).toContain('No setup suggestions right now'));
  });

  it('redraws membership-dependent suggestions when Main-home ownership changes', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    afterSetupRead = {
      state: 'resolved',
      facts: {
        setupComplete: true,
        devices: [{
          temperature: true,
          limitable: false,
          taskCapable: true,
          heatsWaterOnTask: false,
          priceConfigured: false,
          usesSolarSurplus: false,
        }],
        priceOptimizationEnabled: true,
        priceSource: { kind: 'needs_setup' },
        solarSurplusAvailable: false,
        smartTaskConfigured: false,
        market: { state: 'unavailable' },
        belgianHomeOnHourlyPeriod: false,
        solarExportUnpriced: false,
        dailyDiagnosticsReportOff: false,
      },
    };

    await recommendations.loadRecommendationData();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      expect(surface?.textContent).toContain('Choose what PELS does');

      afterSetupRead = {
        state: 'resolved',
        facts: { ...afterSetupRead.facts, devices: [] },
      };
      publishHomeScopeChange();

      expect(surface?.textContent).not.toContain('Choose what PELS does');
      expect(surface?.textContent).toContain('No setup suggestions right now');
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('rechecks a Flow conflict immediately and removes a cleared recommendation', async () => {
    const conflictedDevice = device({
      available: true,
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' },
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: false,
      },
    });
    const recommendations = await loadSubject([conflictedDevice]);
    getSetting.mockResolvedValue({});
    callApi.mockImplementation(async (_method: string, path: string) => {
      if (path === SETTINGS_UI_RECOMMENDATION_CARS_PATH) return resolvedCars();
      return {};
    });
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [{
        id: conflictedDevice.id,
        controlAdapter: { ...conflictedDevice.controlAdapter!, activationEnabled: true },
      }],
      evSocReporters: [],
      ignoredPowerUsageFlows: { state: 'none' },
    });

    await recommendations.loadRecommendationData();
    // No charger has a car selected: the boot reads no Flows.
    expect(refreshFlowConflictsApi).not.toHaveBeenCalled();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      expect(surface?.textContent).toContain('Use built-in device control for Connected 300');
      const checkAgain = [...surface!.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Check again');

      checkAgain?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

      await vi.waitFor(() => {
        expect(surface?.textContent).not.toContain('Built-in device control is paused for Connected 300');
        expect(surface?.textContent).toContain('No setup suggestions right now');
      });
      expect(refreshFlowConflictsApi).toHaveBeenCalledWith('POST', SETTINGS_UI_REFRESH_FLOW_CONFLICTS_PATH, {});
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('reads the battery-reporting Flows once a car is selected after boot', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [{ id: charger.id }],
      evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    });
    await recommendations.loadRecommendationData();
    expect(refreshFlowConflictsApi).not.toHaveBeenCalled();

    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() });
    try {
      state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
      document.dispatchEvent(new CustomEvent('ev-car-associations-updated'));
      const surface = document.getElementById('setup-recommendations-root');
      await vi.waitFor(() => {
        expect(surface?.textContent).toContain('Remove unused battery reporting for Easee');
      });

      // Read once; another selection keeps them.
      document.dispatchEvent(new CustomEvent('ev-car-associations-updated'));
      await Promise.resolve();
      expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(1);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('shows selected-car battery reporting as a Flow conflict and preserves the last good scan', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [{ id: charger.id }],
      evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    });

    await recommendations.loadRecommendationData();

    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Remove unused battery reporting for Easee');
    expect(surface?.textContent).toContain('Report car battery');

    // Opening the page scans the Flows again; this scan fails.
    refreshFlowConflictsApi.mockRejectedValue(new Error('Flow API unavailable'));
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() });
    try {
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => {
        expect(surface?.textContent).toContain('Some recommendation checks couldn’t be refreshed right now');
      });
      expect(surface?.textContent).toContain('Remove unused battery reporting for Easee');
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('names a Flow whose Report power usage readings PELS ignores, and withdraws it once the Flow is gone', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [],
      evSocReporters: [],
      ignoredPowerUsageFlows: { state: 'present', flowCount: 1, flowName: 'Strømforbruk' },
    });
    await recommendations.loadRecommendationData();

    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => {
        expect(surface?.textContent).toContain('Remove unused power reporting');
      });
      expect(surface?.textContent).toContain('the “Report power usage” action in the Flow “Strømforbruk”');

      refreshFlowConflictsApi.mockResolvedValue({ devices: [], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => {
        expect(surface?.textContent).not.toContain('Remove unused power reporting');
      });
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('withdraws the unmatched-car warning when the car list fails to refresh', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Kia EV6', available: true, matchHistory: { state: 'resolved', chargerMatches: [] } }],
    });
    refreshFlowConflictsApi.mockResolvedValue({
      devices: [{ id: charger.id }],
      evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    });

    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Easee has no battery level');

    // "Not matched yet" may no longer hold, so a stale list advises nothing.
    // A `devices_updated` push re-reads the car list (`realtime.ts`).
    callApi.mockResolvedValue({ state: 'unavailable' });
    await recommendations.refreshCarInventory();
    expect(surface?.textContent).not.toContain('Easee has no battery level');
    expect(surface?.textContent).not.toContain('Remove unused battery reporting for Easee');
  });

  it('offers a retry when the selected-car Flow inventory is unavailable', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi
      .mockRejectedValueOnce(new Error('Flow API unavailable'))
      .mockResolvedValue({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });

    await recommendations.loadRecommendationData();

    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Some recommendation checks couldn’t be refreshed right now');
    const retry = [...surface!.querySelectorAll('md-text-button')]
      .find((button) => button.textContent === 'Try again');
    retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await vi.waitFor(() => {
      expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(2);
      expect(surface?.textContent).not.toContain('Some recommendation checks couldn’t be refreshed right now');
    });
  });

  it('retries the Flow scan on the same tap that recovers a car association', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociationsLoaded = false;
    const readAssociation = vi.fn()
      .mockRejectedValueOnce(new Error('Car associations unavailable'))
      .mockResolvedValue({ [charger.id]: { carIds: ['car-1'] } });
    getSetting.mockImplementation(async (key: string) => key === 'ev_car_associations' ? readAssociation() : {});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi
      .mockRejectedValueOnce(new Error('Flow API unavailable'))
      .mockResolvedValue({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });

    const listeners = vi.spyOn(document, 'addEventListener');
    try {
      recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn(), openPanel: vi.fn(), openDevice: vi.fn() });
      await recommendations.loadRecommendationData();
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      const surface = document.getElementById('setup-recommendations-root')!;
      await vi.waitFor(() => {
        expect(refreshFlowConflictsApi).toHaveBeenCalledOnce();
        expect(surface.textContent).toContain('Some recommendation checks couldn’t be refreshed right now');
      });
      const retry = [...surface.querySelectorAll('md-text-button')].find((button) => button.textContent === 'Try again');
      expect(retry).toBeDefined();
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(readAssociation).toHaveBeenCalledTimes(2);
        expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(2);
        expect(surface.textContent).not.toContain('Some recommendation checks couldn’t be refreshed right now');
      });
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
      listeners.mockRestore();
    }
  });

  it('queues a stale selected-car Flow retry after an older advisory scan', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    let releaseAdvisory: () => void = () => {};
    const advisoryGate = new Promise<void>((resolve) => { releaseAdvisory = resolve; });
    refreshFlowConflictsApi
      .mockResolvedValueOnce({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } })
      .mockRejectedValueOnce(new Error('Flow API unavailable'))
      .mockImplementationOnce(async () => {
        await advisoryGate;
        return {
          devices: [{ id: charger.id }],
          evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Outdated Flow scan' }],
          ignoredPowerUsageFlows: { state: 'none' },
        };
      })
      .mockResolvedValue({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });

    await recommendations.loadRecommendationData();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => {
        expect(surface?.textContent).toContain('Some recommendation checks couldn’t be refreshed right now');
      });

      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(3));
      const retry = [...surface!.querySelectorAll('md-text-button')]
        .find((button) => button.textContent === 'Try again');
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(3);

      releaseAdvisory();
      await vi.waitFor(() => {
        expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(4);
        expect(surface?.textContent).not.toContain('Some recommendation checks couldn’t be refreshed right now');
        expect(surface?.textContent).not.toContain('Remove unused battery reporting for Easee');
      });
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('finds a reporting Flow added after the WebView loaded when recommendations opens', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi
      .mockResolvedValueOnce({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } })
      .mockResolvedValue({
        devices: [{ id: charger.id }],
        evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'New battery Flow' }],
        ignoredPowerUsageFlows: { state: 'none' },
      });

    await recommendations.loadRecommendationData();
    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).not.toContain('Remove unused battery reporting for Easee');
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));

      await vi.waitFor(() => {
        expect(surface?.textContent).toContain('Remove unused battery reporting for Easee');
      });
      expect(surface?.textContent).toContain('New battery Flow');
      expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(2);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('runs an explicit Flow check after an older advisory scan finishes', async () => {
    const charger = device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true });
    const recommendations = await loadSubject([charger]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi.mockResolvedValueOnce({
      devices: [{ id: charger.id }],
      evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    });

    await recommendations.loadRecommendationData();
    let releaseAdvisory: () => void = () => {};
    const advisoryGate = new Promise<void>((resolve) => { releaseAdvisory = resolve; });
    refreshFlowConflictsApi
      .mockImplementationOnce(async () => {
        await advisoryGate;
        return {
          devices: [{ id: charger.id }],
          evSocReporters: [{ chargerDeviceId: charger.id, flowName: 'Report car battery' }],
          ignoredPowerUsageFlows: { state: 'none' },
        };
      })
      .mockResolvedValue({ devices: [{ id: charger.id }], evSocReporters: [], ignoredPowerUsageFlows: { state: 'none' } });

    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => { expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(2); });

      const checkAgain = [...surface!.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Check again');
      checkAgain?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(2);

      releaseAdvisory();
      await vi.waitFor(() => {
        expect(refreshFlowConflictsApi).toHaveBeenCalledTimes(3);
        expect(surface?.textContent).not.toContain('Remove unused battery reporting for Easee');
      });
    } finally {
      releaseAdvisory();
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('disables every Flow-conflict action while the shared refresh is in flight', async () => {
    const flowConflict = {
      conflictingCapabilities: ['setDynamicChargerCurrent'],
      flowName: 'Elbillader',
    };
    const controlAdapter = {
      activationAvailable: true,
      activationEnabled: true,
    };
    const firstDevice = device({ available: true, flowConflict, controlAdapter });
    const secondDevice = device({
      id: 'device-2',
      name: 'Garage charger',
      available: true,
      flowConflict,
      controlAdapter,
    });
    const unrelatedDevice = device({
      id: 'device-3',
      name: 'Heat pump',
      available: true,
      controlAdapter: { ...controlAdapter, activationEnabled: false },
    });
    const evSocCharger = device({
      id: 'charger-1',
      name: 'Car charger',
      deviceClass: 'evcharger',
      isEvCharger: true,
    });
    const recommendations = await loadSubject([
      firstDevice,
      secondDevice,
      unrelatedDevice,
      evSocCharger,
    ]);
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSetting.mockResolvedValue({});
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshAttempts = 0;
    callApi.mockResolvedValue(resolvedCars(SELECTED_CAR));
    refreshFlowConflictsApi.mockResolvedValueOnce({
      devices: [firstDevice, secondDevice].map((entry) => ({
        id: entry.id,
        flowConflict: entry.flowConflict,
        controlAdapter: entry.controlAdapter,
      })),
      evSocReporters: [{ chargerDeviceId: evSocCharger.id, flowName: 'Report car battery' }],
      ignoredPowerUsageFlows: { state: 'none' },
    }).mockImplementation(async () => {
      refreshAttempts += 1;
      await refreshGate;
      return {
        devices: [firstDevice, secondDevice].map((entry) => ({
          id: entry.id,
          flowConflict: entry.flowConflict,
          controlAdapter: entry.controlAdapter,
        })),
        evSocReporters: [{ chargerDeviceId: evSocCharger.id, flowName: 'Report car battery' }],
        ignoredPowerUsageFlows: { state: 'none' },
      };
    });

    await recommendations.loadRecommendationData();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      const checkButtons = () => [...surface!.querySelectorAll('md-filled-tonal-button')]
        .filter((button) => ['Check again', 'Checking…'].includes(button.textContent?.trim() ?? ''));

      expect(checkButtons()).toHaveLength(3);
      checkButtons()[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await vi.waitFor(() => {
        expect(checkButtons()).toHaveLength(3);
        expect(checkButtons().every((button) => button.disabled)).toBe(true);
        const unrelatedAction = [...surface!.querySelectorAll('md-filled-tonal-button')]
          .find((button) => button.textContent?.trim() === 'Review device');
        expect(unrelatedAction?.disabled).toBe(false);
      });

      checkButtons()[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(refreshAttempts).toBe(1);

      releaseRefresh();
      await vi.waitFor(() => {
        expect(checkButtons().every((button) => !button.disabled)).toBe(true);
      });
    } finally {
      releaseRefresh();
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('keeps the last good conflict after a malformed refresh and allows retry', async () => {
    const conflictedDevice = device({
      available: true,
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Elbillader' },
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: true,
      },
    });
    const recommendations = await loadSubject([conflictedDevice]);
    const { primeApiCache } = await import('../src/ui/homey.ts');
    getSetting.mockResolvedValue({});
    let refreshAttempts = 0;
    callApi.mockResolvedValue(resolvedCars());
    refreshFlowConflictsApi.mockImplementation(async () => {
      refreshAttempts += 1;
      return {
        devices: refreshAttempts === 1
          ? []
          : [{
            id: conflictedDevice.id,
            flowConflict: refreshAttempts === 2
              ? { conflictingCapabilities: 'malformed' }
              : undefined,
            controlAdapter: refreshAttempts === 3
              ? { ...conflictedDevice.controlAdapter!, activationEnabled: 'malformed' }
              : refreshAttempts === 4
                ? { ...conflictedDevice.controlAdapter!, activationEnabled: true }
                : conflictedDevice.controlAdapter,
          }],
        evSocReporters: [],
        ignoredPowerUsageFlows: { state: 'none' },
      };
    });

    await recommendations.loadRecommendationData();
    // No charger has a car selected, so the boot leaves the Flow scan to the
    // owner's "Check again" and the runtime's own scans.
    expect(refreshAttempts).toBe(0);
    primeApiCache(SETTINGS_UI_DEVICES_PATH, {
      devices: [conflictedDevice],
      inverterDevices: [], continuousBatteryPlans: {},
      chargerPhasePresets: { state: 'resolved', presets: {} },
      hasManagedSolarDevice: false,
      hasExhibitedExport: false,
      surplusPoolReachable: false,
    });
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    try {
      const surface = document.getElementById('setup-recommendations-root');
      // The body also says "Check again", so wait on the button, not the surface text.
      const checkAgainButton = () => [...surface!.querySelectorAll('md-filled-tonal-button')]
        .find((button) => button.textContent?.trim() === 'Check again');
      const clickCheckAgain = () => checkAgainButton()
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

      clickCheckAgain();
      await vi.waitFor(() => {
        expect(refreshAttempts).toBe(1);
        expect(checkAgainButton()).toBeDefined();
      });
      expect(surface?.textContent).toContain('Built-in device control is paused for Connected 300');
      primeApiCache(SETTINGS_UI_DEVICES_PATH, {
        devices: [conflictedDevice],
        inverterDevices: [], continuousBatteryPlans: {},
        chargerPhasePresets: { state: 'resolved', presets: {} },
        hasManagedSolarDevice: false,
        hasExhibitedExport: false,
        surplusPoolReachable: false,
      });

      clickCheckAgain();
      await vi.waitFor(() => {
        expect(refreshAttempts).toBe(2);
        expect(checkAgainButton()).toBeDefined();
      });
      expect(surface?.textContent).toContain('Built-in device control is paused for Connected 300');
      const { getTargetDevices } = await import('../src/ui/devices.ts');
      await expect(getTargetDevices()).resolves.toEqual([conflictedDevice]);

      clickCheckAgain();
      await vi.waitFor(() => {
        expect(refreshAttempts).toBe(3);
        expect(checkAgainButton()).toBeDefined();
      });
      expect(surface?.textContent).toContain('Built-in device control is paused for Connected 300');

      clickCheckAgain();
      await vi.waitFor(() => {
        expect(surface?.textContent).not.toContain('Built-in device control is paused for Connected 300');
      });
      expect(refreshAttempts).toBe(4);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('takes absent dismissals the bootstrap served as none, without cold-start retries', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    // The spec's real `homey.ts` outlives the module reset, so the served key
    // is dropped again for the specs after this one.
    const { applyBootstrapSettings, invalidateSettingCache } = await import('../src/ui/homey.ts');
    applyBootstrapSettings({ setup_recommendation_dismissals: null });
    try {
      getSetting.mockResolvedValueOnce(null);
      callApi.mockResolvedValue(resolvedCars());

      await recommendations.loadRecommendationData();

      expect(getSettingFresh).not.toHaveBeenCalled();
      expect(document.getElementById('setup-recommendations-root')?.textContent)
        .toContain('Use built-in device control for Connected 300');
    } finally {
      invalidateSettingCache('setup_recommendation_dismissals');
    }
  });

  it('retries a cold-start dismissal gap before treating the setting as absent', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    getSetting.mockResolvedValueOnce(undefined);
    getSettingFresh.mockResolvedValueOnce({ 'built-in-control:device-1': 1 });
    callApi.mockResolvedValue(resolvedCars());

    await recommendations.loadRecommendationData();

    expect(getSettingFresh).toHaveBeenCalledWith('setup_recommendation_dismissals');
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
  });

  it.each(['thrown', 'malformed'])('keeps known guidance on a cold %s dismissal read and allows retry', async (failure) => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    if (failure === 'thrown') {
      getSetting.mockRejectedValueOnce(new Error('settings unavailable'));
      getSettingFresh.mockRejectedValue(new Error('settings unavailable'));
    } else {
      getSetting.mockResolvedValueOnce('malformed');
      getSettingFresh.mockResolvedValue('malformed');
    }
    callApi.mockResolvedValue(resolvedCars());

    await recommendations.loadRecommendationData();

    const surface = document.getElementById('setup-recommendations-root');
    expect(surface?.textContent).toContain('Use built-in device control for Connected 300');
    expect(surface?.textContent).toContain('Dismissed recommendations couldn’t be read');
    expect(surface?.textContent).toContain('Try again');
    expect(surface?.textContent).not.toContain('Checking your configuration');
    expect(surface?.textContent).not.toContain('Some recommendation checks couldn’t be refreshed');
    expect([...surface!.querySelectorAll('md-text-button')].some((button) => button.textContent === 'Dismiss'))
      .toBe(false);
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
    expect(document.getElementById('settings-nav-chip-recommendations')?.hidden).toBe(true);
    expect(acknowledgeApi).not.toHaveBeenCalled();

    getSetting.mockResolvedValueOnce({});
    const retry = [...surface!.querySelectorAll('md-text-button')]
      .find((button) => button.textContent === 'Try again');
    retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(surface?.textContent).not.toContain('Dismissed recommendations couldn’t be read');
    });
    expect(getSetting).toHaveBeenCalledTimes(2);
  });

  it('refreshes added, renamed and removed cars without reloading dismissal settings', async () => {
    const recommendations = await loadSubject([device({ deviceClass: 'evcharger', isEvCharger: true })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars());
    await recommendations.loadRecommendationData();
    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
    const surface = document.getElementById('setup-recommendations-root');
    try {
      // Each `devices_updated` push re-reads the car list (`realtime.ts`).
      callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Polestar' }]));
      void recommendations.refreshCarInventory();
      await vi.waitFor(() => { expect(surface?.textContent).toContain('Select Polestar on '); });

      let resolveOldCars!: (value: ReturnType<typeof resolvedCars>) => void;
      callApi.mockReturnValueOnce(new Promise((resolve) => { resolveOldCars = resolve; }));
      const callsBeforeRefresh = callApi.mock.calls.length;
      void recommendations.refreshCarInventory();
      // Two more device changes during the read share one follow-up fetch.
      expect(surface?.textContent).not.toContain('Some recommendation checks couldn’t be refreshed');
      void recommendations.refreshCarInventory();
      void recommendations.refreshCarInventory();
      callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Current car' }]));
      resolveOldCars(resolvedCars([{ id: 'car-1', name: 'Obsolete car' }]));
      await vi.waitFor(() => { expect(surface?.textContent).toContain('Select Current car on '); });
      expect(surface?.textContent).not.toContain('Obsolete car');
      expect(callApi).toHaveBeenCalledTimes(callsBeforeRefresh + 2);

      callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Renamed car' }]));
      document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
      await vi.waitFor(() => { expect(surface?.textContent).toContain('Select Renamed car on '); });
      expect(surface?.textContent).not.toContain('Polestar');

      callApi.mockResolvedValue(resolvedCars());
      void recommendations.refreshCarInventory();
      await vi.waitFor(() => { expect(surface?.textContent).toContain('No setup suggestions right now'); });
      expect(surface?.textContent).not.toContain('Renamed car');
      expect(getSetting).toHaveBeenCalledOnce();
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('shows available car guidance while the independent dismissal read is still pending', async () => {
    const recommendations = await loadSubject([device({ deviceClass: 'evcharger', isEvCharger: true })]);
    let resolveDismissals!: (value: Record<string, number>) => void;
    getSetting.mockReturnValueOnce(new Promise((resolve) => { resolveDismissals = resolve; }));
    callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Polestar' }]));

    const loading = recommendations.loadRecommendationData();
    try {
      await vi.waitFor(() => {
        expect(document.getElementById('setup-recommendations-root')?.textContent)
          .toContain('Select Polestar on ');
      });
      expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
    } finally {
      resolveDismissals({ 'charger-car:car-1': 1 });
      await loading;
    }
    expect(document.getElementById('setup-recommendations-root')?.textContent).toContain('Dismissed');
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
  });

  it('preserves last-good dismissals on an unavailable read and clears them on explicit unset', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    getSetting.mockResolvedValueOnce({ 'built-in-control:device-1': 1 });
    callApi.mockResolvedValue(resolvedCars());

    await recommendations.loadRecommendationData();
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');

    getSetting.mockResolvedValueOnce(undefined);
    getSettingFresh.mockResolvedValue(undefined);
    await recommendations.loadRecommendationData();
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Dismissed');

    recommendations.clearRecommendationDismissals();
    expect(document.getElementById('setup-recommendations-banner-root')?.textContent)
      .toContain('1 recommendation');
  });

  it('reloads only dismissals when their setting changes', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    getSetting.mockResolvedValueOnce({});
    callApi.mockResolvedValue(resolvedCars());
    await recommendations.loadRecommendationData();
    const { createSettingsSetHandler } = await import('../src/ui/settingsChangeRouter.ts');
    getSetting.mockResolvedValueOnce({ 'built-in-control:device-1': 1 });

    createSettingsSetHandler()('setup_recommendation_dismissals');

    await vi.waitFor(() => {
      expect(document.getElementById('setup-recommendations-root')?.textContent).toContain('Dismissed');
    });
    expect(getSetting).toHaveBeenCalledTimes(2);
    expect(callApi).toHaveBeenCalledOnce();
  });

  it('does not let an older dismissal read undo an explicit unset', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    callApi.mockResolvedValue(resolvedCars());
    getSetting.mockResolvedValueOnce({ 'built-in-control:device-1': 1 });
    await recommendations.loadRecommendationData();

    let resolveSetting!: (value: unknown) => void;
    getSetting.mockReturnValueOnce(new Promise((resolve) => { resolveSetting = resolve; }));

    const loading = recommendations.loadRecommendationData();
    recommendations.clearRecommendationDismissals();
    resolveSetting({ 'built-in-control:device-1': 1 });
    await loading;

    expect(document.getElementById('setup-recommendations-banner-root')?.textContent)
      .toContain('1 recommendation');
  });

  it('does not let an older dismissal read undo a completed dismissal write', async () => {
    const recommendations = await loadSubject([device({
      flowConflict: { conflictingCapabilities: ['max_power_3000'] },
    })]);
    callApi.mockResolvedValue(resolvedCars());
    getSetting.mockResolvedValueOnce({});
    await recommendations.loadRecommendationData();

    let resolveSetting!: (value: unknown) => void;
    getSetting.mockReturnValueOnce(new Promise((resolve) => { resolveSetting = resolve; }));
    acknowledgeApi.mockResolvedValueOnce({ 'built-in-control:device-1': 1 });

    const loading = recommendations.loadRecommendationData();
    const dismiss = [...document.querySelectorAll('md-text-button')]
      .find((button) => button.textContent?.trim() === 'Dismiss');
    dismiss?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(acknowledgeApi).toHaveBeenCalledWith('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH, {
        id: 'built-in-control:device-1', expectedVersion: null, version: 1,
      });
    });

    resolveSetting({});
    await loading;

    expect(document.getElementById('setup-recommendations-banner-root')?.textContent).toBe('');
    expect(document.getElementById('setup-recommendations-root')?.textContent).toContain('Dismissed');
  });

  it('leaves a resolved car list alone when the page repaints its device list', async () => {
    const recommendations = await loadSubject([device({
      id: 'charger-1',
      name: 'Easee',
      deviceClass: 'evcharger',
      isEvCharger: true,
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Polestar 3' }]));
    await recommendations.loadRecommendationData();
    expect(callApi).toHaveBeenCalledTimes(1);

    const listeners = vi.spyOn(document, 'addEventListener');
    recommendations.initRecommendationSurfaces({ openPanel: vi.fn(), openDevice: vi.fn(), useQuarterHour: vi.fn() });
    try {
      // A Flow-conflict patch, a car selection or a local edit: nothing that
      // changes the runtime's device snapshot the car list is read from.
      document.dispatchEvent(new CustomEvent('devices-updated'));
      await Promise.resolve();
      expect(callApi).toHaveBeenCalledTimes(1);
    } finally {
      for (const [type, listener, options] of listeners.mock.calls) {
        document.removeEventListener(type, listener, options);
      }
      listeners.mockRestore();
    }
  });

  it('preserves last-good cars while unavailable and accepts a later resolved empty inventory', async () => {
    const recommendations = await loadSubject([device({
      id: 'charger-1',
      name: 'Easee',
      deviceClass: 'evcharger',
      isEvCharger: true,
    })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue(resolvedCars([{ id: 'car-1', name: 'Polestar 3' }]));

    await recommendations.loadRecommendationData();
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Select Polestar 3 on ');

    // A `devices_updated` push re-reads the car list (`realtime.ts`).
    callApi.mockResolvedValue({ state: 'unavailable' });
    await recommendations.refreshCarInventory();
    expect(callApi).toHaveBeenCalledTimes(4);
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Select Polestar 3 on ');
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('Some recommendation checks couldn’t be refreshed right now');

    callApi.mockResolvedValue(resolvedCars());
    await recommendations.refreshCarInventory();
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('No setup suggestions right now');
  });

  it('does not claim an all-clear while a car\'s match history is unreadable', async () => {
    const recommendations = await loadSubject([device({ id: 'charger-1', deviceClass: 'evcharger', isEvCharger: true })]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: { state: 'unavailable' } }],
    });

    await recommendations.loadRecommendationData();

    const text = document.getElementById('setup-recommendations-root')?.textContent;
    expect(text).not.toContain('No setup suggestions right now');
    expect(text).toContain('Some recommendation checks couldn’t be refreshed right now');
  });

  it('does not claim an all-clear when a last-good empty car inventory becomes unavailable', async () => {
    const recommendations = await loadSubject([]);
    getSetting.mockResolvedValue({});
    callApi.mockResolvedValueOnce(resolvedCars());

    await recommendations.loadRecommendationData();
    expect(document.getElementById('setup-recommendations-root')?.textContent)
      .toContain('No setup suggestions right now');

    // A `devices_updated` push re-reads the car list (`realtime.ts`).
    callApi.mockResolvedValue({ state: 'unavailable' });
    await recommendations.refreshCarInventory();

    const text = document.getElementById('setup-recommendations-root')?.textContent;
    expect(text).toContain('Some recommendation checks couldn’t be refreshed right now');
    expect(text).toContain('No suggestions from the checks that finished');
    expect(text).not.toContain('No setup suggestions right now');
  });
});


it.each(['failed_read', 'tab_revisit'] as const)('refreshes charging recommendations after %s without waiting for the cache', async (scenario) => {
  const recommendations = await loadSubject([device({ isEvCharger: true })]);
  getSetting.mockResolvedValue({});
  callApi.mockResolvedValue(resolvedCars());
  await recommendations.loadRecommendationData();
  if (scenario === 'failed_read') chargingApi.mockRejectedValueOnce(new Error('Unavailable'));
  const listeners = vi.spyOn(document, 'addEventListener');
  recommendations.initRecommendationSurfaces({ useQuarterHour: vi.fn().mockResolvedValue(undefined), openPanel: vi.fn(), openDevice: vi.fn() });
  try {
    const initialCalls = chargingApi.mock.calls.length;
    document.dispatchEvent(new Event('charging-control-changed'));
    await vi.waitFor(() => expect(chargingApi.mock.calls.length).toBeGreaterThan(initialCalls));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const callsBeforeRetry = chargingApi.mock.calls.length;
    chargingApi.mockResolvedValue([{ deviceId: 'device-1', name: 'Garage',
      setup: { method: 'built_in', confirmation: 'single_charger' },
      scope: 'installation', usesHomeyApiKey: false, supportsAppAction: true, capabilityWritable: true, sharedInstallation: false,
      flowCheck: 'conflict', flowNames: ['Current bridge'], currentRoute: 'flow' }]);
    document.dispatchEvent(scenario === 'failed_read'
      ? new Event('devices-updated')
      : new CustomEvent('pels:tab-shown', { detail: { tabId: 'recommendations' } }));
    await vi.waitFor(() => {
      expect(chargingApi.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
      expect(document.getElementById('setup-recommendations-root')?.textContent)
        .toContain('Built-in current control is paused for Garage');
    });
  } finally {
    for (const [type, listener, options] of listeners.mock.calls) document.removeEventListener(type, listener, options);
    listeners.mockRestore();
  }
});

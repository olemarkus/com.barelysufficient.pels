import api from '../../api';
import { partialDouble } from '../helpers/partialDouble';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { createWeatherHistoryStore } from '../../lib/weather/weatherHistoryStore';
// The boot window at the host-API façade. The settings/widget side sees the
// app's methods, which exist from construction, so whether the daily budget is
// READABLE has to be answered here, by the one object that can see whether the
// service was wired.
//
// The split under test: the read degrades to its named `unavailable` member,
// because that member exists precisely for this window; the two writes throw,
// because a command that cannot run must fail loudly rather than report a
// state it did not reach.
import { describe, expect, it, vi } from 'vitest';
import Homey from 'homey';
import { UNAVAILABLE_USER_OBJECTIVES } from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { SmartTaskAppContext } from '../../setup/appInit/runtimeUserObjectives';
import { withAppHostApi } from '../../setup/appHostApi';
import type { AppContext } from '../../lib/app/appContext';
import type { DailyBudgetUiRead } from '../../lib/dailyBudget/dailyBudgetTypes';
import { WeatherRuntime } from '../../lib/weather/weatherRuntime';
import { createWeatherCollector } from '../../setup/appInit/createWeatherCollector';
import type { BackgroundCollectors } from '../../setup/appInit/startBackgroundCollectors';
import { MockSettings } from '../mocks/homey';
import type { HomeTrackerPersistence } from '../../lib/power/homeTrackerPersistence';
import { MeterMonthlyPeaks } from '../../lib/power/meterMonthlyPeak';

const createHostApi = (
  dailyBudgetService: AppContext['dailyBudgetService'],
  overrides: Partial<AppContext> = {},
  weather?: WeatherRuntime,
) => {
  const Base = withAppHostApi(Homey.App);
  class TestHostApi extends Base {
    protected readonly context = partialDouble<SmartTaskAppContext>({
      dailyBudgetService, readUserObjectiveStore: () => UNAVAILABLE_USER_OBJECTIVES, ...overrides,
    });
    protected readonly getHomeOperatingMode = () => 'Home';
    protected readonly setHomeOperatingMode = (mode: string) => ({ previous: 'Home', resolved: mode });
    protected readonly reloadHomeModeCatalog = () => {};
    public readonly readGoverningModeTargetC = () => null;
    protected readonly resolveHomeModeName = (mode: string) => mode;
    protected readonly getHomeModeNames = () => new Set(['Home']);
    protected readonly listDeviceTargetModes = () => null;
    protected readonly setDeviceModeTarget = () => ({ state: 'unavailable' as const });

    protected readonly smartTaskApi = {} as never;

    protected readonly smartTaskPayloads = {} as never;

    public readonly mainTracker = partialDouble<HomeTrackerPersistence>({});

    protected readonly shutdown = { isStopped: () => false };

    protected capacityFollowMonthPeak = false;

    protected readonly meterMonthlyPeaks = new MeterMonthlyPeaks();

    protected readonly runtime = {
      backgroundCollectors: weather ? partialDouble<BackgroundCollectors>({ weather }) : undefined,
    };

    public getTaskPricePeriodsForUi = () => [];

    public getCombinedPricesForUi = (): unknown => null;

    protected registerAppFlowCards(): void {}
  }
  return new TestHostApi();
};

describe('AppHostApi boot window', () => {
  it('reads unavailable while the service is not wired yet', () => {
    expect(createHostApi(undefined).getDailyBudgetUiPayload()).toEqual({ kind: 'unavailable' });
  });

  it('fails loudly on the two writes instead of reporting an apply that never ran', () => {
    const api = createHostApi(undefined);
    expect(() => api.previewDailyBudgetModel({})).toThrow('DailyBudgetService must be initialized');
    expect(() => api.applyDailyBudgetModel({})).toThrow('DailyBudgetService must be initialized');
  });

  it('serves the wired service once it exists', () => {
    const read: DailyBudgetUiRead = { kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' } };
    const getUiPayload = vi.fn((): DailyBudgetUiRead => read);
    expect(createHostApi({ getUiPayload } as never).getDailyBudgetUiPayload()).toBe(read);
    expect(getUiPayload).toHaveBeenCalledTimes(1);
  });

  it('rejects price setup suggestions before their owner is wired', async () => {
    await expect(createHostApi(undefined).suggestPriceSetup())
      .rejects.toThrow('Price setup suggestions are unavailable during startup.');
  });

  it('reports price-optimization setup as unavailable before its owner is wired', () => {
    expect(createHostApi(undefined).readPriceOptimizationSetup()).toEqual({ state: 'unavailable' });
  });
});


describe('budget history app API wiring', () => {
  it('reads persisted evidence through the actual API handler even without a running weather collector', async () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    try {
      createWeatherHistoryStore(db).write({ records: [{
        dateKey: '2026-10-01', kwhTotal: 42.5, appliedBudgetKwh: 112.8,
        tempMeanC: 16, tempMinC: 12, tempMaxC: 18, tempSampleCount: 24,
        quality: { partialTemp: false, missingKwh: false, unreliablePower: false, backfilled: false },
      }] });
      const context = partialDouble<AppContext>({
        homey: { settings: new MockSettings() } as unknown as AppContext['homey'],
        getUserdataDatabase: () => db, getNow: () => new Date('2026-10-03T06:00:00Z'),
        getTimeZone: () => 'Europe/Oslo',
      });
      const createCollector = vi.fn(() => createWeatherCollector(context, () => ({})));
      const weather = new WeatherRuntime(context.homey.settings, createCollector);
      const host = createHostApi(undefined, context, weather);
      const homey = partialDouble<Homey.App['homey']>({ app: host });
      await expect(api.ui_weather_advisor_readout({ homey })).resolves.toEqual({ kind: 'inactive' });
      expect(createCollector).not.toHaveBeenCalled();
      const query = { from: '2026-10-01', to: '2026-10-02' };
      const days = await api.diagnostics_budget_days({ homey, query });
      expect(days.records[0]).toMatchObject({ dateKey: '2026-10-01', kwhTotal: 42.5, appliedBudgetKwh: 112.8 });
      expect(days.meta.missingDates).toEqual(['2026-10-02']);
      const decisions = await api.diagnostics_budget_decisions({ homey, query });
      expect(decisions.records).toEqual([]);
      expect(decisions.meta.missingDates).toEqual(['2026-10-01', '2026-10-02']);
      expect(createCollector).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });

  it('reports the startup window instead of building a second store', () => {
    const host = createHostApi(undefined);
    expect(() => host.getBudgetDailyHistory({ from: '2026-10-01', to: '2026-10-02' }))
      .toThrow('Budget history is unavailable during startup');
    expect(() => host.getBudgetDecisionHistory({ from: '2026-10-01', to: '2026-10-02' }))
      .toThrow('Budget history is unavailable during startup');
  });
});

describe('web app version API', () => {
  // The standalone web app picks its settings UI build from this answer, so it
  // must come from the manifest alone and work before the app is wired.
  it('answers the manifest version, timezone and Homey id without a running app', async () => {
    const homey = partialDouble<Homey.App['homey']>({
      manifest: partialDouble<Homey.App['homey']['manifest']>({ version: '3.20.0' }),
      settings: partialDouble<Homey.App['homey']['settings']>({ get: () => undefined }),
      clock: partialDouble<Homey.App['homey']['clock']>({ getTimezone: () => 'Europe/Oslo' }),
      cloud: partialDouble<Homey.App['homey']['cloud']>({
        getHomeyId: async () => 'aaaaaaaaaaaaaaaaaaaaaaaa',
        getLocalAddress: async () => '192.168.1.50:80',
      }),
    });
    await expect(api.ui_version({ homey })).resolves.toEqual({
      version: '3.20.0',
      timeZone: 'Europe/Oslo',
      homeyId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      localAddress: '192.168.1.50:80',
      cloudHost: null,
    });
  });

  it('still answers when Homey cannot say its home-network address', async () => {
    const homey = partialDouble<Homey.App['homey']>({
      manifest: partialDouble<Homey.App['homey']['manifest']>({ version: '3.20.0' }),
      settings: partialDouble<Homey.App['homey']['settings']>({ get: () => undefined }),
      clock: partialDouble<Homey.App['homey']['clock']>({ getTimezone: () => 'Europe/Oslo' }),
      cloud: partialDouble<Homey.App['homey']['cloud']>({
        getHomeyId: async () => 'aaaaaaaaaaaaaaaaaaaaaaaa',
        getLocalAddress: async () => {
          throw new Error('not available');
        },
      }),
    });
    await expect(api.ui_version({ homey })).resolves.toMatchObject({ localAddress: null });
  });

  // Homey cannot say its cloud cluster, so the settings page saves the host it
  // was served from and PELS hands it to the web app.
  describe('the cloud host', () => {
    const HOMEY_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const CLOUD_HOST = `https://${HOMEY_ID}.homey.fixture.homeypro.net`;
    const homeyWithSaved = (saved: unknown) => partialDouble<Homey.App['homey']>({
      manifest: partialDouble<Homey.App['homey']['manifest']>({ version: '3.21.1' }),
      settings: partialDouble<Homey.App['homey']['settings']>({
        get: (key: string) => (key === 'web_app_cloud_host' ? saved : undefined),
      }),
      clock: partialDouble<Homey.App['homey']['clock']>({ getTimezone: () => 'Europe/Oslo' }),
      cloud: partialDouble<Homey.App['homey']['cloud']>({
        getHomeyId: async () => HOMEY_ID,
        getLocalAddress: async () => '192.168.1.50:80',
      }),
    });

    it('answers the host the settings page saved', async () => {
      await expect(api.ui_version({ homey: homeyWithSaved(CLOUD_HOST) }))
        .resolves.toMatchObject({ cloudHost: CLOUD_HOST });
    });

    it.each([
      ['nothing saved', undefined],
      ['another Homey\'s cloud host', CLOUD_HOST.replace(HOMEY_ID, 'cccccccccccccccccccccccc')],
      ['the relay', `https://${HOMEY_ID}.connect.athom.com`],
      ['another site', 'https://example.com'],
      ['junk', 42],
    ])('answers none for %s', async (_label, saved) => {
      await expect(api.ui_version({ homey: homeyWithSaved(saved) })).resolves.toMatchObject({ cloudHost: null });
    });
  });
});

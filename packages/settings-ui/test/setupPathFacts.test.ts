import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
import type { PriceTimelineRead } from '../../contracts/src/priceTimeline.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../shared-domain/src/settings/continuousBatteryPlan.ts';
import type { CapacityScalarSettings } from '../../contracts/src/capacitySettings.ts';

// The module holds the facts between publishes, so each test loads a fresh copy
// (and the `state` it reads) rather than inheriting the last test's.
// Prices nothing uses: the Prices step stays out of these tests unless one
// publishes otherwise.
const nativePrices = (...starts: number[]): PriceTimelineRead => ({
  state: 'ready', priceUnit: 'SEK', hasExportPrice: false, lines: { average: 1, cheapAtOrBelow: 0.7, expensiveFrom: 1.3 },
  periods: starts.map(start => ({ startsAt: new Date(start).toISOString(), durationMinutes: 15, importPrice: 0.2, level: 'cheap' })),
});

const NO_PRICE_USE = {
  priceTimeline: { state: 'unavailable', reason: 'no_prices' } as const,
  respondToPrices: false,
  source: { scheme: 'flow', basis: { kind: 'chosen' } } as const,
  budgetShapesByPrice: false,
  status: { state: 'complete' as const, summary: 'Flow' },
};

const loadUnpublished = async (membershipByDeviceId: Readonly<Record<string, string>> = {}) => {
  vi.resetModules();
  vi.doMock('../src/ui/homeScope.ts', () => ({
    readHomeMembership: () => ({ state: 'resolved', membershipByDeviceId }),
    subscribeToHomeScope: () => undefined,
  }));
  const facts = await import('../src/ui/setupPathFacts.ts');
  const { state } = await import('../src/ui/state.ts');
  state.smartTaskReport = smartTaskReportFixture();
  return { facts, state };
};

const load = async (membershipByDeviceId: Readonly<Record<string, string>> = {}) => {
  const loaded = await loadUnpublished(membershipByDeviceId);
  loaded.facts.publishSetupPrices(NO_PRICE_USE);
  loaded.facts.publishSetupBatteryPlans({});
  return loaded;
};

const NEVER = { state: 'never' as const, remedy: 'No power readings yet.' };
const RECEIVED = { state: 'received' as const };

const running: CapacityScalarSettings = {
  capacityEnabled: true,
  gridImportLimitKw: null,
  gridImportCeiling: { kind: 'off' },
  limitKw: 10, marginKw: 0.2, dryRun: true, periodMinutes: 60, followMonthPeak: false,
};

const hardCapDetail = (facts: Awaited<ReturnType<typeof load>>['facts']): string | undefined => {
  const read = facts.readSetupPath();
  return read.state === 'open'
    ? read.path.steps.find((step) => step.id === 'hardCap')?.detail
    : undefined;
};

describe('setup path facts', () => {
  it('distinguishes no Smart tasks from an unavailable roster in the home counts', async () => {
    const { state } = await load();
    const { countMainHomeJobs } = await import('../src/ui/mainHomeDevices.ts');
    state.devicesLoaded = true;
    expect(countMainHomeJobs(1000)).toMatchObject({ state: 'counted', smartTaskDeviceCount: 0 });
    state.smartTaskReport = null;
    expect(countMainHomeJobs(1000)).toEqual({ state: 'uncounted' });
  });

  it('keeps the Belgian period recommendation when both constraints are enabled', async () => {
    const { facts } = await load();
    facts.publishSetupMarket({ state: 'resolved', country: 'BE' });
    facts.publishSetupHardCapRead(true, { ...running, gridImportLimitKw: 3.3 });
    expect(facts.isBelgianHomeOnHourlyPeriod()).toBe(true);
    facts.publishSetupHardCapRead(true, { ...running, gridImportLimitKw: 3.3, capacityEnabled: false });
    expect(facts.isBelgianHomeOnHourlyPeriod()).toBe(false);
  });

  it('does not recommend changing the period of a peak-hours tariff', async () => {
    const { facts } = await load();
    facts.publishSetupMarket({ state: 'resolved', country: 'BE' });
    facts.publishSetupHardCapRead(true, {
      ...running,
      capacityTariff: { kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Peak tariff', peakLimitKw: 3 },
    });
    expect(facts.isBelgianHomeOnHourlyPeriod()).toBe(false);
    facts.publishSetupHardCapRead(true, running);
    expect(facts.isBelgianHomeOnHourlyPeriod()).toBe(true);
  });

  it('names both limits in the Limits row when both are on, and only the grid limit otherwise', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    state.latestDevices = [{ id: 'heater' }] as typeof state.latestDevices;
    state.managedMap = { heater: true };
    state.controllableMap = { heater: true };
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(true, { ...running, gridImportLimitKw: 3.3, limitKw: 5, marginKw: 0.3 });
    expect(hardCapDetail(facts)).toBe('3.3 kW grid import limit, Peak demand target · 5 kW hourly average, 0.3 kW safety margin');
    facts.publishSetupHardCapRead(true, { ...running, gridImportLimitKw: 3.3, capacityEnabled: false });
    expect(hardCapDetail(facts)).toBe('3.3 kW grid import limit');
    facts.publishSetupMarket({ state: 'resolved', country: 'BE' });
    facts.publishSetupHardCapRead(true, { ...running, gridImportLimitKw: 3.3, limitKw: 5, marginKw: 0.3 });
    expect(hardCapDetail(facts)).toBe(
      '3.3 kW grid import limit, Peak demand target · 5 kW hourly average, 0.3 kW safety margin',
    );
  });

  it('judges nothing until the readings, the peak demand target, the prices and the device list have all arrived', async () => {
    const { facts, state } = await loadUnpublished();
    expect(facts.readSetupPath()).toEqual({ state: 'loading' });
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(false, running);
    // A guess here would tell an owner with ten managed devices to go choose some.
    expect(facts.readSetupPath()).toEqual({ state: 'loading' });
    state.devicesLoaded = true;
    expect(facts.readSetupPath()).toEqual({ state: 'loading' });
    facts.publishSetupPrices(NO_PRICE_USE);
    expect(facts.readSetupPath().state).toBe('open');
  });

  describe('Prices step', () => {
    let defaultPriceOptimizationConfig: Awaited<typeof import('../src/ui/state.ts')>['defaultPriceOptimizationConfig'];
    const OPEN_NORWAY = {
      state: 'open' as const,
      summary: 'Norway, without your grid tariff. PELS uses NO1 and Strømstøtte until you choose.',
    };

    const configuredHome = async () => {
      const loaded = await load();
      ({ defaultPriceOptimizationConfig } = await import('../src/ui/state.ts'));
      const { facts, state } = loaded;
      state.devicesLoaded = true;
      state.latestDevices = [{ id: 'heater', deviceType: 'temperature' }] as typeof state.latestDevices;
      state.managedMap = { heater: true };
      state.controllableMap = { heater: true };
      state.priceOptimizationSettings = {};
      state.smartTaskReport = smartTaskReportFixture();
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(true, running);
      return loaded;
    };

    const pricesStep = (facts: Awaited<ReturnType<typeof load>>['facts']) => {
      const read = facts.readSetupPath();
      return read.state === 'open' ? read.path.steps.find((step) => step.id === 'prices') : undefined;
    };

    it('reviews the Swedish source, area and tariff without any device using prices', async () => {
      const { facts } = await configuredHome();
      facts.publishSetupMarket({ state: 'resolved', country: 'SE' });
      facts.publishSetupPrices({
        ...NO_PRICE_USE, source: { scheme: 'sweden', basis: { kind: 'chosen' } },
        swedishSummary: 'Sweden · SE3 · Winter',
        status: { state: 'open', summary: 'Swedish spot prices are unavailable.' },
      });
      expect(facts.readSetupReview()?.steps.find((step) => step.id === 'prices'))
        .toMatchObject({ status: 'done', detail: 'Sweden · SE3 · Winter' });
    });

    it('waits for the Smart Task roster before deciding whether Prices is required', async () => {
      const { facts, state } = await configuredHome();
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, status: OPEN_NORWAY });
      state.smartTaskReport = undefined;
      expect(facts.readSetupPath()).toEqual({ state: 'loading' });
      expect(facts.readSetupReview()).toBeNull();

      state.smartTaskReport = null;
      expect(facts.readSetupPath()).toEqual({ state: 'unavailable' });
      expect(facts.readSetupReview()).toBeNull();

      state.smartTaskReport = smartTaskReportFixture({ objectivesByDeviceId: { heater: {
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65,
        deadlineAtMs: Date.now() + 3_600_000,
      } } });
      expect(pricesStep(facts)).toMatchObject({ status: 'next', detail: OPEN_NORWAY.summary });
    });

    it('asks for prices once a managed device responds to them', async () => {
      const { facts, state } = await configuredHome();
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, status: OPEN_NORWAY });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });

      state.priceOptimizationSettings = { heater: { ...defaultPriceOptimizationConfig, enabled: true } };

      expect(pricesStep(facts)).toEqual(expect.objectContaining({
        status: 'next',
        title: 'Prices',
        detail: OPEN_NORWAY.summary,
        target: { panel: 'electricity-prices', anchor: '#price-source-select' },
      }));
    });

    it('asks for prices for a Smart task or a budget that shapes toward cheaper hours', async () => {
      const { facts, state } = await configuredHome();
      state.smartTaskReport = smartTaskReportFixture({
        objectivesByDeviceId: { heater: { enabled: true, deadlineAtMs: Date.now() + 3_600_000 } },
      } as unknown as typeof state.deferredObjectiveSettings);
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, status: OPEN_NORWAY });
      expect(pricesStep(facts)?.status).toBe('next');

      state.smartTaskReport = smartTaskReportFixture();
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, budgetShapesByPrice: true, status: OPEN_NORWAY });
      expect(pricesStep(facts)?.status).toBe('next');
    });

    it('asks nothing for a Smart task that has ended, or price control on a device without a temperature', async () => {
      const { facts, state } = await configuredHome();
      state.smartTaskReport = smartTaskReportFixture({
        objectivesByDeviceId: { heater: { enabled: true, deadlineAtMs: Date.now() - 60_000 } },
      } as unknown as typeof state.deferredObjectiveSettings);
      state.latestDevices = [{ id: 'heater', deviceType: 'onoff' }] as typeof state.latestDevices;
      state.priceOptimizationSettings = { heater: { ...defaultPriceOptimizationConfig, enabled: true } };
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, status: OPEN_NORWAY });

      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it.each(['external', 'update_mode'] as const)('does not require prices for a saved offset while temperature policy is %s', async (policy) => {
      const { facts, state } = await configuredHome();
      state.priceOptimizationSettings = { heater: { ...defaultPriceOptimizationConfig, enabled: true } };
      facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, status: OPEN_NORWAY });
      expect(pricesStep(facts)?.status).toBe('next');

      state.temperatureControlModes = { heater: policy };
      state.temperatureControlDisabledMap = { heater: policy === 'external' };
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('asks for nothing while Respond to prices is off', async () => {
      // Every price behaviour waits on it, so with it off nothing uses prices.
      const { facts, state } = await configuredHome();
      state.priceOptimizationSettings = { heater: { ...defaultPriceOptimizationConfig, enabled: true } };
      facts.publishSetupPrices({ ...NO_PRICE_USE, budgetShapesByPrice: true, status: OPEN_NORWAY });

      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('requires prices for a battery-only home, even with Respond to prices off', async () => {
      const { facts, state } = await configuredHome();
      state.latestDevices = [{ id: 'battery', deviceClass: 'battery', batteryControl: 'drivable' }] as typeof state.latestDevices;
      state.managedMap = {};
      state.controllableMap = {};
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPrices({ ...NO_PRICE_USE, status: OPEN_NORWAY });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });

      const plan = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, enabled: true };
      facts.publishSetupBatteryPlans({ battery: plan });
      expect(pricesStep(facts)).toMatchObject({ status: 'next', detail: OPEN_NORWAY.summary });
      expect(facts.readSetupReview()?.steps.find((step) => step.id === 'prices')?.status).toBe('next');

      facts.publishSetupPrices({
        ...NO_PRICE_USE,
        respondToPrices: false, budgetShapesByPrice: false,
        status: { state: 'complete', summary: 'Norway · ARVA AS · NO4 · Norgespris' },
      });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });

      facts.publishSetupPrices({ ...NO_PRICE_USE, status: OPEN_NORWAY });
      facts.publishSetupBatteryPlans({ battery: { ...plan, enabled: false } });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
      facts.publishSetupBatteryPlans({ removedBattery: plan });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('reports unread settings without calling prices unused or blocking setup', async () => {
      // A first price read failed; there is no accepted fact to retain.
      const loaded = await loadUnpublished();
      loaded.state.devicesLoaded = true;
      loaded.state.latestDevices = [{ id: 'heater' }] as typeof loaded.state.latestDevices;
      loaded.state.managedMap = { heater: true };
      loaded.facts.publishSetupPower(NEVER);
      loaded.facts.publishSetupHardCapRead(true, running);
      loaded.facts.publishSetupBatteryPlans({});
      loaded.facts.publishSetupPricesUnavailable();
      const step = loaded.facts.readSetupReview()?.steps.find((candidate) => candidate.id === 'prices');
      expect(step).toMatchObject({ status: 'unchecked', detail: 'Price settings could not be read. Check Electricity prices.' });
    });

    it('is done once the owner has set prices up', async () => {
      const { facts } = await configuredHome();
      facts.publishSetupPrices({
        ...NO_PRICE_USE,
        respondToPrices: true,
        budgetShapesByPrice: true,
        status: { state: 'complete', summary: 'Norway · ARVA AS · NO4 · Norgespris' },
      });

      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });
  });

  it('reports a bounded first-read failure instead of loading forever', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    facts.publishSetupPowerUnavailable();
    facts.publishSetupHardCapUnavailable();

    expect(facts.readSetupPath()).toEqual({ state: 'unavailable' });
  });

  it('preserves last-good setup facts across later read failures', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(false, running);
    facts.publishSetupPowerUnavailable();
    facts.publishSetupHardCapUnavailable();

    expect(facts.readSetupPath().state).toBe('open');
  });

  it('keeps a saved peak demand target saved through an unreadable settings read', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    // A device PELS may limit puts the hard cap in force, and so on the path.
    state.latestDevices = [{ id: 'heater' }] as typeof state.latestDevices;
    state.managedMap = { heater: true };
    state.controllableMap = { heater: true };
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(true, { ...running, limitKw: 8, marginKw: 0.4 });
    facts.publishSetupHardCapRead(true, { ...running, limitKw: 8, marginKw: 0.5 });
    expect(hardCapDetail(facts)).toBe('Peak demand target · 8 kW hourly average, 0.5 kW safety margin');
  });

  it('counts only managed devices that still exist', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    state.latestDevices = [{ id: 'heater' }] as typeof state.latestDevices;
    // A managed flag for a device that has since left the home is not a device.
    state.managedMap = { heater: true, gone: true };
    state.controllableMap = { gone: true };
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(false, running);
    const read = facts.readSetupPath();
    const devices = read.state === 'open' ? read.path.steps.find((step) => step.id === 'devices') : undefined;
    expect(devices?.detail).toBe('1 device managed');
  });

  describe('a home battery', () => {
    const battery = { id: 'battery', deviceClass: 'battery', batteryControl: 'drivable' };
    const devicesStep = (facts: Awaited<ReturnType<typeof load>>['facts']) => {
      const read = facts.readSetupReview();
      return read?.steps.find((step) => step.id === 'devices');
    };

    it('requires a dedicated battery price schedule before review and previews its actual decision', async () => {
      const { facts, state } = await load();
      const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
      const { canStartFromPreview, previewStatuses } = await import('../src/ui/setupPreview.ts');
      acceptOperatingMode({ mode: 'price_only', generation: 1 });
      state.dryRun = true;
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      const now = Date.now();
      facts.publishSetupPrices({ ...NO_PRICE_USE, priceTimeline: nativePrices(now) });
      const metered = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, enabled: true };
      facts.publishSetupBatteryPlans({ battery: metered });
      expect(facts.readSetupReview()?.steps[2].status).toBe('next');
      const config = { ...metered, enabled: false, priceOnly: { trade: { maximumOutputKW: 2 } } };
      facts.publishSetupBatteryPlans({ battery: config });
      expect(facts.readSetupReview()?.steps[2].status).toBe('done');
      const plan = { generatedAtMs: now, meta: { operatingMode: 'price_only', generation: 1, powerIsMeasured: false },
        devices: [] } as const;
      const prices = { priceTimeline: { state: 'ready', priceUnit: 'SEK', hasExportPrice: false,
        lines: { average: 1, cheapAtOrBelow: 0.7, expensiveFrom: 1.3 },
        periods: [{ startsAt: new Date(now - 1_000).toISOString(), durationMinutes: 15, level: 'cheap', importPrice: 0.2 }] } };
      const base = { plan, prices, batteries: new Map() } as unknown as import('../src/ui/setupPreview.ts').SetupPreview;
      expect(canStartFromPreview(base)).toBe(false);
      const read = { config, authority: 'schedule', status: 'price_only' as const, schedule: { canCharge: true,
        canTrade: true, followsHome: false, state: 'charging_for_trade' as const,
        command: { setpointW: 2500, validUntilMs: now + 60_000 } } };
      const preview = { ...base, batteries: new Map([['battery', read]]) };
      expect(canStartFromPreview(preview)).toBe(true);
      expect(previewStatuses(preview).get('battery')).toContain('higher-priced period');
      const withoutCommand = { ...read, schedule: { ...read.schedule, command: undefined } };
      expect(canStartFromPreview({ ...base, batteries: new Map([['battery', withoutCommand]]) })).toBe(false);
      const expired = { ...read, schedule: { ...read.schedule, command: { setpointW: 2500, validUntilMs: now } } };
      expect(canStartFromPreview({ ...base, batteries: new Map([['battery', expired]]) })).toBe(false);
      const later = { ...read, schedule: { ...read.schedule, state: 'holding' as const,
        command: { setpointW: 0, validUntilMs: now + 60_000 } } };
      expect(canStartFromPreview({ ...base, batteries: new Map([['battery', later]]) })).toBe(true);
      const waiting = { ...read, schedule: { ...read.schedule, state: 'waiting_for_prices' as const } };
      expect(canStartFromPreview({ ...base, batteries: new Map([['battery', waiting]]) })).toBe(false);
      facts.publishSetupBatteryPlans({ battery: { ...config, priceOnly: {
        chargeTarget: { percent: 80, readyBy: { kind: 'once', atMs: now - 1 } },
      } } });
      expect(facts.readSetupReview()?.steps[2].status).toBe('next');
      facts.publishSetupBatteryPlans({ battery: { ...config, priceOnly: {
        chargeTarget: { percent: 80, readyBy: { kind: 'daily', localTime: '07:00' } },
      } } });
      expect(facts.readSetupReview()?.steps[2].status).toBe('done');
      expect(canStartFromPreview(preview)).toBe(false);
    });

    it.each(['holding', 'following_home'])('rechecks a cached %s battery before starting', async (initialState) => {
      const { facts, state } = await load();
      const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
      const { loadFreshSetupPreview, canStartFromPreview, requireReviewedPricePeriod, reviewedPricePeriod } =
        await import('../src/ui/setupPreview.ts');
      const { setHomeyClient } = await import('../src/ui/homey.ts');
      acceptOperatingMode({ mode: 'price_only', generation: 1 });
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      const config = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, priceOnly: { trade: { maximumOutputKW: 2 } } };
      facts.publishSetupBatteryPlans({ battery: config });
      const now = Date.now();
      const plan = { generatedAtMs: now, meta: { operatingMode: 'price_only', generation: 1, powerIsMeasured: false },
        devices: [] };
      const prices = { priceTimeline: { state: 'ready', priceUnit: 'SEK', hasExportPrice: false,
        lines: { average: 1, cheapAtOrBelow: 0.7, expensiveFrom: 1.3 },
        periods: [{ startsAt: new Date(now - 1_000).toISOString(), durationMinutes: 15, level: 'cheap', importPrice: 0.2 }] } };
      let scheduleState = initialState;
      let devicesReads = 0;
      setHomeyClient({ ready: vi.fn(), get: vi.fn(), set: vi.fn(), api: (_method, uri, cb) => {
        if (typeof cb !== 'function') throw new Error('Expected read callback.');
        if (uri === '/ui_plan') return cb(null, { plan });
        if (uri === '/ui_prices') return cb(null, prices);
        if (uri !== '/ui_devices') throw new Error('Unexpected route.');
        devicesReads++;
        cb(null, { continuousBatteryPlans: { battery: { config, authority: 'schedule', status: 'price_only',
          schedule: { canCharge: true, canTrade: true, followsHome: initialState === 'following_home', state: scheduleState,
            ...(scheduleState === 'waiting_for_battery' ? {} : { command: {
              setpointW: initialState === 'holding' ? 0 : -2500, validUntilMs: now + 60_000,
            } }) } } } });
      } });
      const reviewed = await loadFreshSetupPreview();
      expect(canStartFromPreview(reviewed)).toBe(true);
      scheduleState = 'waiting_for_battery';
      const clicked = await loadFreshSetupPreview();
      expect(devicesReads).toBe(2);
      expect(canStartFromPreview(clicked)).toBe(false);
      expect(() => requireReviewedPricePeriod(reviewedPricePeriod(reviewed), clicked)).toThrow('Review the current preview');
    });

    it('waits for saved battery plans before offering review and preserves an accepted read', async () => {
      const { facts, state } = await loadUnpublished();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(true, running);
      facts.publishSetupPrices(NO_PRICE_USE);
      expect(facts.readSetupPath()).toEqual({ state: 'loading' });
      expect(facts.readSetupReview()).toBeNull();
      facts.publishSetupBatteryPlansUnavailable();
      expect(facts.readSetupPath()).toEqual({ state: 'unavailable' });
      facts.publishSetupBatteryPlans({});
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
      facts.publishSetupBatteryPlansUnavailable();
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('stops waiting for battery plans when the battery is removed or unmanaged', async () => {
      const { facts, state } = await loadUnpublished();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(true, running);
      facts.publishSetupPrices(NO_PRICE_USE);
      expect(facts.readSetupPath()).toEqual({ state: 'loading' });
      state.batteryControl = { status: 'resolved', devices: { battery: false } };
      expect(devicesStep(facts)?.status).toBe('next');
      state.latestDevices = [];
      expect(devicesStep(facts)?.status).toBe('next');
    });

    it('counts as managed by its own setting, absent = on, with nothing in managed_devices', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.managedMap = {};
      state.controllableMap = {};
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, { ...running, capacityEnabled: false });
      expect(devicesStep(facts)).toMatchObject({ status: 'done', detail: '1 device PELS may limit' });
      // A P1 + solar + battery home with no limit finishes setup on the battery alone.
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('does not count once the owner turned it off, or while its setting cannot be read', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.managedMap = { battery: true };
      state.batteryControl = { status: 'resolved', devices: { battery: false } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, running);
      expect(devicesStep(facts)?.status).toBe('next');
      state.batteryControl = { status: 'unreadable' };
      expect(devicesStep(facts)?.status).toBe('next');
    });

    it('does not finish the Devices step while PELS can only watch it', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      // Managed to show it on the Overview: PELS cannot drive it.
      state.latestDevices = [
        { ...battery, batteryControl: 'watch_only' },
        { id: 'heat-pump' },
      ] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, running);
      expect(devicesStep(facts)).toMatchObject({ status: 'next', detail: 'Choose one device to start' });
      state.managedMap = { 'heat-pump': true };
      expect(devicesStep(facts)).toMatchObject({ status: 'done', detail: '1 device managed' });
    });

    const unchosenCharger = {
      id: 'charger', deviceClass: 'evcharger', deviceType: 'onoff', powerCapable: true, isEvCharger: true,
    };

    it('waits for a choice in a home whose only device is a battery nobody turned on', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: {} };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, running);
      expect(devicesStep(facts)).toMatchObject({ status: 'next', detail: 'Choose one device to start' });
    });

    it('finishes on the battery beside an unmanaged charger', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.dryRun = true;
      state.latestDevices = [battery, unchosenCharger] as typeof state.latestDevices;
      state.managedMap = {};
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, { ...running, capacityEnabled: false });
      expect(devicesStep(facts)).toMatchObject({ status: 'done', detail: '1 device PELS may limit' });
      expect(facts.readSetupPath()).toEqual({ state: 'complete' });
    });

    it('finishes on the battery beside an unmanaged plug or thermostat', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.dryRun = true;
      state.latestDevices = [
        battery,
        { id: 'plug', deviceClass: 'socket', deviceType: 'onoff', powerCapable: true, isEvCharger: false },
        { id: 'thermostat', deviceClass: 'thermostat', deviceType: 'temperature', isEvCharger: false },
      ] as typeof state.latestDevices;
      state.managedMap = {};
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, { ...running, capacityEnabled: false });
      expect(devicesStep(facts)).toMatchObject({ status: 'done', detail: '1 device PELS may limit' });
    });

    it('does not reopen setup for a battery home already running live beside an unmanaged charger', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.dryRun = false;
      state.latestDevices = [battery, unchosenCharger] as typeof state.latestDevices;
      state.managedMap = {};
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, { ...running, capacityEnabled: false, dryRun: false });
      expect(devicesStep(facts)).toMatchObject({ status: 'done', detail: '1 device PELS may limit' });
    });

    it('is limitable only while PELS can drive it and its Power-limit control is on', async () => {
      const { facts, state } = await load();
      state.devicesLoaded = true;
      state.latestDevices = [battery] as typeof state.latestDevices;
      state.batteryControl = { status: 'resolved', devices: { battery: true } };
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(false, running);
      expect(devicesStep(facts)?.detail).toBe('1 device PELS may limit');
      state.controllableMap = { battery: false };
      expect(devicesStep(facts)?.detail).toBe('1 device managed');
    });
  });

  it('counts only Main-home devices when meter areas are active', async () => {
    const { facts, state } = await load({ areaHeater: 'area-1' });
    state.devicesLoaded = true;
    state.latestDevices = [{ id: 'mainHeater' }, { id: 'areaHeater' }] as typeof state.latestDevices;
    state.managedMap = { mainHeater: true, areaHeater: true };
    state.controllableMap = { mainHeater: false, areaHeater: true };
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(false, running);
    const read = facts.readSetupPath();
    const devices = read.state === 'open'
      ? read.path.steps.find((step) => step.id === 'devices')
      : undefined;
    expect(devices?.detail).toBe('1 device managed');
    expect(read.state === 'open' && read.path.steps.find((step) => step.id === 'hardCap')?.status).toBe('done');
  });

  it('keeps setup complete when a newly managed device has no saved priority', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    state.latestDevices = [{ id: 'bedroom' }] as typeof state.latestDevices;
    state.managedMap = { bedroom: true };
    state.controllableMap = { bedroom: true };
    state.loadedModeHomeId = 'main';
    state.activeMode = 'Home';
    state.capacityPriorities = { Home: { bedroom: 1 } };
    facts.publishSetupPower(RECEIVED);
    facts.publishSetupHardCapRead(true, running);
    expect(facts.readSetupPath()).toEqual({ state: 'complete' });

    state.latestDevices.push({ id: 'pool' } as typeof state.latestDevices[number]);
    state.managedMap.pool = true;
    state.controllableMap.pool = true;
    expect(facts.readSetupPath()).toEqual({ state: 'complete' });

    // Automatic ordering also completes setup before anyone saves any order.
    state.capacityPriorities = {};
    expect(facts.readSetupPath()).toEqual({ state: 'complete' });
  });

  it('runs listeners only when the path actually moved', async () => {
    const { facts, state } = await load();
    state.devicesLoaded = true;
    const listener = vi.fn();
    facts.onSetupPathChange(listener);
    facts.publishSetupPower(NEVER);
    facts.publishSetupHardCapRead(false, running);
    const afterFacts = listener.mock.calls.length;
    // A device-list tick, and the same power fact published again, move nothing.
    facts.notifySetupPathChange();
    facts.publishSetupPower(NEVER);
    expect(listener).toHaveBeenCalledTimes(afterFacts);
    facts.publishSetupPower(RECEIVED);
    facts.publishSetupPower(RECEIVED);
    expect(listener).toHaveBeenCalledTimes(afterFacts + 1);
  });

  describe('the simulation banner standing down', () => {
    const openPath = async () => {
      const loaded = await load();
      loaded.state.devicesLoaded = true;
      loaded.state.latestDevices = [{ id: 'heater' }] as typeof loaded.state.latestDevices;
      loaded.facts.publishSetupPower(NEVER);
      loaded.facts.publishSetupHardCapRead(false, running);
      return loaded;
    };

    it('never happens while the meter-area roster is unread or has areas', async () => {
      const { facts, state } = await openPath();
      state.activePanel = 'overview';
      expect(facts.isSimulationCarriedBySetupPath(false)).toBe(false);
    });

    it('happens on every panel while nothing is managed', async () => {
      const { facts, state } = await openPath();
      state.activePanel = 'budget';
      expect(facts.isSimulationCarriedBySetupPath(true)).toBe(true);
    });

    it('happens only where the card is on screen once a device is managed', async () => {
      const { facts, state } = await openPath();
      state.managedMap = { heater: true };
      state.activePanel = 'budget';
      expect(facts.isSimulationCarriedBySetupPath(true)).toBe(false);
      state.activePanel = 'overview';
      expect(facts.isSimulationCarriedBySetupPath(true)).toBe(true);
    });

    it('ends with the path: a configured home keeps its banner', async () => {
      const { facts, state } = await openPath();
      state.managedMap = { heater: true };
      state.activePanel = 'overview';
      facts.publishSetupPower(RECEIVED);
      facts.publishSetupHardCapRead(true, { ...running, limitKw: 8 });
      expect(facts.isSimulationCarriedBySetupPath(true)).toBe(false);
    });
  });

  describe('the no-readings banner standing down', () => {
    const neverReceived = async () => {
      const loaded = await load();
      loaded.state.devicesLoaded = true;
      loaded.facts.publishSetupPower(NEVER);
      loaded.facts.publishSetupHardCapRead(false, running);
      return loaded;
    };

    it('happens only where the card is on screen', async () => {
      const { facts, state } = await neverReceived();
      state.activePanel = 'overview';
      expect(facts.isNoReadingsCarriedBySetupPath(true)).toBe(true);
      // Budget has no card: without the banner nothing there would say why it is empty.
      state.activePanel = 'budget';
      expect(facts.isNoReadingsCarriedBySetupPath(true)).toBe(false);
    });

    it('never happens for readings that had arrived and stopped', async () => {
      // That is an alert about a working setup, not a setup step. The path is
      // still open here (no hard cap saved), and the banner must still show.
      const { facts, state } = await neverReceived();
      state.activePanel = 'overview';
      facts.publishSetupPower(RECEIVED);
      expect(facts.isNoReadingsCarriedBySetupPath(true)).toBe(false);
    });

    it('never happens while the meter-area roster is unread or has areas', async () => {
      const { facts, state } = await neverReceived();
      state.activePanel = 'overview';
      expect(facts.isNoReadingsCarriedBySetupPath(false)).toBe(false);
    });
  });
});

describe('setup for controls using electricity prices', () => {
  it('keeps prices ready through adjacent native periods and reopens the step for a genuine gap', async () => {
    const { facts, state } = await load();
    const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
    acceptOperatingMode({ mode: 'price_only', generation: 1 });
    state.devicesLoaded = true;
    const start = Date.UTC(2026, 11, 6, 8);
    const periodMs = 15 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      facts.publishSetupPrices({ ...NO_PRICE_USE, priceTimeline: nativePrices(start, start + periodMs, start + 3 * periodMs) });
      const prices = () => facts.readSetupReview()?.steps[0];
      expect(prices()).toMatchObject({ id: 'prices', status: 'done' });
      clock.mockReturnValue(start + periodMs);
      expect(prices()).toMatchObject({ id: 'prices', status: 'done' });
      clock.mockReturnValue(start + 2 * periodMs);
      expect(prices()).toMatchObject({ id: 'prices', status: 'next', detail: 'Waiting for a price for the current period.' });
      clock.mockReturnValue(start + 3 * periodMs);
      expect(prices()).toMatchObject({ id: 'prices', status: 'done' });
    } finally { clock.mockRestore(); }
  });

  it('opens on prices before any meter reads, then requires a device job before activation', async () => {
    const { facts, state } = await loadUnpublished();
    const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
    acceptOperatingMode({ mode: 'price_only', generation: 1 });
    state.dryRun = true;
    state.devicesLoaded = true;
    facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true,
      status: { state: 'open', summary: 'Choose a price source.' } });
    expect(facts.readSetupReview()?.steps.map(({ id, status }) => [id, status]))
      .toEqual([['prices', 'next'], ['devices', 'later'], ['goals', 'later']]);
    facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, priceTimeline: nativePrices(Date.now()) });
    state.latestDevices = [{ id: 'heater', targets: [{ id: 'target_temperature', value: 20 }] }] as typeof state.latestDevices;
    state.managedMap = { heater: true };
    expect(facts.readSetupReview()?.steps.find(({ status }) => status === 'next')?.id).toBe('goals');
    facts.publishSetupPrices({ ...NO_PRICE_USE, priceTimeline: nativePrices(Date.now() - 900_000) });
    expect(facts.readSetupReview()?.steps[0]).toMatchObject({ id: 'prices', status: 'next' });
  });
});

it('starts one confirmed price job and leaves unready devices waiting across period and generation changes', async () => {
  const { facts, state } = await load();
  const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
  const { defaultPriceOptimizationConfig } = await import('../src/ui/state.ts');
  const { priceJobPreviews, canStartFromPreview, requireReviewedPricePeriod, reviewedPricePeriod } =
    await import('../src/ui/setupPreview.ts');
  const now = Date.now();
  acceptOperatingMode({ mode: 'price_only', generation: 1 });
  state.devicesLoaded = true;
  state.latestDevices = ['living', 'bedroom'].map(id => ({
    id, name: id, targets: [{ id: 'target_temperature', value: 20 }], deviceType: 'temperature',
  })) as typeof state.latestDevices;
  state.managedMap = { living: true, bedroom: true };
  state.priceOptimizationSettings = Object.fromEntries(['living', 'bedroom']
    .map(id => [id, { ...defaultPriceOptimizationConfig, enabled: true }]));
  facts.publishSetupPrices({ ...NO_PRICE_USE, respondToPrices: true, priceTimeline: nativePrices(now) });
  const row = { ...uiDeviceFixture(), id: 'living', available: true };
  const living = { ...row, priceOnlyJob: 'temperature' as const };
  const base = { plan: { generatedAtMs: now, meta: { operatingMode: 'price_only', generation: 1, powerIsMeasured: false },
    devices: [living] }, prices: { priceTimeline: { state: 'ready', priceUnit: 'SEK',
      periods: [{ startsAt: new Date(now - 1_000).toISOString(), durationMinutes: 15, level: 'cheap', importPrice: 0.2 }] } },
    batteries: new Map() } as unknown as import('../src/ui/setupPreview.ts').SetupPreview;
  const previews = priceJobPreviews(base);
  expect(previews.get('living')?.ready).toBe(true);
  expect(previews.get('bedroom')).toEqual({ text: 'Waiting for a current price plan for this device.', ready: false });
  const period = reviewedPricePeriod(base);
  expect(() => requireReviewedPricePeriod(period, base)).not.toThrow();
  const waiting = { ...base, plan: { ...base.plan!, devices: [row] } };
  expect(canStartFromPreview(waiting)).toBe(false);
  expect(() => requireReviewedPricePeriod(period, waiting)).toThrow('Review the current preview');
  const taskOnly = { ...base, plan: { ...base.plan!, devices: [{ ...living, priceOnlyJob: 'task' as const }] } };
  expect(canStartFromPreview(taskOnly)).toBe(false);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 900_000);
  expect(() => requireReviewedPricePeriod(period, base)).toThrow('Review the current preview');
  clock.mockRestore();
  acceptOperatingMode({ mode: 'price_only', generation: 3 });
  expect(() => requireReviewedPricePeriod(period, base)).toThrow('Review the current preview');
});

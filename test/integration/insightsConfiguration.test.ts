import { describe, expect, it, vi } from 'vitest';
import { readInsightsConfiguration, readInsightsSetup } from '../../lib/app/insightsConfiguration';
import type { AppContext } from '../../lib/app/appContext';
import { readPriceSetup } from '../../lib/price/priceSetupRead';
import {
  createCapacitySettingsReloader, createCapacitySettingsStore, resolveInstalledCapacityScalars,
} from '../../lib/power/capacitySettingsStore';
import { PeakHoursTariffPolicy } from '../../lib/power/peakHoursTariffPolicy';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import {
  CAPACITY_ENABLED, MAIN_FUSE_AMPS, MAIN_FUSE_SUPPLY, MAIN_HOME_ID, MAIN_POWER_CONTROL_MODE,
} from '../../lib/utils/settingsKeys';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { CapacityTariffStatus } from '../../packages/contracts/src/capacityTariff';
import type { NorwayMonthlyCapacityRead } from '../../packages/contracts/src/norwayMonthlyCapacity';
import type {
  PriceSetup, PriceSetupRead, SwedenPriceArea, SwedenPriceSetup,
} from '../../packages/contracts/src/settingsUi/prices';
import { createHomeyMock } from '../helpers/appContextTestHelpers';
import { partialDouble } from '../helpers/partialDouble';
import { createTestMainCapacity } from '../helpers/mainCapacityFixture';

type Source = Parameters<typeof readInsightsConfiguration>[1];
type Context = Parameters<typeof readInsightsConfiguration>[0];

function home() {
  const { appHomey: homey } = createHomeyMock();
  const scalars: CapacityScalarSettings = {
    capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, periodMinutes: 60, limitKw: 10, marginKw: 1,
    dryRun: false, followMonthPeak: false,
  };
  const managed = new Set(['load']);
  const devices = ['load', 'area', 'panel', 'battery'];
  const solarPanels = { present: true };
  const context: Context = {
    homey,
    capacity: createTestMainCapacity(scalars),
    capacitySettingsStore: partialDouble<AppContext['capacitySettingsStore']>({
      hasAcceptedScalars: () => true,
      tariffStatus: () => ({ kind: 'none' }),
    }),
    deviceReads: partialDouble<AppContext['deviceReads']>({
      deviceIds: () => devices, hasProductionCandidate: () => solarPanels.present,
    }),
    deviceManager: partialDouble<NonNullable<AppContext['deviceManager']>>({
      readHomeBatteryDevices: () => ({ status: 'resolved', deviceIds: new Set(['battery']) }),
      isSolarDevice: (id) => id === 'panel', homeyHasNoDevices: () => false,
    }),
    homeMembership: partialDouble<NonNullable<AppContext['homeMembership']>>({
      isOwnershipReady: () => true,
      hasPendingOwnershipGeneration: () => false,
      getConfiguredMeterSources: () => ({ state: 'resolved', deviceIds: new Set() }),
      filterDevicesForHome: (items) => items.filter(({ id }) => id !== 'area'),
    }),
    resolveManagedState: (id) => managed.has(id),
    dailyBudgetService: partialDouble<NonNullable<AppContext['dailyBudgetService']>>({ isEnabled: () => false }),
  };
  const source: Source = {
    readPriceSetup: () => readPriceSetup(homey.settings, { scheme: 'norway', basis: { kind: 'chosen' } }),
    readExportPriceSetup: () => ({ state: 'resolved', setup: { enabled: false } }),
    readPriceOptimizationSetup: () => ({
      state: 'resolved', setup: { enabled: false, configuredDeviceIds: [], solarSurplusDeviceIds: [] },
    }),
    readNorwayMonthlyCapacity: () => ({ state: 'hidden' }),
    mainTracker: { readMeterSetup: () => 'received' },
  };
  const read = (country = 'NO') => readInsightsConfiguration(context, source, { state: 'resolved', country });
  const setup = () => readInsightsSetup(context, source);
  return { context, source, scalars, managed, solarPanels, read, setup };
}

describe('Insights configuration for Main', () => {
  it('keeps metered groups through startup and silence, independently of any status or managed loads', () => {
    const { source, managed, read, setup } = home();
    managed.clear();
    const groups = read().groups;
    expect(groups).toMatchObject({
      modeDevices: { state: 'selected' }, power: { state: 'selected' }, limits: { state: 'selected' },
      dailyBudget: { state: 'optional' }, prices: { state: 'selected' }, solar: { state: 'optional' },
      monthlyCapacity: { state: 'hidden' }, monthPeak: { state: 'hidden' }, peakHours: { state: 'hidden' },
    });
    // A home that manages nothing is not incomplete: its device readings are a true 0.
    expect(setup()).toBe('ready');
    source.mainTracker.readMeterSetup = () => 'unknown';
    expect(read()).toEqual({ groups, setup: 'unknown' });
    source.mainTracker.readMeterSetup = () => 'never';
    expect(read()).toEqual({ groups, setup: 'no_meter_reading' });
    source.mainTracker.readMeterSetup = () => 'received';
    expect(read()).toEqual({ groups, setup: 'ready' });
  });

  it('does not count another home, a production meter or a read-only battery as a managed load', () => {
    const { context, source, managed, read } = home();
    managed.clear();
    const ids = ['panel', 'area', 'battery'];
    for (const id of ids) managed.add(id);
    source.readPriceOptimizationSetup = () => ({
      state: 'resolved', setup: { enabled: true, configuredDeviceIds: ids, solarSurplusDeviceIds: ids },
    });
    expect(read().groups.solar.state).toBe('optional');
    context.homeMembership = undefined;
    expect(read()).toMatchObject({ setup: 'ready', groups: { solar: { state: 'unknown' } } });
  });

  it('offers metered groups in price-only mode without using meter or price observations', () => {
    const { source, context, read, setup } = home();
    context.homey.settings.set(MAIN_POWER_CONTROL_MODE, { mode: 'price_only', generation: 1 });
    source.mainTracker.readMeterSetup = vi.fn(() => 'never' as const);
    expect(read()).toMatchObject({
      setup: 'ready',
      groups: {
        power: { state: 'optional' }, limits: { state: 'optional' }, dailyBudget: { state: 'optional' },
        monthPeak: { state: 'hidden' }, prices: { state: 'selected' },
      },
    });
    expect(source.mainTracker.readMeterSetup).not.toHaveBeenCalled();
    source.readPriceSetup = () => readPriceSetup(context.homey.settings, {
      scheme: 'norway', basis: { kind: 'default' },
    });
    expect(setup()).toBe('no_price_source');
    expect(read().groups.prices.state).toBe('selected');
    source.readPriceSetup = () => ({ state: 'unavailable' });
    expect(read()).toMatchObject({ setup: 'unknown', groups: { prices: { state: 'unknown' } } });
  });

  it('selects Swedish prices once the home has a price area', () => {
    const { source, read } = home();
    const swedish = (priceArea: SwedenPriceArea | null) => partialDouble<PriceSetupRead>({
      state: 'resolved',
      setup: partialDouble<PriceSetup>({
        source: { scheme: 'sweden', basis: { kind: 'hub_location', country: 'SE' } },
        sweden: partialDouble<SwedenPriceSetup>({ priceArea }),
      }),
    });
    source.readPriceSetup = () => swedish(null);
    expect(read('SE').groups.prices).toEqual({
      state: 'optional', reason: 'Choose your price area in PELS settings.',
    });
    source.readPriceSetup = () => swedish('SE3');
    expect(read('SE').groups.prices.state).toBe('selected');
  });

  it('keeps unread settings unknown and still offers confirmed groups', () => {
    const { context, read } = home();
    context.capacitySettingsStore.hasAcceptedScalars = () => false;
    context.dailyBudgetService = undefined;
    expect(read().groups).toMatchObject({
      dailyBudget: { state: 'unknown' }, power: { state: 'selected' }, monthPeak: { state: 'unknown' },
      limits: { state: 'unknown' }, monthlyCapacity: { state: 'unknown' }, peakHours: { state: 'unknown' },
    });
    context.homey.settings.set(MAIN_POWER_CONTROL_MODE, 'broken');
    expect(read()).toMatchObject({ setup: 'unknown', groups: { power: { state: 'unknown' } } });
  });

  it.each(['NL', 'FR', 'SE'])('names Main fuse in %s and accepts the effective grid ceiling alone', (country) => {
    const { context, read } = home();
    const { settings } = context.homey;
    const { capacity } = context;
    const store = createCapacitySettingsStore(
      settings, MAIN_HOME_ID, () => capacity.scalars(), new PeakHoursTariffPolicy(() => ({ kind: 'not_selected' })),
    );
    context.capacitySettingsStore = store;
    const reloader = createCapacitySettingsReloader({
      store, timers: new TimerRegistry(), timerKey: 'capacity', isStopped: () => false,
      install: (block) => { capacity.install(resolveInstalledCapacityScalars(block, capacity.scalars())); },
      rebuildOnChange: false, rebuild: vi.fn(),
    });
    settings.set(CAPACITY_ENABLED, false);
    reloader.reload();
    expect(read(country).groups.limits).toMatchObject({
      state: 'optional', reason: expect.stringContaining('Main fuse'),
    });
    settings.set(MAIN_FUSE_SUPPLY, 'three_phase_neutral');
    settings.set(MAIN_FUSE_AMPS, 25);
    expect(read(country).groups.limits.state).toBe('optional');
    reloader.reloadAfterWrite(MAIN_FUSE_AMPS);
    expect(read(country).groups.limits.state).toBe('selected');
  });

  it('selects limits for the daily budget alone', () => {
    const { scalars, context, read } = home();
    context.capacity.install({ ...scalars, capacityEnabled: false });
    context.dailyBudgetService = partialDouble<NonNullable<AppContext['dailyBudgetService']>>({
      isEnabled: () => true,
    });
    expect(read().groups).toMatchObject({ dailyBudget: { state: 'selected' }, limits: { state: 'selected' } });
  });

  it('follows the Norwegian capacity owner including a missing grid company', () => {
    const { source, read } = home();
    expect(read().groups.monthlyCapacity.state).toBe('hidden');
    source.readNorwayMonthlyCapacity = () => ({ state: 'unavailable', reason: 'grid_company' });
    expect(read().groups.monthlyCapacity).toMatchObject({
      state: 'optional', reason: expect.stringContaining('grid company'),
    });
    source.readNorwayMonthlyCapacity = () => partialDouble<NorwayMonthlyCapacityRead>({ state: 'ready' });
    expect(read().groups.monthlyCapacity.state).toBe('selected');
  });

  it('uses the configured billing period and tariff across markets', () => {
    const { scalars, context, read } = home();
    context.capacity.install({ ...scalars, periodMinutes: 15 });
    expect(read('DE').groups.monthPeak.state).toBe('selected');
    context.capacity.install({ ...scalars, periodMinutes: 15, capacityEnabled: false });
    expect(read('BE').groups.monthPeak.state).toBe('hidden');
    context.capacitySettingsStore.tariffStatus = () => partialDouble<CapacityTariffStatus>({ kind: 'available' });
    expect(read('SE').groups.peakHours.state).toBe('optional');
    context.capacitySettingsStore.tariffStatus = () => partialDouble<CapacityTariffStatus>({ kind: 'peakHours' });
    expect(read('SE').groups.peakHours.state).toBe('selected');
  });

  it('includes solar for a managed Main surplus user or an export price alone', () => {
    const { context, source, solarPanels, read } = home();
    const ids = ['area'];
    source.readPriceOptimizationSetup = () => ({
      state: 'resolved', setup: { enabled: true, configuredDeviceIds: ids, solarSurplusDeviceIds: ids },
    });
    expect(read().groups.solar.state).toBe('optional');
    ids.push('load');
    expect(read().groups.solar.state).toBe('selected');
    source.readPriceOptimizationSetup = () => ({ state: 'unavailable' });
    expect(read().groups.solar.state).toBe('unknown');
    source.readExportPriceSetup = () => ({
      state: 'resolved', setup: { enabled: true, source: 'homey_energy', terms: null },
    });
    expect(read('NL').groups.solar.state).toBe('selected');
    // Homey's export price is on by default in some markets, with or without panels.
    source.readPriceOptimizationSetup = () => ({
      state: 'resolved', setup: { enabled: false, configuredDeviceIds: [], solarSurplusDeviceIds: [] },
    });
    solarPanels.present = false;
    const noPanels = { state: 'optional', reason: 'No solar panels found in Homey.' };
    expect(read('NL').groups.solar).toEqual(noPanels);
    // A Homey without devices has no panels either; before its first answer nobody knows.
    const { deviceManager } = context;
    let empty = true;
    context.deviceManager = partialDouble<NonNullable<AppContext['deviceManager']>>({
      readHomeBatteryDevices: () => ({ status: 'unavailable' }), homeyHasNoDevices: () => empty,
    });
    expect(read('NL').groups.solar).toEqual(noPanels);
    empty = false;
    expect(read('NL').groups.solar.state).toBe('unknown');
    context.deviceManager = deviceManager;
    source.readExportPriceSetup = () => ({
      state: 'resolved', setup: { enabled: true, source: 'manual', spotFactorPercent: 100, fixedInclVat: 0 },
    });
    expect(read().groups.solar.state).toBe('selected');
  });
});

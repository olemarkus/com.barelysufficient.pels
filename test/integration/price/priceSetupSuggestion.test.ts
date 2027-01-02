import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockApiApp } from '../../mocks/homey';
import { PriceCoordinator } from '../../../lib/price/priceCoordinator';
import { createPriceOptimizationSettingsStore } from '../../../lib/price/priceOptimizationSettingsStore';
import { createPriceDataStore } from '../../../lib/price/priceDataStore';
import { POWERHOUR_APP_ID } from '../../../lib/price/powerhourPriceFetch';
import { createInMemoryPriceCache } from '../../helpers/priceCacheForTests';
import { homeyWebApiServing, hubMarketIn } from '../../helpers/homeyWebApiStub';
import { testLogger } from '../../utils/testLogger';
import { httpRequestStub } from '../../helpers/httpRequestStub';

const POWERHOUR_DEVICE = {
  deviceId: '10YNL----------L_abc',
  deviceName: 'NL',
  driverType: 'dap',
  biddingZone: '10YNL----------L',
  currency: '€',
  priceInterval: 60,
  slots: [{ time: '2026-10-13T10:00:00.000Z', importPrice: 0.21, exportPrice: 0, isForecast: false }],
};

const createCoordinator = (country = 'NL') => {
  const readHubLocation = vi.fn(async () => ({
    kind: 'resolved' as const, coordinates: { latitude: 52.37, longitude: 4.9 },
  }));
  const coordinator = new PriceCoordinator({
    structuredLog: testLogger,
    homey: mockHomeyInstance as never,
    priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
    priceDataStore: createPriceDataStore(createInMemoryPriceCache()),
    readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
    getTimeZone: () => mockHomeyInstance.clock.getTimezone(),
    usesHouseholdMeter: () => true,
    getPowerTracker: () => ({}),
    isPowerHistoryRead: () => true,
    homeyWebApiGet: homeyWebApiServing({}).get,
    readHubMarket: hubMarketIn(country),
    readHubLocation,
    error: () => undefined,
  });
  return { coordinator, readHubLocation };
};

describe('price setup suggestion, by source in force', () => {
  const powerhourGet = vi.fn(async () => ({ prices: [POWERHOUR_DEVICE] }));

  beforeEach(() => {
    resetMockHomey();
    powerhourGet.mockClear();
    mockHomeyInstance.settings.set('capacity_limit_kw', 8);
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get: powerhourGet });
  });

  it('on Homey Energy, says Power by the Hour has a price device, and sends the location nowhere', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    const { coordinator, readHubLocation } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toEqual({
      gridCompany: { kind: 'none' },
      priceArea: { kind: 'none' },
      powerhour: { kind: 'has_price_device' },
    });
    expect(readHubLocation).not.toHaveBeenCalled();
  });

  it('on Homey Energy in Norway with no Norway settings, still sends the location nowhere', async () => {
    // A Norwegian hub with the Norway settings missing is the one the Norway
    // lookup would serve: only the source in force keeps it from running.
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    const { coordinator, readHubLocation } = createCoordinator('NO');
    const fetchSpy = httpRequestStub;

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ gridCompany: { kind: 'none' } });
    expect(readHubLocation).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('on Homey Energy, says when Homey answers that Power by the Hour is not running', async () => {
    // Homey Energy has no prices in several countries (Poland among them), so
    // the page suggests installing or starting the app.
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    setMockApiApp(POWERHOUR_APP_ID, { installed: false, get: powerhourGet });
    const { coordinator } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ powerhour: { kind: 'app_unavailable' } });
    expect(powerhourGet).not.toHaveBeenCalled();
  });

  it('on Homey Energy, suggests nothing when Power by the Hour cannot be read', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get: async () => { throw new Error('busy'); } });
    const { coordinator } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ powerhour: { kind: 'none' } });
  });

  it('on Homey Energy, says when Power by the Hour runs with no price device', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get: async () => ({ prices: [] }) });
    const { coordinator } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ powerhour: { kind: 'no_price_device' } });
  });

  it('on Homey Energy, waits for a listed device to publish prices before suggesting a switch', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'homey');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => ({ prices: [{ ...POWERHOUR_DEVICE, slots: [] }] }),
    });
    const { coordinator } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ powerhour: { kind: 'none' } });
  });

  it('on Norway, never asks Power by the Hour', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'norway');
    const { coordinator } = createCoordinator();

    await expect(coordinator.suggestPriceSetup()).resolves.toMatchObject({ powerhour: { kind: 'none' } });
    expect(powerhourGet).not.toHaveBeenCalled();
  });

  describe('the municipality a Troms home pays consumption tax by', () => {
    const kartverketCalls = () => (httpRequestStub as Mock).mock.calls
      .filter(([url]) => String(url).startsWith('https://api.kartverket.no/'));

    beforeEach(() => {
      (httpRequestStub as Mock).mockReset();
      (httpRequestStub as Mock).mockImplementation(async (url: string) => (
        url.startsWith('https://api.kartverket.no/')
          ? { ok: true, status: 200, json: async () => ({ fylkesnummer: '55', kommunenummer: '5536' }) }
          : { ok: false, status: 503 }
      ));
    });

    it('is found by the tariff refresh, with no one opening a page, and only once', async () => {
      mockHomeyInstance.settings.set('price_scheme', 'norway');
      mockHomeyInstance.settings.set('nettleie_fylke', '55');
      const { coordinator } = createCoordinator('NO');

      await coordinator.refreshGridTariffData();
      expect(mockHomeyInstance.settings.get('nettleie_kommune')).toBe('5536');
      await coordinator.refreshGridTariffData();
      expect(kartverketCalls()).toHaveLength(1);
    });

    it.each([
      ['in Finnmark, where the county settles the tax', { price_scheme: 'norway', nettleie_fylke: '56' }],
      ['in another county', { price_scheme: 'norway', nettleie_fylke: '03' }],
      ['in Troms on another price source', { price_scheme: 'homey', nettleie_fylke: '55' }],
      ['in Troms with its municipality saved', { price_scheme: 'norway', nettleie_fylke: '55', nettleie_kommune: '5501' }],
    ])('is not looked up for a home %s', async (_label, settings) => {
      Object.entries(settings).forEach(([key, value]) => mockHomeyInstance.settings.set(key, value));
      const { coordinator, readHubLocation } = createCoordinator('NO');

      await coordinator.refreshGridTariffData();
      expect(readHubLocation).not.toHaveBeenCalled();
      expect(kartverketCalls()).toHaveLength(0);
    });

    it('does not count as the owner having chosen the Norway source', () => {
      const { coordinator } = createCoordinator('NO');
      const before = coordinator.readPriceSetup();
      mockHomeyInstance.settings.set('nettleie_kommune', '5536');
      expect(coordinator.readPriceSetup()).toEqual(before);
      expect(before).toMatchObject({ setup: { source: { scheme: 'norway', basis: { kind: 'default' } } } });
    });
  });
});

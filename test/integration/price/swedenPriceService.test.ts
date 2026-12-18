import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PriceService from '../../../lib/price/priceService';
import { createPriceDataStore } from '../../../lib/price/priceDataStore';
import { parseSwedenSpotDay } from '../../../lib/price/swedenSpotFetch';
import type { SwedishGridChargeRead } from '../../../lib/price/swedenGridCharges';
import {
  EXPORT_FIXED, EXPORT_PRICE_ENABLED, EXPORT_SPOT_FACTOR, PRICE_SCHEME,
  SWEDEN_PRICE_AREA, SWEDEN_PROVIDER_SURCHARGE, SWEDEN_TARIFF,
} from '../../../lib/utils/settingsKeys';
import { noHomeyEnergyPrices, noHomeyWebApi } from '../../helpers/homeyWebApiStub';
import { createInMemoryPriceCache } from '../../helpers/priceCacheForTests';
import { swedenSpotFixture, swedenSpotResponse, SWEDEN_TEST_TIME_ZONE } from '../../helpers/swedenSpotFixture';
import { mockHomeyInstance, resetMockHomey } from '../../mocks/homey';
import { testLogger } from '../../utils/testLogger';
import { stubHttpRequest } from '../../helpers/httpRequestStub';

const TODAY = '2026-12-08';
const TOMORROW = '2026-12-09';
const NOW = new Date('2026-12-08T18:00:00+01:00');
const FIRST_HOUR = Date.parse('2026-12-08T00:00:00+01:00');
const QUARTER_MS = 15 * 60_000;
const TARIFF = { companyOrgNo: '556379-2729', tariffName: 'Synthetic energy charges' };
const IDENTITY = JSON.stringify([TARIFF.companyOrgNo, TARIFF.tariffName]);
const rates = (fixedPriceExVat = 0.4, fixedPriceIncVat = 0.64, spotMultiplier = 0): SwedishGridChargeRead => ({
  kind: 'calendar', identity: IDENTITY, fingerprint: JSON.stringify([fixedPriceExVat, fixedPriceIncVat, spotMultiplier]),
  rateAt: () => ({ fixedPriceExVat, fixedPriceIncVat, spotMultiplier }),
});

function build(readGridCharges: () => SwedishGridChargeRead = rates) {
  const store = createPriceDataStore(mockHomeyInstance.settings, createInMemoryPriceCache());
  const service = new PriceService(
    mockHomeyInstance as never, { structuredLog: testLogger }, () => SWEDEN_TEST_TIME_ZONE,
    noHomeyEnergyPrices, store, () => 'unmetered', noHomeyWebApi,
  );
  service.connectSwedishGridCharges(readGridCharges);
  return { service, store };
}

function pricedDay(dateKey: string, spot?: (index: number) => number) {
  const day = parseSwedenSpotDay(swedenSpotFixture(dateKey, 15, spot), dateKey);
  if (day === null) throw new Error('Expected a complete synthetic Swedish spot day');
  return day;
}

describe('Swedish import price source', () => {
  beforeEach(() => {
    resetMockHomey();
    vi.useFakeTimers().setSystemTime(NOW);
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'sweden');
    mockHomeyInstance.settings.set(SWEDEN_PRICE_AREA, 'SE3');
    mockHomeyInstance.settings.set(SWEDEN_TARIFF, TARIFF);
    mockHomeyInstance.settings.set(SWEDEN_PROVIDER_SURCHARGE, 0.25);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('prices exact quarters from gross spot, published gross grid charge and incl-VAT markup', () => {
    const { service, store } = build();
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY, (index) => index + 1) } });
    mockHomeyInstance.settings.set(EXPORT_PRICE_ENABLED, true);
    mockHomeyInstance.settings.set(EXPORT_SPOT_FACTOR, 90);
    mockHomeyInstance.settings.set(EXPORT_FIXED, -0.01);
    expect(service.getPriceUnitLabel()).toBe('SEK/kWh');
    const native = service.getCombinedPricePeriods();
    expect(native).toHaveLength(96);
    expect(native[0]).toMatchObject({
      durationMinutes: 15, spotPriceExVat: 1, gridTariffExVat: 0.4, providerSurchargeExVat: 0.2, vatMultiplier: 1.25,
    });
    expect(native[0].totalPrice).toBeCloseTo(2.14);
    expect(native[0].totalExVat).toBeCloseTo(1.6);
    expect(native[0].vatAmount).toBeCloseTo(0.54);

    const hourly = service.getCombinedHourlyPrices();
    expect(hourly).toHaveLength(24);
    expect(hourly[0].totalPrice).toBeCloseTo(2.5 * 1.25 + 0.64 + 0.25);
    expect(hourly[0].exportPrice).toBeCloseTo(2.5 * 1.25 * 0.9 - 0.01);
    const metered = service.getMeteredPricePeriods(FIRST_HOUR, FIRST_HOUR + 4 * QUARTER_MS);
    expect(metered).toHaveLength(4);
    expect(metered[0].costDisplay).toEqual({ unit: 'SEK', divisor: 1 });
  });

  it('adds the percentage charge on the respective net and gross spot price in each period', () => {
    const { service, store } = build(() => rates(0.4, 0.64, 0.05));
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY, (index) => index - 1) } });

    const [negative, zero, positive] = service.getCombinedPricePeriods();
    expect(negative.gridTariffExVat).toBeCloseTo(0.35);
    expect(negative.totalPrice).toBeCloseTo(-1.25 * 1.05 + 0.64 + 0.25);
    expect(zero.totalPrice).toBeCloseTo(0.64 + 0.25);
    expect(positive.gridTariffExVat).toBeCloseTo(0.45);
    expect(positive.totalExVat).toBeCloseTo(1.65);
    expect(positive.totalPrice).toBeCloseTo(1.25 * 1.05 + 0.64 + 0.25);
  });

  it('keeps native holes when the grid charge is unknown, and reprices when the calendar changes', () => {
    const first = rates();
    if (first.kind !== 'calendar') throw new Error('Expected a synthetic tariff calendar');
    let grid: SwedishGridChargeRead = {
      ...first,
      rateAt: (startMs, endMs) => {
        expect(endMs - startMs).toBe(QUARTER_MS);
        return startMs === FIRST_HOUR + QUARTER_MS ? undefined : first.rateAt(startMs, endMs);
      },
    };
    const { service, store } = build(() => grid);
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    const end = FIRST_HOUR + 4 * QUARTER_MS;
    const expectedSpans = [0, 2, 3].map((index) => FIRST_HOUR + index * QUARTER_MS);
    expect(service.buildPriceHorizon(FIRST_HOUR, end).map((period) => period.startMs)).toEqual(expectedSpans);
    expect(service.getCombinedHourlyPrices().some((hour) => Date.parse(hour.startsAt) === FIRST_HOUR)).toBe(false);
    const before = service.getNativeTaskPriceRevision();
    grid = rates(0.5, 0.75);
    expect(service.buildPriceHorizon(FIRST_HOUR, end)).toHaveLength(4);
    expect(service.getCombinedHourlyPrices().some((hour) => Date.parse(hour.startsAt) === FIRST_HOUR)).toBe(true);
    expect(service.getNativeTaskPriceRevision()).not.toBe(before);
    expect(service.getCombinedPricePeriods()[0].totalPrice).toBeCloseTo(2.25);

    mockHomeyInstance.settings.set(SWEDEN_PROVIDER_SURCHARGE, 0.1);
    expect(service.buildPriceHorizon(FIRST_HOUR, end)[0].moneyPrice).toBeCloseTo(2.1);
  });

  it('retains today and tomorrow independently for the same area on refresh failure or a missing next day', async () => {
    const { service, store } = build();
    const fetch = vi.fn(async (url: string) => url.includes(TOMORROW.slice(5))
      ? swedenSpotResponse(null, 404)
      : swedenSpotResponse(JSON.stringify(swedenSpotFixture(TODAY))));
    stubHttpRequest(fetch);
    await service.refreshSpotPrices(true);
    expect(service.getCombinedPricePeriods()).toHaveLength(96);
    expect(service.awaitsSwedenPublishedPrices()).toBe(true);

    fetch.mockImplementation(async (url: string) => url.includes(TOMORROW.slice(5))
      ? swedenSpotResponse(JSON.stringify(swedenSpotFixture(TOMORROW)))
      : swedenSpotResponse(null, 503));
    await service.refreshSpotPrices(true);
    expect(service.getCombinedPricePeriods()).toHaveLength(192);
    expect(service.awaitsSwedenPublishedPrices()).toBe(false);

    fetch.mockImplementation(async () => swedenSpotResponse(null, 503));
    await service.refreshSpotPrices(true);
    expect(service.getCombinedPricePeriods()).toHaveLength(192);
    expect(store.readCombinedRaw()).toMatchObject({
      priceScheme: 'sweden', priceUnit: 'SEK/kWh', days: { [TODAY]: { hours: expect.any(Array) } },
    });
  });

  it('invalidates the previous area combined cache before fetching the new area, even if the new read fails', async () => {
    const { service, store } = build();
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    service.updateCombinedPrices();
    expect(service.getCombinedPricePeriods()).toHaveLength(96);
    const fetch = vi.fn(async () => {
      expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });
      return swedenSpotResponse(null, 503);
    });
    stubHttpRequest(fetch);
    mockHomeyInstance.settings.set(SWEDEN_PRICE_AREA, 'SE4');
    await service.refreshSpotPrices(true);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('_SE4.json'), expect.any(Object));
    expect(service.getCombinedPricePeriods()).toEqual([]);
    expect(service.getSwedenPriceSetup().status).toEqual({ kind: 'spot_unavailable' });
  });

  it('does not accept older-area response data when the owner changes area mid-request', async () => {
    const { service, store } = build();
    let release!: (response: ReturnType<typeof swedenSpotResponse>) => void;
    const pending = new Promise<ReturnType<typeof swedenSpotResponse>>((resolve) => { release = resolve; });
    const fetch = vi.fn((url: string) => (
      url.includes(TOMORROW.slice(5)) ? Promise.resolve(swedenSpotResponse(null, 404)) : pending
    ));
    stubHttpRequest(fetch);
    const refresh = service.refreshSpotPrices(true);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('_SE3.json'), expect.any(Object));
    mockHomeyInstance.settings.set(SWEDEN_PRICE_AREA, 'SE4');
    release(swedenSpotResponse(JSON.stringify(swedenSpotFixture(TODAY))));
    await refresh;
    expect(store.readSwedenSpotCache()).toBeNull();
    expect(service.getCombinedPricePeriods()).toEqual([]);
  });

  it('retains a same-config grid loading gap, but withdraws prices on changed or removed selection', () => {
    let grid: SwedishGridChargeRead = rates();
    const { service, store } = build(() => grid);
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    service.updateCombinedPrices();
    const last = store.readCombinedRaw();
    grid = { kind: 'unavailable', reason: 'loading', identity: IDENTITY };
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toEqual(last);
    expect(service.getSwedenPriceSetup().status).toEqual({ kind: 'tariff_loading' });

    grid = { kind: 'unavailable', reason: 'loading', identity: JSON.stringify([TARIFF.companyOrgNo, 'Other']) };
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });

    grid = rates();
    service.updateCombinedPrices();
    grid = { kind: 'unavailable', reason: 'removed', identity: IDENTITY };
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });
    expect(service.getSwedenPriceSetup().status).toEqual({ kind: 'tariff_removed' });

    grid = rates();
    service.updateCombinedPrices();
    mockHomeyInstance.settings.set(SWEDEN_TARIFF, { ...TARIFF, tariffName: 'Different tariff' });
    grid = { kind: 'unavailable', reason: 'loading', identity: IDENTITY };
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });
  });

  it('keeps a spot read gap only while the admitted energy calendar still matches', () => {
    let grid = rates();
    const { service, store } = build(() => grid);
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    service.updateCombinedPrices();
    const last = store.readCombinedRaw();

    store.writeSwedenSpotCache({ area: 'SE3', days: {} });
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toEqual(last);

    grid = rates(0.5, 0.7);
    service.updateCombinedPrices();
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });
  });

  it('keeps accepted settings over listed misses and withdraws prices on confirmed deselection', () => {
    const { service, store } = build();
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    service.updateCombinedPrices();
    const settings = mockHomeyInstance.settings;
    const readSetting = settings.get.bind(settings);
    const readSpy = vi.spyOn(settings, 'get').mockImplementation((key) => (
      key === SWEDEN_PRICE_AREA || key === SWEDEN_TARIFF || key === SWEDEN_PROVIDER_SURCHARGE ? null : readSetting(key)
    ));
    expect(service.getCombinedPricePeriods()).toHaveLength(96);
    expect(service.getSwedenPriceSetup()).toMatchObject({
      priceArea: 'SE3', tariff: TARIFF, providerSurcharge: 0.25, status: { kind: 'ready' },
    });

    readSpy.mockImplementation((key) => {
      if (key === SWEDEN_TARIFF) throw new Error('SDK read interrupted');
      return readSetting(key);
    });
    settings.set(SWEDEN_PRICE_AREA, 'SE4');
    expect(service.getCombinedPricePeriods()).toEqual([]);
    expect(service.getSwedenPriceSetup()).toMatchObject({ priceArea: 'SE4', tariff: TARIFF });

    readSpy.mockRestore();
    settings.unset(SWEDEN_TARIFF);
    service.updateCombinedPrices();
    expect(service.getSwedenPriceSetup()).toMatchObject({ tariff: null, status: { kind: 'spot_unavailable' } });
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'sweden', days: {} });
  });

  it('prices from spot, VAT and markup alone when the grid tariff is off or not yet chosen', () => {
    const { service, store } = build(() => ({ kind: 'unavailable', reason: 'not_selected' }));
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY, (index) => index + 1) } });
    const expectSpotOnly = () => {
      const [first] = service.getCombinedPricePeriods();
      expect(first).toMatchObject({ spotPriceExVat: 1, gridTariffExVat: 0, providerSurchargeExVat: 0.2 });
      expect(first.totalPrice).toBeCloseTo(1.25 + 0.25);
      expect(service.getSwedenPriceSetup().status.kind).toBe('ready');
    };

    mockHomeyInstance.settings.set(SWEDEN_TARIFF, false);
    expectSpotOnly();
    expect(service.getSwedenPriceSetup().tariff).toBeNull();

    mockHomeyInstance.settings.set(SWEDEN_TARIFF, { companyOrgNo: TARIFF.companyOrgNo });
    expectSpotOnly();

    mockHomeyInstance.settings.unset(SWEDEN_TARIFF);
    expectSpotOnly();
  });

  it('asks only for the price area before pricing', () => {
    mockHomeyInstance.settings.unset(SWEDEN_PRICE_AREA);
    mockHomeyInstance.settings.unset(SWEDEN_TARIFF);
    const { service } = build();
    expect(service.getCombinedPricePeriods()).toEqual([]);
    expect(service.getSwedenPriceSetup().status).toEqual({ kind: 'area_missing' });
  });

  it('withdraws Swedish totals when switching to another source without prices', async () => {
    const { service, store } = build();
    store.writeSwedenSpotCache({ area: 'SE3', days: { [TODAY]: pricedDay(TODAY) } });
    service.updateCombinedPrices();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'flow');
    await service.refreshSpotPrices();
    expect(store.readCombinedRaw()).toMatchObject({ priceScheme: 'flow', days: {} });
  });
});

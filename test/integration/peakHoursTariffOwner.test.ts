import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeakHoursTariffOwner } from '../../lib/power/peakHoursTariffOwner';
import { projectPeakHoursTariffCache } from '../../lib/power/peakHoursTariffCalendar';
import { PEAK_HOURS_DIRECTORY_URL } from '../../lib/power/peakHoursTariffDirectory';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import { CAPACITY_TARIFF_CATALOGUE_CACHE } from '../../lib/utils/settingsKeys';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { MockSettings } from '../mocks/homey';
import { goteborgTariffFixture, GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME } from '../helpers/goteborgTariffFixture';

const ORG = GOTEBORG_TEST_COMPANY_ORG_NO;
const NAME = GOTEBORG_TEST_TARIFF_NAME;
const BASE = 'https://api.provider.example/gridtariff/v0';
const URL = `${BASE}/tariffs/`;
const DIRECTORY = [{ companyOrgNo: ORG, companyName: 'Göteborg Energi Nät AB', apiUrl: BASE }];
const SWEDEN: SettingsUiHubMarketRead = { state: 'resolved', country: 'SE' };
const SCALARS: CapacityScalarSettings = {
  capacityEnabled: true, gridImportLimitKw: null,
  limitKw: 9, marginKw: 0.3, periodMinutes: 60, dryRun: false, followMonthPeak: false,
  capacityTariff: { kind: 'peakHours', companyOrgNo: ORG, tariffName: NAME, peakLimitKw: 3 },
};
const now = Date.parse('2026-12-07T19:00:00+01:00');
const overnight = Date.parse('2026-12-07T22:00:00+01:00');
const sixHours = 6 * 3_600_000;
const retry = 15 * 60_000;
const saved = (catalogue = goteborgTariffFixture()) => ({
  companyOrgNo: ORG, tariffName: NAME, catalogue,
});
const ownerFor = (
  settings: MockSettings,
  fetchCompany: () => Promise<unknown>,
  readMarket: () => Promise<SettingsUiHubMarketRead> = async () => SWEDEN,
  fetchDirectory: () => Promise<unknown> = async () => DIRECTORY,
) => {
  const fetchJson = vi.fn((url: string) => url === PEAK_HOURS_DIRECTORY_URL ? fetchDirectory() : fetchCompany());
  const owner = new PeakHoursTariffOwner(settings, { readHubMarket: readMarket, fetchJson });
  return { owner, fetchJson };
};
const configure = (owner: PeakHoursTariffOwner, scalars = SCALARS) => {
  owner.updateSelection(scalars.capacityTariff);
  const timers = new TimerRegistry();
  const changed = vi.fn();
  const start = () => owner.start(timers, () => scalars, changed);
  return { timers, changed, start };
};

describe('Swedish peak-hours tariff owner', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it('discovers the directory and only the requested company, sharing the fetch with refresh', async () => {
    const settings = new MockSettings();
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    const { capacityTariff: _selection, ...ordinary } = SCALARS;
    const timers = new TimerRegistry();
    const changed = vi.fn();
    owner.start(timers, () => ordinary, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.status(ordinary, now)).toEqual({ kind: 'none' });
    expect(fetchJson).not.toHaveBeenCalled();
    expect(await owner.readOptions()).toEqual({
      kind: 'directory', companies: [{ companyOrgNo: ORG, companyName: 'Göteborg Energi Nät AB' }],
    });
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL]]);
    const options = await Promise.all([owner.readOptions(ORG), owner.readOptions(ORG)]);
    expect(options).toEqual([0, 1].map(() => ({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME }],
    })));
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    owner.stop();
    const { start } = configure(owner);
    start();
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ companyOrgNo: ORG, tariffName: NAME });
    owner.stop();
  });

  it('deduplicates a requested company with its concurrent selected refresh', async () => {
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const settings = new MockSettings();
    const { owner, fetchJson } = ownerFor(settings, () => pending);
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    const options = owner.readOptions(ORG);
    release(goteborgTariffFixture());
    expect(await options).toEqual({ kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    owner.stop();
  });

  it('bounds the interactive wait while the shared company read finishes for the next request', async () => {
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const { owner, fetchJson } = ownerFor(new MockSettings(), () => pending);
    const result = owner.readOptions(ORG);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await result).toEqual({ kind: 'unavailable', reason: 'company' });
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    release(goteborgTariffFixture());
    await vi.advanceTimersByTimeAsync(0);
    expect(await owner.readOptions(ORG)).toEqual({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME }],
    });
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
  });

  it('re-evaluates offered names as their last version expires, even while the fetch cache is fresh', async () => {
    vi.setSystemTime(Date.parse('2026-12-31T23:30:00+01:00'));
    const { owner, fetchJson } = ownerFor(new MockSettings(), async () => goteborgTariffFixture());
    expect(await owner.readOptions(ORG)).toEqual({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME }],
    });
    vi.setSystemTime(Date.parse('2027-01-01T00:30:00+01:00'));
    expect(await owner.readOptions(ORG)).toEqual({ kind: 'company', companyOrgNo: ORG, tariffs: [] });
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
  });

  it('never installs a calendar or persists for an identity replaced while its fetch is in flight', async () => {
    const secondOrg = '123456-7890';
    const secondBase = 'https://second.example/public';
    const settings = new MockSettings();
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const fetchJson = vi.fn((url: string) => {
      if (url === PEAK_HOURS_DIRECTORY_URL) return Promise.resolve([
        ...DIRECTORY, { companyOrgNo: secondOrg, companyName: 'Second company', apiUrl: secondBase },
      ]);
      if (url === URL) return pending;
      return Promise.resolve({ tariffs: [], calendarPatterns: [] });
    });
    const owner = new PeakHoursTariffOwner(settings, { readHubMarket: async () => SWEDEN, fetchJson });
    let scalars = SCALARS;
    const timers = new TimerRegistry();
    const changed = vi.fn();
    owner.updateSelection(scalars.capacityTariff);
    owner.start(timers, () => scalars, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).toHaveBeenCalledWith(URL);
    scalars = { ...SCALARS, capacityTariff: {
      kind: 'peakHours', companyOrgNo: secondOrg, tariffName: 'Second tariff', peakLimitKw: 2,
    } };
    owner.updateSelection(scalars.capacityTariff);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).toHaveBeenCalledWith(`${secondBase}/tariffs/`);
    expect(owner.schedule(scalars)?.at(overnight)).toBe(2);
    release(goteborgTariffFixture());
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(scalars)?.at(overnight)).toBe(2);
    expect(owner.status(scalars, now)).toMatchObject({ tariffNameListed: false });
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({
      companyOrgNo: secondOrg, tariffName: 'Second tariff',
    });
    owner.stop();
  });

  it('refreshes, restores an identity-scoped validated cache, and retains it across fetch failures', async () => {
    const settings = new MockSettings();
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(owner);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(3);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    owner.stop();

    const { owner: restart, fetchJson } = ownerFor(settings, async () => { throw new Error('offline'); });
    const next = configure(restart);
    expect(restart.schedule(SCALARS)?.at(overnight)).toBe(9);
    const fingerprint = restart.schedule(SCALARS)?.fingerprint;
    next.start();
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(fetchJson).toHaveBeenCalledWith(URL);
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(next.changed).not.toHaveBeenCalled();
    expect(restart.schedule(SCALARS)?.at(Date.parse('2027-01-01T01:00:00+01:00'))).toBe(3);
    restart.stop();

    const other = ownerFor(settings, async () => goteborgTariffFixture()).owner;
    const different: CapacityScalarSettings = {
      ...SCALARS, capacityTariff: { kind: 'peakHours', companyOrgNo: ORG, tariffName: 'Other tariff', peakLimitKw: 3 },
    };
    configure(other, different);
    expect(other.schedule(different)?.at(overnight)).toBe(3);
    expect(other.status(different, now)).toMatchObject({ tariffNameListed: null });
  });

  it('refreshes a restored projection at the remaining six-hour age, measured from successful fetch', async () => {
    const settings = new MockSettings();
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const { owner } = ownerFor(settings, () => pending);
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    release(goteborgTariffFixture());
    await vi.advanceTimersByTimeAsync(0);
    const fetchedAtMs = Date.now();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs });
    owner.stop();

    const hour = 3_600_000;
    await vi.advanceTimersByTimeAsync(hour);
    const market = vi.fn<() => Promise<SettingsUiHubMarketRead>>().mockResolvedValue(SWEDEN);
    const { owner: restart, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture(), market);
    const { changed, start } = configure(restart);
    const fingerprint = restart.schedule(SCALARS)?.fingerprint;
    start();
    await vi.advanceTimersByTimeAsync(sixHours - hour - 1);
    expect(market).toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
    expect(restart.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs: fetchedAtMs + sixHours });
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(changed).not.toHaveBeenCalled();
    restart.stop();
  });

  it('does not expose a restored selected projection as the full company tariff list', async () => {
    const settings = new MockSettings();
    const raw = goteborgTariffFixture();
    const catalogue = projectPeakHoursTariffCache(raw, ORG, NAME);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs: now });
    const other = goteborgTariffFixture(2026, 'Another tariff').tariffs[0];
    const { owner, fetchJson } = ownerFor(settings, async () => ({ ...raw, tariffs: [...raw.tariffs, other] }));
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(await owner.readOptions(ORG)).toMatchObject({
      kind: 'company', tariffs: expect.arrayContaining([{ tariffName: NAME }, { tariffName: 'Another tariff' }]),
    });
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    owner.stop();
  });

  it.each([now - sixHours, now + 1, NaN])('treats stale or invalid cache time %s as a refresh due', async (fetchedAtMs) => {
    const settings = new MockSettings();
    const catalogue = projectPeakHoursTariffCache(goteborgTariffFixture(), ORG, NAME);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs });
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    configure(owner).start();
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[PEAK_HOURS_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs: now });
    owner.stop();
  });

  it('retains the last accepted calendar and timestamp on timeout and malformed body', async () => {
    const settings = new MockSettings();
    const fetch = vi.fn().mockResolvedValueOnce(goteborgTariffFixture())
      .mockRejectedValueOnce(new Error('Timeout')).mockResolvedValue({ tariffs: 'bad body' });
    const { owner } = ownerFor(settings, fetch);
    const { changed, start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    const accepted = settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE);
    const fingerprint = owner.schedule(SCALARS)?.fingerprint;
    await vi.advanceTimersByTimeAsync(sixHours);
    await vi.advanceTimersByTimeAsync(retry);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toEqual(accepted);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it('clears an orphan only after an accepted none selection, retrying a failed unset', () => {
    const settings = new MockSettings();
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, saved());
    const unset = vi.spyOn(settings, 'unset').mockImplementationOnce(() => { throw new Error('unavailable'); });
    const { capacityTariff: _selection, ...ordinary } = SCALARS;
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    owner.start(new TimerRegistry(), () => ordinary, vi.fn());
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    owner.clearSelection();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    owner.clearSelection();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    owner.clearSelection();
    expect(unset).toHaveBeenCalledTimes(2);
    owner.stop();
  });

  it('does not repopulate the cache when a selection is removed during refresh', async () => {
    const settings = new MockSettings();
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const fetch = vi.fn().mockResolvedValueOnce(goteborgTariffFixture()).mockReturnValue(pending);
    const { owner } = ownerFor(settings, fetch);
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(fetch).toHaveBeenCalledTimes(2);
    owner.clearSelection();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    release(goteborgTariffFixture());
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    owner.stop();
  });

  it.each(['standard', 'local', null])('restores a legacy cache with clock %s using Stockholm time', async (clock) => {
    const settings = new MockSettings();
    const catalogue = projectPeakHoursTariffCache(goteborgTariffFixture(), ORG, NAME);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, clock });
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(goteborgTariffFixture());
    const { owner } = ownerFor(settings, fetch);
    const { changed, start } = configure(owner);
    expect(owner.schedule(SCALARS)?.at(Date.parse('2026-03-30T07:30:00+02:00'))).toBe(3);
    expect(owner.schedule(SCALARS)?.at(Date.parse('2026-03-30T20:30:00+02:00'))).toBe(9);
    const fingerprint = owner.schedule(SCALARS)?.fingerprint;
    const set = vi.spyOn(settings, 'set');
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(set).not.toHaveBeenCalled();
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    await vi.advanceTimersByTimeAsync(retry);
    expect(set).toHaveBeenCalledTimes(1);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toHaveProperty('clock');
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(changed).not.toHaveBeenCalled();
    owner.stop();

    const restart = ownerFor(settings, async () => goteborgTariffFixture()).owner;
    configure(restart).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(set).toHaveBeenCalledTimes(1);
    restart.stop();
  });

  it('does not fetch in an unknown or confirmed non-Swedish market', async () => {
    const settings = new MockSettings();
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, saved());
    const market = vi.fn<() => Promise<SettingsUiHubMarketRead>>().mockResolvedValue({ state: 'unavailable' });
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture(), market);
    const { changed, start } = configure(owner);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(await owner.readOptions()).toEqual({ kind: 'unavailable', reason: 'market' });
    expect(fetchJson).not.toHaveBeenCalled();
    market.mockResolvedValue({ state: 'resolved', country: 'NO' });
    await vi.advanceTimersByTimeAsync(retry);
    expect(owner.schedule(SCALARS)).toBeUndefined();
    expect(changed).toHaveBeenCalledWith('market');
    expect(fetchJson).not.toHaveBeenCalled();
    market.mockResolvedValue({ state: 'unavailable' });
    expect(await owner.readOptions(ORG)).toEqual({ kind: 'unavailable', reason: 'market' });
    expect(owner.schedule(SCALARS)).toBeUndefined();
    expect(fetchJson).not.toHaveBeenCalled();
    owner.stop();
  });

  it('heals a listed cache read after startup even while the network stays offline', async () => {
    const settings = new MockSettings();
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, saved());
    vi.spyOn(settings, 'get').mockReturnValueOnce(null);
    const { owner } = ownerFor(settings, async () => { throw new Error('offline'); });
    const { changed, start } = configure(owner);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(3);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it('extends freshness on unchanged successful reads without invalidating the schedule', async () => {
    const settings = new MockSettings();
    const cacheEvents = vi.fn();
    settings.on('set', cacheEvents);
    const catalogue = goteborgTariffFixture();
    const other = goteborgTariffFixture(2026, 'Another tariff').tariffs[0];
    const fetch = vi.fn().mockResolvedValueOnce({ ...catalogue, tariffs: [...catalogue.tariffs, other] })
      .mockResolvedValueOnce({ ...catalogue, tariffs: [...catalogue.tariffs, { ...other, description: 'new name copy' }] })
      .mockResolvedValue({ tariffs: 'unavailable' });
    const { owner } = ownerFor(settings, fetch);
    const { changed, start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    const firstFingerprint = owner.schedule(SCALARS)?.fingerprint;
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({
      companyOrgNo: ORG, tariffName: NAME, fetchedAtMs: now, catalogue: { tariffs: [{ name: NAME }] },
    });
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(firstFingerprint);
    const accepted = settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE);
    expect(accepted).toMatchObject({ fetchedAtMs: now + sixHours });
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(firstFingerprint);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toEqual(accepted);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(cacheEvents.mock.calls).toEqual([[CAPACITY_TARIFF_CATALOGUE_CACHE], [CAPACITY_TARIFF_CATALOGUE_CACHE]]);
    await vi.advanceTimersByTimeAsync(retry);
    expect(fetch).toHaveBeenCalledTimes(4);
    owner.stop();
  });

  it('migrates a raw selected cache once and restores the projected cache without rewriting', async () => {
    const settings = new MockSettings();
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, saved());
    const cacheEvents = vi.fn();
    settings.on('set', cacheEvents);
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(owner);
    const prior = owner.schedule(SCALARS)?.fingerprint;
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(prior);
    expect(cacheEvents.mock.calls).toEqual([[CAPACITY_TARIFF_CATALOGUE_CACHE]]);
    expect(changed).not.toHaveBeenCalled();
    owner.stop();
    const restart = ownerFor(settings, async () => goteborgTariffFixture()).owner;
    configure(restart).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(prior);
    expect(cacheEvents).toHaveBeenCalledTimes(1);
    restart.stop();
  });

  it('retries persisting unchanged accepted data after a failed cache write', async () => {
    const settings = new MockSettings();
    const set = vi.spyOn(settings, 'set').mockImplementationOnce(() => { throw new Error('unavailable'); });
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    await vi.advanceTimersByTimeAsync(retry);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    expect(set).toHaveBeenCalledTimes(2);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs: now });
    await vi.advanceTimersByTimeAsync(sixHours - retry - 1);
    expect(set).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs: now + sixHours });
    expect(set).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it('invalidates future capacity when only prices change which hours are peak', async () => {
    const settings = new MockSettings();
    const initial = goteborgTariffFixture();
    const sameHours = goteborgTariffFixture();
    sameHours.tariffs[0].powerPrice.components[3].price = { currency: 'SEK', priceExVat: 2, priceIncVat: 2.5 };
    const equalHours = goteborgTariffFixture();
    equalHours.tariffs[0].powerPrice.components[4].price = { currency: 'SEK', priceExVat: 1, priceIncVat: 1.25 };
    const fetch = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(sameHours).mockResolvedValue(equalHours);
    const { owner } = ownerFor(settings, fetch);
    const { changed, start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    const future = Date.parse('2026-12-09T12:00:00+01:00');
    const fingerprint = owner.schedule(SCALARS)?.fingerprint;
    expect(owner.schedule(SCALARS)?.at(future)).toBe(3);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(changed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).not.toBe(fingerprint);
    expect(owner.schedule(SCALARS)?.at(future)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(2);
    owner.stop();
  });

  it('takes newly published valid versions without changing the selected name', async () => {
    const settings = new MockSettings();
    const firstYear = goteborgTariffFixture();
    const secondYear = goteborgTariffFixture(2027, NAME, '08:00:00');
    const fetch = vi.fn().mockResolvedValueOnce(firstYear).mockResolvedValue({
      tariffs: [...firstYear.tariffs, ...secondYear.tariffs],
      calendarPatterns: firstYear.calendarPatterns.map((pattern) => pattern.reference === 'holidays'
        ? { ...pattern, dates: [...pattern.dates, ...secondYear.calendarPatterns[2].dates] } : pattern),
    });
    const { owner } = ownerFor(settings, fetch);
    const { changed, start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    const initialIdentity = owner.schedule(SCALARS)?.fingerprint;
    const future = Date.parse('2027-01-04T07:30:00+01:00');
    expect(owner.schedule(SCALARS)?.at(future)).toBe(3);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).not.toBe(initialIdentity);
    expect(owner.schedule(SCALARS)?.at(future)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(owner.status(SCALARS, future)).toMatchObject({
      kind: 'peakHours', selection: SCALARS.capacityTariff, tariffNameListed: true,
      coverage: { kind: 'covered', endsAtMs: Date.parse('2028-01-01T00:00:00+01:00') },
    });
    owner.stop();
  });

  it('does not mistake an ambiguous directory mapping for selected company removal', async () => {
    const settings = new MockSettings();
    const conflicted = [...DIRECTORY, { ...DIRECTORY[0], apiUrl: 'https://ambiguous.example' }, {
      companyOrgNo: '123456-7890', companyName: 'Second company', apiUrl: 'https://second.example',
    }];
    const directory = vi.fn().mockResolvedValueOnce(DIRECTORY).mockResolvedValue(conflicted);
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture(), undefined, directory);
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    const accepted = settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(await owner.readOptions(ORG)).toEqual({ kind: 'unavailable', reason: 'company' });
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toEqual(accepted);
    owner.stop();
  });

  it('revokes selected coverage on explicit directory removal even over restart', async () => {
    const settings = new MockSettings();
    const directory = vi.fn().mockResolvedValueOnce(DIRECTORY).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([]).mockResolvedValue(DIRECTORY);
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture(), undefined, directory);
    const { start } = configure(owner);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(retry);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(3);
    expect(owner.status(SCALARS, now)).toMatchObject({ tariffNameListed: false, coverage: { kind: 'uncovered' } });
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({
      kind: 'directory_removed', companyOrgNo: ORG, tariffName: NAME,
    });
    const restart = ownerFor(settings, async () => goteborgTariffFixture()).owner;
    configure(restart);
    expect(restart.schedule(SCALARS)?.at(overnight)).toBe(3);
    expect(restart.status(SCALARS, now)).toMatchObject({ tariffNameListed: false });
    // A removal is revisited on the short retry clock, not after the normal
    // six-hour directory TTL.
    await vi.advanceTimersByTimeAsync(retry);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(directory).toHaveBeenCalledTimes(4);
    owner.stop();
  });
});

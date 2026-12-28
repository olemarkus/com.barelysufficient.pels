import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GridTariffOwner, type GridTariffChange } from '../../lib/tariff/gridTariffOwner';
import { PeakHoursTariffPolicy } from '../../lib/power/peakHoursTariffPolicy';
import type { ActiveCapacityTariffSelection } from '../../packages/contracts/src/capacityTariff';
import { projectGridTariffCache } from '../../lib/tariff/gridTariffCalendar';
import { GRID_TARIFF_DIRECTORY_URL, type GridTariffFetchJson } from '../../lib/tariff/gridTariffDirectory';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { CAPACITY_TARIFF_CATALOGUE_CACHE, PRICE_SCHEME, SWEDEN_TARIFF } from '../../lib/utils/settingsKeys';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { MockSettings } from '../mocks/homey';
import { goteborgTariffFixture, GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME } from '../helpers/goteborgTariffFixture';

const ORG = GOTEBORG_TEST_COMPANY_ORG_NO;
const NAME = GOTEBORG_TEST_TARIFF_NAME;
const BASE = 'https://api.provider.example/gridtariff/v0';
const URL = `${BASE}/tariffs`;
const DIRECTORY = [{ companyOrgNo: ORG, companyName: 'Göteborg Energi Nät AB', apiUrl: BASE }];
const SCALARS: CapacityScalarSettings = {
  capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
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
class TariffHarness {
  readonly grid: GridTariffOwner;
  private readonly policy: PeakHoursTariffPolicy;

  constructor(private readonly settings: MockSettings, fetchJson: GridTariffFetchJson) {
    this.grid = new GridTariffOwner(settings, { fetchJson });
    this.policy = new PeakHoursTariffPolicy(() => this.grid.readSelected());
  }

  updateSelection(selection: ActiveCapacityTariffSelection | undefined): void {
    if (!selection) {
      this.clearSelection();
      return;
    }
    const identity = { companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName };
    if (this.settings.get(PRICE_SCHEME) !== 'sweden') this.settings.set(PRICE_SCHEME, 'sweden');
    if (JSON.stringify(this.settings.get(SWEDEN_TARIFF)) !== JSON.stringify(identity)) {
      this.settings.set(SWEDEN_TARIFF, identity);
    }
    this.grid.syncSelection();
  }

  clearSelection(): void {
    if (this.settings.getKeys().includes(SWEDEN_TARIFF)) this.settings.unset(SWEDEN_TARIFF);
    this.grid.syncSelection();
  }

  start(timers: TimerRegistry, changed: (change: GridTariffChange) => void) { this.grid.start(timers, changed); }
  stop() { this.grid.stop(); }
  schedule(scalars: CapacityScalarSettings) { return this.policy.schedule(scalars); }
  status(scalars: CapacityScalarSettings, atMs: number) { return this.policy.status(scalars, atMs); }
  readOptions(companyOrgNo?: string) { return this.grid.readOptions(companyOrgNo); }
}

const ownerFor = (
  settings: MockSettings,
  fetchCompany: () => Promise<unknown>,
  fetchDirectory: () => Promise<unknown> = async () => DIRECTORY,
) => {
  const fetchJson = vi.fn((url: string) => url === GRID_TARIFF_DIRECTORY_URL ? fetchDirectory() : fetchCompany());
  const owner = new TariffHarness(settings, fetchJson);
  return { owner, fetchJson };
};
const configure = (owner: TariffHarness, scalars = SCALARS) => {
  owner.updateSelection(scalars.capacityTariff);
  const timers = new TimerRegistry();
  const changed = vi.fn();
  const start = () => owner.start(timers, changed);
  return { timers, changed, start };
};

describe('Swedish peak-hours tariff owner', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['a company alone', { companyOrgNo: ORG }],
    ['a complete tariff', { companyOrgNo: ORG, tariffName: NAME }],
  ])('keeps %s saved in a home that never saved its Swedish price source', (_label, selection) => {
    const settings = new MockSettings();
    settings.set(SWEDEN_TARIFF, selection);
    const grid = new GridTariffOwner(settings, { fetchJson: async () => DIRECTORY });
    grid.syncSelection();
    expect(settings.get(SWEDEN_TARIFF)).toEqual(selection);
    expect(grid.readSelected().kind === 'not_selected').toBe(!('tariffName' in selection));

    settings.set(PRICE_SCHEME, 'homey');
    grid.syncSelection();
    expect(settings.getKeys()).not.toContain(SWEDEN_TARIFF);
  });

  it('discovers the directory and only the requested company, sharing the fetch with refresh', async () => {
    const settings = new MockSettings();
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    const { capacityTariff: _selection, ...ordinary } = SCALARS;
    const timers = new TimerRegistry();
    const changed = vi.fn();
    owner.start(timers, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.status(ordinary, now)).toEqual({ kind: 'none' });
    expect(fetchJson).not.toHaveBeenCalled();
    expect(await owner.readOptions()).toEqual({
      kind: 'directory', companies: [{ companyOrgNo: ORG, companyName: 'Göteborg Energi Nät AB' }],
    });
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL]]);
    const options = await Promise.all([owner.readOptions(ORG), owner.readOptions(ORG)]);
    expect(options).toEqual([0, 1].map(() => ({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME, hasPeakHours: true }],
    })));
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    owner.stop();
    const { start } = configure(owner);
    start();
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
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
    expect(await options).toEqual({ kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME, hasPeakHours: true }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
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
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
    release(goteborgTariffFixture());
    await vi.advanceTimersByTimeAsync(0);
    expect(await owner.readOptions(ORG)).toEqual({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME, hasPeakHours: true }],
    });
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
  });

  it('re-evaluates offered names as their last version expires, even while the fetch cache is fresh', async () => {
    vi.setSystemTime(Date.parse('2026-12-31T23:30:00+01:00'));
    const { owner, fetchJson } = ownerFor(new MockSettings(), async () => goteborgTariffFixture());
    expect(await owner.readOptions(ORG)).toEqual({
      kind: 'company', companyOrgNo: ORG, tariffs: [{ tariffName: NAME, hasPeakHours: true }],
    });
    vi.setSystemTime(Date.parse('2027-01-01T00:30:00+01:00'));
    expect(await owner.readOptions(ORG)).toEqual({ kind: 'company', companyOrgNo: ORG, tariffs: [] });
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
  });

  it('never installs a calendar or persists for an identity replaced while its fetch is in flight', async () => {
    const secondOrg = '123456-7890';
    const secondBase = 'https://second.example/public';
    const settings = new MockSettings();
    let release: (raw: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => { release = resolve; });
    const fetchJson = vi.fn((url: string) => {
      if (url === GRID_TARIFF_DIRECTORY_URL) return Promise.resolve([
        ...DIRECTORY, { companyOrgNo: secondOrg, companyName: 'Second company', apiUrl: secondBase },
      ]);
      if (url === URL) return pending;
      return Promise.resolve({ tariffs: [], calendarPatterns: [] });
    });
    const owner = new TariffHarness(settings, fetchJson);
    let scalars = SCALARS;
    const timers = new TimerRegistry();
    const changed = vi.fn();
    owner.updateSelection(scalars.capacityTariff);
    owner.start(timers, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).toHaveBeenCalledWith(URL);
    scalars = { ...SCALARS, capacityTariff: {
      kind: 'peakHours', companyOrgNo: secondOrg, tariffName: 'Second tariff', peakLimitKw: 2,
    } };
    owner.updateSelection(scalars.capacityTariff);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).toHaveBeenCalledWith(`${secondBase}/tariffs`);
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
    const { owner: restart, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(restart);
    const fingerprint = restart.schedule(SCALARS)?.fingerprint;
    start();
    await vi.advanceTimersByTimeAsync(sixHours - hour - 1);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(restart.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({ fetchedAtMs: fetchedAtMs + sixHours });
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(changed).not.toHaveBeenCalled();
    restart.stop();
  });

  it('does not expose a restored selected projection as the full company tariff list', async () => {
    const settings = new MockSettings();
    const raw = goteborgTariffFixture();
    const catalogue = projectGridTariffCache(raw, ORG, [NAME]);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs: now });
    const other = goteborgTariffFixture(2026, 'Another tariff').tariffs[0];
    const { owner, fetchJson } = ownerFor(settings, async () => ({ ...raw, tariffs: [...raw.tariffs, other] }));
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(await owner.readOptions(ORG)).toMatchObject({
      kind: 'company', tariffs: expect.arrayContaining([{ tariffName: NAME, hasPeakHours: true }, { tariffName: 'Another tariff', hasPeakHours: true }]),
    });
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
    owner.stop();
  });

  it.each([now - sixHours, now + 1, NaN])('treats stale or invalid cache time %s as a refresh due', async (fetchedAtMs) => {
    const settings = new MockSettings();
    const catalogue = projectGridTariffCache(goteborgTariffFixture(), ORG, [NAME]);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs });
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    configure(owner).start();
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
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
    settings.set(PRICE_SCHEME, 'sweden');
    settings.set(SWEDEN_TARIFF, null);
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    owner.start(new TimerRegistry(), vi.fn());
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    settings.unset(SWEDEN_TARIFF);
    const unset = vi.spyOn(settings, 'unset').mockImplementationOnce(() => { throw new Error('unavailable'); });
    owner.grid.syncSelection();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    owner.grid.syncSelection();
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toBeNull();
    owner.grid.syncSelection();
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
    const catalogue = projectGridTariffCache(goteborgTariffFixture(), ORG, [NAME]);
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

  it('refreshes a legacy power-only cache immediately and adds energy without changing the capacity schedule', async () => {
    const settings = new MockSettings();
    const projected = projectGridTariffCache(goteborgTariffFixture(), ORG, [NAME]);
    const tariffs = projected.tariffs.map(({ energyPrice: _energyPrice, ...tariff }) => tariff);
    const catalogue = { ...projected, cacheFormat: 'peak-hours-calendar-v1', tariffs };
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs: Date.now() });
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(owner);
    const fingerprint = owner.schedule(SCALARS)?.fingerprint;
    const before = owner.grid.readEnergyRates();
    expect(before.kind === 'calendar' && before.rateAt(now, now + 3_600_000)).toBeUndefined();
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).toHaveBeenCalledWith(URL);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(fingerprint);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ energy: true });
    const after = owner.grid.readEnergyRates();
    expect(after.kind === 'calendar' && after.rateAt(now, now + 3_600_000)?.fixedPriceIncVat).toBeCloseTo(0.75);
    expect(settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE)).toMatchObject({
      catalogue: { cacheFormat: 'swedish-tariff-calendar-v2' },
    });
    owner.stop();
  });

  it('restores the selected tariff on its first read before the owner starts', async () => {
    const settings = new MockSettings();
    settings.set(PRICE_SCHEME, 'sweden');
    settings.set(SWEDEN_TARIFF, { companyOrgNo: ORG, tariffName: NAME });
    const catalogue = projectGridTariffCache(goteborgTariffFixture(), ORG, [NAME]);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs: now });
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    expect(owner.grid.readSelected()).toMatchObject({
      kind: 'calendar', identity: { companyOrgNo: ORG, tariffName: NAME },
    });
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    const changed = vi.fn();
    owner.start(new TimerRegistry(), changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    owner.stop();
  });

  it('notifies both consumers when start recovers a missed first read with a fresh calendar', async () => {
    const settings = new MockSettings();
    settings.set(PRICE_SCHEME, 'sweden');
    settings.set(SWEDEN_TARIFF, { companyOrgNo: ORG, tariffName: NAME });
    const catalogue = projectGridTariffCache(goteborgTariffFixture(), ORG, [NAME]);
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, { ...saved(), catalogue, fetchedAtMs: now });
    const get = settings.get.bind(settings);
    vi.spyOn(settings, 'get').mockImplementationOnce((key) => key === PRICE_SCHEME ? null : get(key));
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    expect(owner.grid.readSelected()).toEqual({ kind: 'not_selected' });
    const changed = vi.fn();
    owner.start(new TimerRegistry(), changed);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ power: true, energy: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    owner.stop();
  });

  it('recovers a listed price selection that misses the initial setting event', async () => {
    const settings = new MockSettings();
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    owner.start(new TimerRegistry(), vi.fn());
    settings.set(PRICE_SCHEME, 'sweden');
    settings.set(SWEDEN_TARIFF, { companyOrgNo: ORG, tariffName: NAME });
    const get = settings.get.bind(settings);
    vi.spyOn(settings, 'get').mockImplementationOnce((key) => key === PRICE_SCHEME ? null : get(key));
    owner.grid.syncSelection();
    expect(fetchJson).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(fetchJson).toHaveBeenCalledWith(URL);
    expect(owner.grid.readEnergyRates().kind).toBe('calendar');
    owner.stop();
  });

  it('does not activate an expressly peakless tariff merely because a lower target was saved', async () => {
    const fixture = goteborgTariffFixture();
    const { powerPrice: _power, ...tariff } = fixture.tariffs[0];
    const settings = new MockSettings();
    const { owner } = ownerFor(settings, async () => ({ ...fixture, tariffs: [tariff] }));
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    const policy = new PeakHoursTariffPolicy(() => owner.grid.readSelected());
    expect(policy.resolveSelection({ kind: 'peakHours', peakLimitKw: 3 })).toBeUndefined();
    owner.stop();
  });

  it('drops the selection and cache when the saved source leaves Sweden', async () => {
    const settings = new MockSettings();
    const { owner, fetchJson } = ownerFor(settings, async () => goteborgTariffFixture());
    owner.start(new TimerRegistry(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)).toBeUndefined();
    expect(fetchJson).not.toHaveBeenCalled();
    owner.updateSelection(SCALARS.capacityTariff);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJson.mock.calls).toEqual([[GRID_TARIFF_DIRECTORY_URL], [URL]]);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    settings.set(PRICE_SCHEME, 'homey');
    owner.grid.syncSelection();
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)).toBeUndefined();
    expect(owner.grid.readEnergyRates()).toEqual({ kind: 'unavailable', reason: 'not_selected' });
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(settings.getKeys()).not.toContain(SWEDEN_TARIFF);
    expect(settings.getKeys()).not.toContain(CAPACITY_TARIFF_CATALOGUE_CACHE);
    owner.stop();
  });

  it('retries failed source cleanup without reading a stale tariff choice', async () => {
    const settings = new MockSettings();
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    configure(owner).start();
    await vi.advanceTimersByTimeAsync(0);
    const get = vi.spyOn(settings, 'get');
    const unset = vi.spyOn(settings, 'unset').mockImplementationOnce(() => { throw new Error('unavailable'); });
    settings.set(PRICE_SCHEME, 'homey');
    owner.grid.syncSelection();

    expect(owner.grid.readSelected()).toEqual({ kind: 'not_selected' });
    expect(get).not.toHaveBeenCalledWith(SWEDEN_TARIFF);
    expect(settings.getKeys()).toContain(CAPACITY_TARIFF_CATALOGUE_CACHE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settings.getKeys()).not.toContain(SWEDEN_TARIFF);
    expect(settings.getKeys()).not.toContain(CAPACITY_TARIFF_CATALOGUE_CACHE);
    expect(unset.mock.calls).toEqual([
      [CAPACITY_TARIFF_CATALOGUE_CACHE], [CAPACITY_TARIFF_CATALOGUE_CACHE], [SWEDEN_TARIFF],
    ]);
    owner.stop();
  });

  it('heals a listed cache read after startup even while the network stays offline', async () => {
    const settings = new MockSettings();
    settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, saved());
    const get = settings.get.bind(settings);
    let missCache = true;
    vi.spyOn(settings, 'get').mockImplementation((key) => {
      if (key === CAPACITY_TARIFF_CATALOGUE_CACHE && missCache) { missCache = false; return null; }
      return get(key);
    });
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
    settings.on('set', (key) => { if (key === CAPACITY_TARIFF_CATALOGUE_CACHE) cacheEvents(key); });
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
    settings.on('set', (key) => { if (key === CAPACITY_TARIFF_CATALOGUE_CACHE) cacheEvents(key); });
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
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture());
    const { changed, start } = configure(owner);
    const set = vi.spyOn(settings, 'set').mockImplementationOnce(() => { throw new Error('unavailable'); });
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

  describe('when the saved tariff is renamed at the turn of the year', () => {
    const RENAMED = 'Renamed capacity';
    const newYear = Date.parse('2027-01-01T00:00:00+01:00');
    const nextNight = Date.parse('2027-01-04T22:00:00+01:00');
    const nextMorning = Date.parse('2027-01-04T10:00:00+01:00');
    const renamed = () => {
      const [ending, starting] = [goteborgTariffFixture(), goteborgTariffFixture(2027, RENAMED)];
      const [next] = starting.tariffs;
      return {
        calendarPatterns: ending.calendarPatterns,
        tariffs: [...ending.tariffs, ...['V', 'N'].map((suffix) => ({ ...next, product: `${next.product}${suffix}` }))],
      };
    };
    const renamedScalars: CapacityScalarSettings = {
      ...SCALARS, capacityTariff: { kind: 'peakHours', companyOrgNo: ORG, tariffName: RENAMED, peakLimitKw: 3 },
    };

    it('plans past the change under the saved tariff, then saves the new one as it starts', async () => {
      vi.setSystemTime(newYear - 3_600_000);
      const settings = new MockSettings();
      const { owner } = ownerFor(settings, async () => renamed());
      const { changed, start } = configure(owner);
      start();
      await vi.advanceTimersByTimeAsync(0);
      expect(settings.get(SWEDEN_TARIFF)).toEqual({ companyOrgNo: ORG, tariffName: NAME });
      expect([nextMorning, nextNight].map((at) => owner.schedule(SCALARS)?.at(at))).toEqual([3, 9]);
      changed.mockClear();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(settings.get(SWEDEN_TARIFF)).toEqual({ companyOrgNo: ORG, tariffName: RENAMED });
      expect(changed).toHaveBeenCalledWith({ power: true, energy: true });
      expect([nextMorning, nextNight].map((at) => owner.schedule(renamedScalars)?.at(at))).toEqual([3, 9]);
      owner.stop();
    });

    it('makes the move from the saved cache after a restart without a network', async () => {
      vi.setSystemTime(newYear - 3_600_000);
      const settings = new MockSettings();
      const first = ownerFor(settings, async () => renamed()).owner;
      configure(first).start();
      await vi.advanceTimersByTimeAsync(0);
      first.stop();
      vi.setSystemTime(newYear + 3_600_000);
      const offline = async () => { throw new Error('offline'); };
      const { owner } = ownerFor(settings, offline, offline);
      configure(owner).start();
      await vi.advanceTimersByTimeAsync(0);
      expect(settings.get(SWEDEN_TARIFF)).toEqual({ companyOrgNo: ORG, tariffName: RENAMED });
      expect([nextMorning, nextNight].map((at) => owner.schedule(renamedScalars)?.at(at))).toEqual([3, 9]);
      owner.stop();
    });
  });

  it('does not mistake an ambiguous directory mapping for selected company removal', async () => {
    const settings = new MockSettings();
    const conflicted = [...DIRECTORY, { ...DIRECTORY[0], apiUrl: 'https://ambiguous.example' }, {
      companyOrgNo: '123456-7890', companyName: 'Second company', apiUrl: 'https://second.example',
    }];
    const directory = vi.fn().mockResolvedValueOnce(DIRECTORY).mockResolvedValue(conflicted);
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture(), directory);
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
    const { owner } = ownerFor(settings, async () => goteborgTariffFixture(), directory);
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoteborgTariffOwner } from '../../lib/power/goteborgTariffOwner';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { GOTEBORG_TARIFF_CATALOGUE_CACHE } from '../../lib/utils/settingsKeys';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { MockSettings } from '../mocks/homey';
import { goteborgTariffFixture } from '../helpers/goteborgTariffFixture';

const SCALARS: CapacityScalarSettings = {
  capacityEnabled: true, gridImportLimitKw: null,
  limitKw: 9, marginKw: 0.3, periodMinutes: 60, dryRun: false, followMonthPeak: false,
  capacityTariff: { kind: 'goteborg', productCode: 'GN10KW', chargeableLimitKw: 3 },
};
const now = Date.parse('2026-12-07T19:00:00+01:00');
const sixHours = 6 * 3_600_000;

describe('Göteborg calendar owner', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it('refreshes, restores the validated cache, and preserves it across a fetch failure', async () => {
    const settings = new MockSettings();
    const timers = new TimerRegistry();
    const changed = vi.fn();
    const fetch = vi.fn().mockResolvedValue(goteborgTariffFixture());
    const owner = new GoteborgTariffOwner(settings, fetch);
    const overnight = Date.parse('2026-12-07T22:00:00+01:00');
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(3);
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    owner.stop();

    const restart = new GoteborgTariffOwner(settings, vi.fn().mockRejectedValue(new Error('offline')));
    expect(restart.schedule(SCALARS)?.at(overnight)).toBe(9);
    const restoredFingerprint = restart.schedule(SCALARS)?.fingerprint;
    restart.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(restoredFingerprint);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(restart.schedule(SCALARS)?.at(Date.parse('2027-01-01T01:00:00+01:00'))).toBe(3);
    restart.stop();
  });

  it('heals a listed cache read after startup even while the network stays offline', async () => {
    const settings = new MockSettings();
    settings.set(GOTEBORG_TARIFF_CATALOGUE_CACHE, goteborgTariffFixture());
    vi.spyOn(settings, 'get').mockReturnValueOnce(null);
    const timers = new TimerRegistry();
    const changed = vi.fn();
    const owner = new GoteborgTariffOwner(settings, vi.fn().mockRejectedValue(new Error('offline')));
    const overnight = Date.parse('2026-12-07T22:00:00+01:00');
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(3);
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it('does not invalidate the accepted calendar on identical refresh or a malformed response', async () => {
    const settings = new MockSettings();
    const timers = new TimerRegistry();
    const changed = vi.fn();
    const cacheEvents = vi.fn();
    settings.on('set', cacheEvents);
    const catalogue = goteborgTariffFixture();
    const dynamic = goteborgTariffFixture(2027, 'DYNAMIC').tariffs[0];
    const fetch = vi.fn().mockResolvedValueOnce({ ...catalogue, tariffs: [...catalogue.tariffs, dynamic] })
      .mockResolvedValueOnce({
        ...catalogue, tariffs: [...catalogue.tariffs, { ...dynamic, description: 'Updated dynamic product' }],
      }).mockResolvedValue({ tariffs: 'unavailable' });
    const owner = new GoteborgTariffOwner(settings, fetch);
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    const firstFingerprint = owner.schedule(SCALARS)?.fingerprint;
    expect(settings.get(GOTEBORG_TARIFF_CATALOGUE_CACHE)).toMatchObject({
      tariffs: [{ product: 'GN10KW' }],
    });
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(firstFingerprint);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(firstFingerprint);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(cacheEvents.mock.calls).toEqual([[GOTEBORG_TARIFF_CATALOGUE_CACHE]]);
    owner.stop();
  });

  it('migrates an old raw cache once and restores the projected cache without rewriting', async () => {
    const settings = new MockSettings();
    const fixture = goteborgTariffFixture();
    settings.set(GOTEBORG_TARIFF_CATALOGUE_CACHE, fixture);
    const cacheEvents = vi.fn();
    settings.on('set', cacheEvents);
    const timers = new TimerRegistry();
    const fetch = vi.fn().mockResolvedValue(fixture);
    const changed = vi.fn();
    const owner = new GoteborgTariffOwner(settings, fetch);
    const prior = owner.schedule(SCALARS)?.fingerprint;
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.schedule(SCALARS)?.fingerprint).toBe(prior);
    expect(cacheEvents.mock.calls).toEqual([[GOTEBORG_TARIFF_CATALOGUE_CACHE]]);
    expect(changed).not.toHaveBeenCalled();
    owner.stop();
    const restart = new GoteborgTariffOwner(settings, fetch);
    restart.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart.schedule(SCALARS)?.fingerprint).toBe(prior);
    expect(cacheEvents).toHaveBeenCalledTimes(1);
    restart.stop();
  });

  it('retries persisting unchanged accepted data after a failed cache write', async () => {
    const settings = new MockSettings();
    const set = vi.spyOn(settings, 'set').mockImplementationOnce(() => { throw new Error('unavailable'); });
    const timers = new TimerRegistry();
    const changed = vi.fn();
    const owner = new GoteborgTariffOwner(settings, vi.fn().mockResolvedValue(goteborgTariffFixture()));
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    const overnight = Date.parse('2026-12-07T22:00:00+01:00');
    expect(owner.schedule(SCALARS)?.at(overnight)).toBe(9);
    expect(settings.get(GOTEBORG_TARIFF_CATALOGUE_CACHE)).toBeNull();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(settings.get(GOTEBORG_TARIFF_CATALOGUE_CACHE)).not.toBeNull();
    expect(set).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(set).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it('takes newly published valid versions without changing the product selection', async () => {
    const settings = new MockSettings();
    const timers = new TimerRegistry();
    const changed = vi.fn();
    const firstYear = goteborgTariffFixture();
    const secondYear = goteborgTariffFixture(2027, 'GN10KW', '08:00:00');
    const fetch = vi.fn().mockResolvedValueOnce(firstYear).mockResolvedValue({
      tariffs: [...firstYear.tariffs, ...secondYear.tariffs],
      calendarPatterns: firstYear.calendarPatterns.map((pattern) => pattern.reference === 'holidays'
        ? { ...pattern, dates: [...pattern.dates, ...secondYear.calendarPatterns[2].dates] } : pattern),
    });
    const owner = new GoteborgTariffOwner(settings, fetch);
    owner.start(timers, () => SCALARS, changed);
    await vi.advanceTimersByTimeAsync(0);
    const initialIdentity = owner.schedule(SCALARS)?.fingerprint;
    const future = Date.parse('2027-01-04T07:30:00+01:00');
    expect(owner.schedule(SCALARS)?.at(future)).toBe(3);
    await vi.advanceTimersByTimeAsync(sixHours);
    expect(owner.schedule(SCALARS)?.fingerprint).not.toBe(initialIdentity);
    expect(owner.schedule(SCALARS)?.at(future)).toBe(9);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(owner.status(SCALARS, future)).toMatchObject({
      kind: 'goteborg', selection: SCALARS.capacityTariff,
      coverage: { kind: 'covered', endsAtMs: Date.parse('2028-01-01T00:00:00+01:00') },
    });
    owner.stop();
  });
});

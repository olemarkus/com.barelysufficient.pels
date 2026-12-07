import { describe, expect, it } from 'vitest';
import { GoteborgTariffSchedule, parseGoteborgTariffCatalogue } from '../../lib/power/goteborgTariffCalendar';
import { goteborgTariffFixture } from '../helpers/goteborgTariffFixture';
import type { GoteborgProductCode } from '../../packages/contracts/src/capacityTariff';

const ms = Date.parse;
const schedule = (productCode: GoteborgProductCode = 'GN10KW') => new GoteborgTariffSchedule(
  parseGoteborgTariffCatalogue(goteborgTariffFixture(2026, productCode)),
  { kind: 'goteborg', productCode, chargeableLimitKw: 3 },
  9,
);

describe('Göteborg tariff calendar', () => {
  it.each([
    ['2026-12-07T06:59:59+01:00', 9],
    ['2026-12-07T07:00:00+01:00', 3],
    ['2026-12-07T19:59:59+01:00', 3],
    ['2026-12-07T20:00:00+01:00', 9],
    ['2026-12-12T12:00:00+01:00', 9],
    ['2026-12-24T12:00:00+01:00', 9],
    ['2026-03-30T07:59:59+02:00', 9],
    ['2026-03-30T08:00:00+02:00', 3],
    ['2026-03-30T20:59:59+02:00', 3],
    ['2026-03-30T21:00:00+02:00', 9],
    ['2026-04-01T12:00:00+02:00', 9],
    ['2026-11-02T12:00:00+01:00', 3],
    ['2027-01-01T00:00:00+01:00', 3],
    ['2027-01-02T12:00:00+01:00', 3],
  ])('resolves %s to %s kW', (date, limitKw) => {
    expect(schedule().at(ms(date))).toBe(limitKw);
  });

  it('clamps the ordinary target to the contracted ceiling', () => {
    expect(schedule('GN6KW').at(ms('2026-12-07T20:00:00+01:00'))).toBe(6);
  });

  it('lists every strict interior transition across multiple days', () => {
    expect(schedule().transitions(
      ms('2026-12-07T18:00:00+01:00'), ms('2026-12-09T20:00:00+01:00'),
    )).toEqual([
      ms('2026-12-07T20:00:00+01:00'),
      ms('2026-12-08T07:00:00+01:00'),
      ms('2026-12-08T20:00:00+01:00'),
      ms('2026-12-09T07:00:00+01:00'),
    ]);
  });

  it('reports catalogue expiry, with a lower target immediately on expiry', () => {
    // 31 December is an ordinary night in this synthetic fixture.
    const calendar = schedule();
    const before = ms('2026-12-31T22:00:00+01:00');
    const endsAtMs = ms('2027-01-01T00:00:00+01:00');
    expect(calendar.coverage(before)).toEqual({ kind: 'covered', endsAtMs });
    expect(calendar.nextTransition(before)).toEqual({ atMs: endsAtMs, limitKw: 3 });
    expect(calendar.coverage(endsAtMs)).toEqual({ kind: 'uncovered' });
    expect(calendar.nextTransition(endsAtMs)).toBeNull();
  });

  it('falls back for unsupported settlement or missing referenced holidays', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs[0].powerPrice.components[0].peakIdentificationSettings.peakDuration = 'PT15M';
    const invalidCalendars = [
      fixture,
      { ...goteborgTariffFixture(), calendarPatterns: fixture.calendarPatterns.slice(0, 2) },
    ];
    for (const invalid of invalidCalendars) {
      const calendar = new GoteborgTariffSchedule(parseGoteborgTariffCatalogue(invalid),
        { kind: 'goteborg', productCode: 'GN10KW', chargeableLimitKw: 3 }, 9);
      expect(calendar.at(ms('2026-12-07T22:00:00+01:00'))).toBe(3);
      expect(calendar.coverage(ms('2026-12-07T22:00:00+01:00'))).toEqual({ kind: 'uncovered' });
    }
  });

  it('does not extrapolate a version beyond its own validity even if the components remain active', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs[0].validPeriod.fromIncluding = '2026-12-07';
    const calendar = new GoteborgTariffSchedule(parseGoteborgTariffCatalogue(fixture),
      { kind: 'goteborg', productCode: 'GN10KW', chargeableLimitKw: 3 }, 9);
    expect(calendar.at(ms('2026-12-06T22:00:00+01:00'))).toBe(3);
    expect(calendar.at(ms('2026-12-07T06:00:00+01:00'))).toBe(9);
  });

  it('does not scan through unbounded untrusted version dates', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs[0].validPeriod.toExcluding = '9999-01-01';
    const calendar = new GoteborgTariffSchedule(parseGoteborgTariffCatalogue(fixture),
      { kind: 'goteborg', productCode: 'GN10KW', chargeableLimitKw: 3 }, 9);
    const nowMs = ms('2026-12-07T22:00:00+01:00');
    expect(calendar.at(nowMs)).toBe(3);
    expect(calendar.nextTransition(nowMs)).toBeNull();
    expect(calendar.coverage(nowMs)).toEqual({ kind: 'uncovered' });
  });

  it('does not admit a dynamic tariff as a contracted product', () => {
    expect(parseGoteborgTariffCatalogue(goteborgTariffFixture(2026, 'DYNAMIC'))).toEqual([]);
  });

  it('keeps the schedule identity stable across known transitions', () => {
    const calendar = schedule();
    const identity = calendar.fingerprint;
    calendar.at(ms('2026-12-07T19:00:00+01:00'));
    calendar.at(ms('2026-12-07T21:00:00+01:00'));
    expect(calendar.fingerprint).toBe(identity);
    expect(schedule().fingerprint).toBe(identity);
  });
});

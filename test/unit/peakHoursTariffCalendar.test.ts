import { describe, expect, it } from 'vitest';
import {
  PeakHoursTariffSchedule, parsePeakHoursTariffCatalogue, selectablePeakHoursTariffNames,
  projectPeakHoursTariffCache,
} from '../../lib/power/peakHoursTariffCalendar';
import {
  GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME, goteborgTariffFixture,
} from '../helpers/goteborgTariffFixture';
import {
  BORAS_TEST_COMPANY_ORG_NO, BORAS_TEST_TARIFF_NAME, borasTariffFixture,
  HEM_TEST_COMPANY_ORG_NO, HEM_TEST_TARIFF_NAME, hemTariffFixture,
} from '../helpers/peakHoursTariffFixture';

const ms = Date.parse;
const makeSchedule = (raw: unknown, companyOrgNo: string, tariffName: string) => (
  new PeakHoursTariffSchedule(
    parsePeakHoursTariffCatalogue(raw, companyOrgNo),
    { kind: 'peakHours', companyOrgNo, tariffName, peakLimitKw: 3 },
    9,
  )
);
const goteborgSchedule = (raw: unknown = goteborgTariffFixture(), tariffName = GOTEBORG_TEST_TARIFF_NAME) => (
  makeSchedule(raw, GOTEBORG_TEST_COMPANY_ORG_NO, tariffName)
);
const hemSchedule = () => makeSchedule(hemTariffFixture(), HEM_TEST_COMPANY_ORG_NO, HEM_TEST_TARIFF_NAME);
const borasSchedule = () => (
  makeSchedule(borasTariffFixture(), BORAS_TEST_COMPANY_ORG_NO, BORAS_TEST_TARIFF_NAME)
);

describe('Göteborg tariff calendar (Swedish local time)', () => {
  it.each([
    ['2026-12-07T06:59:59+01:00', 9],
    ['2026-12-07T07:00:00+01:00', 3],
    ['2026-12-07T19:59:59+01:00', 3],
    ['2026-12-07T20:00:00+01:00', 9],
    ['2026-12-12T12:00:00+01:00', 9],
    ['2026-12-24T12:00:00+01:00', 9],
    ['2026-03-30T06:59:59+02:00', 9],
    ['2026-03-30T07:00:00+02:00', 3],
    ['2026-03-30T19:59:59+02:00', 3],
    ['2026-03-30T20:00:00+02:00', 9],
    ['2026-04-01T12:00:00+02:00', 9],
    ['2026-11-02T12:00:00+01:00', 3],
    ['2027-01-01T00:00:00+01:00', 3],
    ['2027-01-02T12:00:00+01:00', 3],
  ])('resolves %s to %s kW', (date, limitKw) => {
    expect(goteborgSchedule().at(ms(date))).toBe(limitKw);
  });

  it('keeps 07:00–20:00 local on a weekday after the 2027 spring DST transition', () => {
    // 29 March is Easter Monday. Use Tuesday with a synthetic 2027 calendar.
    const calendar = goteborgSchedule(goteborgTariffFixture(2027));
    expect(calendar.at(ms('2027-03-30T06:59:59+02:00'))).toBe(9);
    expect(calendar.at(ms('2027-03-30T07:00:00+02:00'))).toBe(3);
    expect(calendar.at(ms('2027-03-30T19:59:59+02:00'))).toBe(3);
    expect(calendar.at(ms('2027-03-30T20:00:00+02:00'))).toBe(9);
    expect(calendar.transitions(ms('2027-03-30T00:00:00+02:00'), ms('2027-03-31T00:00:00+02:00')))
      .toEqual([ms('2027-03-30T05:00:00Z'), ms('2027-03-30T18:00:00Z')]);
  });

  it('does not infer a numeric cap from the tariff name', () => {
    const name = 'Synthetic 6 kW tariff';
    expect(goteborgSchedule(goteborgTariffFixture(2026, name), name)
      .at(ms('2026-12-07T20:00:00+01:00'))).toBe(9);
  });

  it('lists every strict interior transition across multiple days', () => {
    expect(goteborgSchedule().transitions(
      ms('2026-12-07T18:00:00+01:00'), ms('2026-12-09T20:00:00+01:00'),
    )).toEqual([
      ms('2026-12-07T20:00:00+01:00'),
      ms('2026-12-08T07:00:00+01:00'),
      ms('2026-12-08T20:00:00+01:00'),
      ms('2026-12-09T07:00:00+01:00'),
    ]);
  });

  it('describes the season, weekdays, exceptions and local time', () => {
    expect(goteborgSchedule().peakHoursDescription(ms('2026-07-01T12:00:00+02:00')))
      .toBe('07:00–20:00 weekdays, Nov–Mar (Swedish local time; except published holidays)');
  });

  it('does not label arbitrary explicit exclusions as public holidays', () => {
    const fixture = goteborgTariffFixture();
    fixture.calendarPatterns.push({
      reference: 'maintenance-exemptions', frequency: 'P1Y', days: [], dates: ['2026-12-08'],
    });
    for (const component of fixture.tariffs[0].powerPrice.components) {
      if (component.price.priceExVat <= 0) continue;
      component.recurringPeriods[0].activePeriods[0].calendarPatternReferences.exclude.push('maintenance-exemptions');
    }
    const calendar = goteborgSchedule(fixture);
    expect(calendar.at(ms('2026-12-08T12:00:00+01:00'))).toBe(9);
    expect(calendar.peakHoursDescription(ms('2026-12-07T12:00:00+01:00')))
      .toContain('except published exclusions');
  });
});

describe('local Swedish clock provider calendars', () => {
  it.each([
    ['2026-03-30T06:59:59+02:00', 9],
    ['2026-03-30T07:00:00+02:00', 3],
    ['2026-03-30T21:59:59+02:00', 3],
    ['2026-03-30T22:00:00+02:00', 9],
    ['2026-12-24T12:00:00+01:00', 9],
    ['2026-07-01T12:00:00+02:00', 9],
  ])('HEM positive-only windows: %s is %s kW', (date, limitKw) => {
    expect(hemSchedule().at(ms(date))).toBe(limitKw);
  });

  it.each([
    ['2026-03-30T06:59:59+02:00', 9],
    ['2026-03-30T07:00:00+02:00', 3],
    ['2026-03-30T17:59:59+02:00', 3],
    ['2026-03-30T18:00:00+02:00', 9],
    ['2026-12-24T12:00:00+01:00', 9],
    ['2026-12-12T12:00:00+01:00', 9],
    ['2026-07-01T12:00:00+02:00', 9],
  ])('Borås windowed extra charge: %s is %s kW', (date, limitKw) => {
    expect(borasSchedule().at(ms(date))).toBe(limitKw);
  });

  it('describes HEM and Borås peak hours rather than treating baseline fees as peak hours', () => {
    const now = ms('2026-11-10T12:00:00+01:00');
    expect(hemSchedule().peakHoursDescription(now))
      .toBe('07:00–22:00 weekdays, Nov–Mar (Swedish local time; except published holidays)');
    expect(borasSchedule().peakHoursDescription(now))
      .toBe('07:00–18:00 weekdays, Nov–Mar (Swedish local time; except published holidays)');
  });

  it('splits local-time transitions across the DST boundary', () => {
    expect(borasSchedule().transitions(
      ms('2026-03-27T17:00:00+01:00'), ms('2026-03-30T19:00:00+02:00'),
    )).toEqual([
      ms('2026-03-27T18:00:00+01:00'),
      ms('2026-03-30T07:00:00+02:00'),
      ms('2026-03-30T18:00:00+02:00'),
    ]);
  });

  it('unions overlapping positive non-full-day windows regardless of zero-charge windows', () => {
    const base = goteborgTariffFixture();
    const component = base.tariffs[0].powerPrice.components[3];
    const extra = {
      ...component,
      recurringPeriods: [{
        ...component.recurringPeriods[0],
        activePeriods: [{
          ...component.recurringPeriods[0].activePeriods[0],
          fromIncluding: '18:00:00', toExcluding: '22:00:00',
        }],
      }],
    };
    base.tariffs[0].powerPrice.components.push(extra);
    const schedule = goteborgSchedule(base);
    expect(schedule.at(ms('2026-12-07T20:30:00+01:00'))).toBe(3);
    expect(schedule.at(ms('2026-12-07T22:00:00+01:00'))).toBe(9);
  });
});

describe('validated tariff name, coverage and selection', () => {
  it('reports expiry and conservatively applies the lower target immediately at expiry', () => {
    const calendar = goteborgSchedule();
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
    for (const invalid of [fixture, { ...goteborgTariffFixture(), calendarPatterns: fixture.calendarPatterns.slice(0, 2) }]) {
      const calendar = goteborgSchedule(invalid);
      expect(calendar.at(ms('2026-12-07T22:00:00+01:00'))).toBe(3);
      expect(calendar.coverage(ms('2026-12-07T22:00:00+01:00'))).toEqual({ kind: 'uncovered' });
    }
  });

  it('accepts an omitted unit for an explicit hourly static peak, not a contradictory unit', () => {
    const fixture = goteborgTariffFixture();
    const omittedUnit = {
      ...fixture,
      tariffs: fixture.tariffs.map((tariff) => ({
        ...tariff,
        powerPrice: {
          components: tariff.powerPrice.components.map(({ unit: _unit, ...component }) => component),
        },
      })),
    };
    const offPeak = ms('2026-12-07T22:00:00+01:00');
    const peak = ms('2026-12-07T12:00:00+01:00');
    expect(goteborgSchedule(omittedUnit).at(offPeak)).toBe(9);
    expect(goteborgSchedule(omittedUnit).at(peak)).toBe(3);
    fixture.tariffs[0].powerPrice.components[0].unit = 'kWh';
    expect(goteborgSchedule(fixture).coverage(offPeak)).toEqual({ kind: 'uncovered' });
  });

  it('honours tariff validity even when a component extends beyond it', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs[0].validPeriod.fromIncluding = '2026-12-07';
    const calendar = goteborgSchedule(fixture);
    expect(calendar.at(ms('2026-12-06T22:00:00+01:00'))).toBe(3);
    expect(calendar.at(ms('2026-12-07T06:00:00+01:00'))).toBe(9);
  });

  it('supports multi-year valid tariffs but refuses unbounded version dates', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs[0].validPeriod.toExcluding = '2031-01-01';
    const valid = goteborgSchedule(fixture);
    expect(valid.coverage(ms('2026-12-07T22:00:00+01:00'))).toEqual({
      kind: 'covered', endsAtMs: ms('2031-01-01T00:00:00+01:00'),
    });
    fixture.tariffs[0].validPeriod.toExcluding = '9999-01-01';
    const unsupported = goteborgSchedule(fixture);
    const now = ms('2026-12-07T22:00:00+01:00');
    expect(unsupported.at(now)).toBe(3);
    expect(unsupported.nextTransition(now)).toBeNull();
    expect(unsupported.coverage(now)).toEqual({ kind: 'uncovered' });
  });

  it('does not list dynamic or flat-only tariffs as selectable windowed tariffs', () => {
    const fixture = goteborgTariffFixture();
    const original = fixture.tariffs[0];
    const dynamic = {
      ...original, name: 'Synthetic dynamic tariff',
      powerPrice: { components: [{ ...original.powerPrice.components[0], type: 'dynamic' }] },
    };
    const flat = {
      ...original, name: 'Synthetic flat tariff',
      powerPrice: { components: [original.powerPrice.components[1]] },
    };
    fixture.tariffs.push(dynamic, flat);
    const versions = parsePeakHoursTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
  });

  it('does not offer names whose only qualifying versions have expired', () => {
    const versions = parsePeakHoursTariffCatalogue(goteborgTariffFixture(), GOTEBORG_TEST_COMPANY_ORG_NO);
    const beforeExpiry = ms('2026-12-31T23:59:59+01:00');
    const expiry = ms('2027-01-01T00:00:00+01:00');
    expect(selectablePeakHoursTariffNames(versions, beforeExpiry)).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    expect(selectablePeakHoursTariffNames(versions, expiry)).toEqual([]);
  });

  it('hides a continuous positive day/night partition but retains selectable holidays', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const positive = tariff.powerPrice.components[0];
    fixture.calendarPatterns.push({ reference: 'all', frequency: 'P1W', days: [1, 2, 3, 4, 5, 6, 7], dates: [] });
    tariff.powerPrice.components = [{
      ...positive,
      validPeriod: tariff.validPeriod,
      recurringPeriods: [{
        reference: 'main', frequency: 'P1D',
        activePeriods: [
          { fromIncluding: '00:00:00', toExcluding: '06:00:00', calendarPatternReferences: { include: ['all'], exclude: [] } },
          { fromIncluding: '06:00:00', toExcluding: '23:00:00', calendarPatternReferences: { include: ['all'], exclude: [] } },
          { fromIncluding: '23:00:00', toExcluding: '00:00:00', calendarPatternReferences: { include: ['all'], exclude: [] } },
        ],
      }],
    }];
    const now = ms('2026-12-07T12:00:00+01:00');
    const versions = parsePeakHoursTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([]);
    const continuous = goteborgSchedule(fixture);
    expect(continuous.nextTransition(now)).toBeNull();
    expect(continuous.peakHoursDescription(now)).toBe('Peak hours apply throughout the published calendar.');
    // A dated exemption gives a real ordinary window and prevents the proof.
    for (const period of tariff.powerPrice.components[0].recurringPeriods[0].activePeriods) {
      period.calendarPatternReferences.exclude.push('holidays');
    }
    const withHoliday = parsePeakHoursTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(withHoliday, now)).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    const calendar = goteborgSchedule(fixture);
    expect(calendar.at(ms('2026-12-24T12:00:00+01:00'))).toBe(9);
    expect(calendar.peakHoursDescription(now)).toContain('06:00–23:00');
  });

  it('does not offer a version when its remaining component spans are all-hour', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const positive = tariff.powerPrice.components[0];
    tariff.powerPrice.components = [
      positive,
      {
        ...positive,
        validPeriod: { fromIncluding: '2026-04-01', toExcluding: '2027-01-01' },
        recurringPeriods: [{
          reference: 'main', frequency: 'P1D',
          activePeriods: [
            { fromIncluding: '00:00:00', toExcluding: '12:00:00', calendarPatternReferences: { include: [], exclude: [] } },
            { fromIncluding: '12:00:00', toExcluding: '00:00:00', calendarPatternReferences: { include: [], exclude: [] } },
          ],
        }],
      },
    ];
    const versions = parsePeakHoursTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-03-01T00:00:00+01:00')))
      .toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-04-01T00:00:00+01:00'))).toEqual([]);
  });

  it('ignores consumption rows from another company and production rows from the same company', () => {
    const catalogue = goteborgTariffFixture();
    const original = catalogue.tariffs[0];
    catalogue.tariffs.push(
      { ...original, companyOrgNo: BORAS_TEST_COMPANY_ORG_NO, name: 'Other company' },
      { ...original, direction: 'production', name: 'Production' },
    );
    const versions = parsePeakHoursTariffCatalogue(catalogue, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
  });

  it('uses the exact same name across version UUID/product changes and through cache restore', () => {
    const firstYear = goteborgTariffFixture();
    const secondYear = goteborgTariffFixture(2027, GOTEBORG_TEST_TARIFF_NAME, '08:00:00');
    const providerCatalogue = {
      ...firstYear,
      tariffs: [...firstYear.tariffs, { ...secondYear.tariffs[0], product: 'different-code', id: 'new-uuid' }],
    };
    const versions = parsePeakHoursTariffCatalogue(providerCatalogue, GOTEBORG_TEST_COMPANY_ORG_NO);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    const original = goteborgSchedule(providerCatalogue);
    const restored = goteborgSchedule(projectPeakHoursTariffCache(providerCatalogue,
      GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME));
    const future = ms('2027-01-04T07:30:00+01:00');
    expect(restored.at(future)).toBe(9);
    expect(restored.fingerprint).toBe(original.fingerprint);
  });

  it('falls back during overlapping versions for the same tariff name', () => {
    const fixture = goteborgTariffFixture();
    fixture.tariffs.push({
      ...fixture.tariffs[0],
      validPeriod: { fromIncluding: '2026-12-08', toExcluding: '2026-12-09' },
    });
    const calendar = goteborgSchedule(fixture);
    const overlap = ms('2026-12-08T00:00:00+01:00');
    expect(calendar.coverage(overlap - 1)).toEqual({ kind: 'covered', endsAtMs: overlap });
    expect(calendar.coverage(overlap)).toEqual({ kind: 'uncovered' });
    expect(calendar.at(ms('2026-12-08T23:00:00+01:00'))).toBe(3);
    expect(calendar.at(ms('2026-12-09T01:00:00+01:00'))).toBe(9);
  });

  it('keeps the schedule identity stable across known transitions', () => {
    const calendar = goteborgSchedule();
    const identity = calendar.fingerprint;
    calendar.at(ms('2026-12-07T19:00:00+01:00'));
    calendar.at(ms('2026-12-07T21:00:00+01:00'));
    expect(calendar.fingerprint).toBe(identity);
    expect(goteborgSchedule().fingerprint).toBe(identity);
  });
});

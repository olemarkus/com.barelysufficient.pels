import { describe, expect, it, onTestFinished } from 'vitest';
import {
  parseGridTariffCatalogue, selectablePeakHoursTariffNames,
  projectGridTariffCache,
} from '../../lib/tariff/gridTariffCalendar';
import { PeakHoursTariffSchedule } from '../../lib/power/peakHoursTariffCalendar';
import {
  GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME, goteborgTariffFixture,
} from '../helpers/goteborgTariffFixture';
import {
  BORAS_TEST_COMPANY_ORG_NO, BORAS_TEST_TARIFF_NAME, borasTariffFixture,
  HEM_TEST_COMPANY_ORG_NO, HEM_TEST_TARIFF_NAME, hemTariffFixture,
  TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME, TEKNISKA_STANDARD_NAME, tekniskaTariffFixture,
} from '../helpers/peakHoursTariffFixture';
import { captureLogger } from '../utils/loggerCapture';

const ms = Date.parse;
const makeSchedule = (raw: unknown, companyOrgNo: string, tariffName: string) => (
  new PeakHoursTariffSchedule(
    parseGridTariffCatalogue(raw, companyOrgNo, 'fetch'),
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

  it('reports the calendar transitions even when the peak and ordinary targets coincide', () => {
    const schedule = new PeakHoursTariffSchedule(
      parseGridTariffCatalogue(goteborgTariffFixture(), GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch'),
      { kind: 'peakHours', companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO, tariffName: GOTEBORG_TEST_TARIFF_NAME, peakLimitKw: 3 },
      3,
    );
    const before = ms('2026-12-07T06:59:59+01:00');
    const start = ms('2026-12-07T07:00:00+01:00');
    const end = ms('2026-12-07T20:00:00+01:00');
    expect(schedule.nextTransition(before)).toBeNull();
    expect(schedule.readPeakHours(before)).toEqual({ active: false, nextChangeMs: start });
    expect(schedule.readPeakHours(start)).toEqual({ active: true, nextChangeMs: end });
  });

  it('leaves the reading empty outside calendar coverage even while applying the low target', () => {
    const schedule = goteborgSchedule();
    const start = ms('2026-01-01T00:00:00+01:00');
    const end = ms('2027-01-01T00:00:00+01:00');
    expect(schedule.readPeakHours(start - 1)).toEqual({ active: null, nextChangeMs: start });
    expect(schedule.readPeakHours(end - 1)).toEqual({ active: false, nextChangeMs: end });
    expect(schedule.readPeakHours(end)).toEqual({ active: null, nextChangeMs: null });
    expect(schedule.at(end)).toBe(3);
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

  it('adds overlapping peak charges against a zero-price daily minimum', () => {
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

describe('relative daily peak prices', () => {
  it.each([
    ['2026-01-10T05:59:59+01:00', 9],
    ['2026-01-10T06:00:00+01:00', 3],
    ['2026-01-10T22:59:59+01:00', 3],
    ['2026-01-10T23:00:00+01:00', 9],
    ['2026-07-01T05:59:59+02:00', 9],
    ['2026-07-01T06:00:00+02:00', 3],
    ['2026-07-01T22:59:59+02:00', 3],
    ['2026-07-01T23:00:00+02:00', 9],
  ])('Tekniska alternativ: %s uses %s kW', (date, limitKw) => {
    const calendar = makeSchedule(tekniskaTariffFixture(), TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(calendar.at(ms(date))).toBe(limitKw);
  });

  it('offers only Tekniska alternativ and describes its derived daytime peak hours year-round', () => {
    const fixture = tekniskaTariffFixture();
    const now = ms('2026-07-01T12:00:00+02:00');
    const versions = parseGridTariffCatalogue(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([TEKNISKA_ALTERNATIV_NAME]);
    const alternativ = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(alternativ.peakHoursDescription(now)).toBe('06:00–23:00 daily (Swedish local time)');
    expect(alternativ.transitions(ms('2026-06-30T22:00:00+02:00'), ms('2026-07-02T01:00:00+02:00')))
      .toEqual([
        ms('2026-06-30T23:00:00+02:00'),
        ms('2026-07-01T06:00:00+02:00'),
        ms('2026-07-01T23:00:00+02:00'),
      ]);
    const standard = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_STANDARD_NAME);
    expect(standard.at(ms('2026-01-10T12:00:00+01:00'))).toBe(9);
    expect(standard.at(now)).toBe(9);
    expect(standard.peakHoursDescription(now)).toBe('No peak hours in the published version.');
    expect(standard.transitions(ms('2026-03-31T22:00:00+02:00'), ms('2026-04-01T03:00:00+02:00')))
      .toEqual([]);
  });

  it('keeps Borås selectable with the daytime surcharge added to its all-day base', () => {
    const fixture = borasTariffFixture();
    const versions = parseGridTariffCatalogue(fixture, BORAS_TEST_COMPANY_ORG_NO, 'fetch');
    const now = ms('2026-12-07T12:00:00+01:00');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([BORAS_TEST_TARIFF_NAME]);
    const schedule = borasSchedule();
    expect(schedule.at(ms('2026-12-07T06:59:59+01:00'))).toBe(9);
    expect(schedule.at(ms('2026-12-07T07:00:00+01:00'))).toBe(3);
    expect(schedule.at(ms('2026-12-07T18:00:00+01:00'))).toBe(9);
  });

  it('compares the sum of all active components, including different totals on an all-priced day', () => {
    const fixture = tekniskaTariffFixture();
    const tariff = fixture.tariffs[0];
    const [day, night] = tariff.powerPrice.components;
    // Day is 1 + 2, night is 2; no individual daytime component exceeds the night price.
    tariff.powerPrice.components = [
      { ...day, validPeriod: tariff.validPeriod, price: { currency: 'SEK', priceExVat: 1 } },
      { ...day, validPeriod: tariff.validPeriod, price: { currency: 'SEK', priceExVat: 2 } },
      { ...night, validPeriod: tariff.validPeriod, price: { currency: 'SEK', priceExVat: 2 } },
    ];
    const schedule = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(schedule.at(ms('2026-03-30T07:00:00+02:00'))).toBe(3);
    expect(schedule.at(ms('2026-03-30T23:00:00+02:00'))).toBe(9);
    // The split daytime charges now equal the night price; every hour is ordinary.
    tariff.powerPrice.components[0].price.priceExVat = 0.1;
    tariff.powerPrice.components[1].price.priceExVat = 0.2;
    tariff.powerPrice.components[2].price.priceExVat = 0.3;
    // Multiple matching windows of one component still contribute that component only once.
    tariff.powerPrice.components[0].recurringPeriods = [{
      reference: 'day', frequency: 'P1D',
      activePeriods: [
        { fromIncluding: '06:00:00', toExcluding: '23:00:00', calendarPatternReferences: { include: [], exclude: [] } },
        { fromIncluding: '10:00:00', toExcluding: '12:00:00', calendarPatternReferences: { include: [], exclude: [] } },
      ],
    }];
    const equal = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(equal.at(ms('2026-03-30T07:00:00+02:00'))).toBe(9);
    expect(equal.at(ms('2026-03-30T11:00:00+02:00'))).toBe(9);
    expect(equal.at(ms('2026-03-30T23:00:00+02:00'))).toBe(9);
    expect(equal.peakHoursDescription(ms('2026-03-30T07:00:00+02:00')))
      .toBe('No peak hours in the published version.');
  });

  it('uses the actual hours of the short spring DST day to establish its cheapest price', () => {
    const fixture = tekniskaTariffFixture();
    const tariff = fixture.tariffs[0];
    const [day] = tariff.powerPrice.components;
    tariff.powerPrice.components = [{
      ...day,
      validPeriod: tariff.validPeriod,
      recurringPeriods: [{
        reference: 'main', frequency: 'P1D',
        activePeriods: [
          { fromIncluding: '00:00:00', toExcluding: '02:00:00', calendarPatternReferences: { include: [], exclude: [] } },
          { fromIncluding: '03:00:00', toExcluding: '00:00:00', calendarPatternReferences: { include: [], exclude: [] } },
        ],
      }],
    }];
    const schedule = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(schedule.at(ms('2026-03-28T12:00:00+01:00'))).toBe(3);
    expect(schedule.at(ms('2026-03-28T02:00:00+01:00'))).toBe(9);
    expect(schedule.at(ms('2026-03-29T00:00:00+01:00'))).toBe(9);
    expect(schedule.at(ms('2026-03-29T12:00:00+02:00'))).toBe(9);
    expect(schedule.at(ms('2026-03-30T12:00:00+02:00'))).toBe(3);
    expect(schedule.at(ms('2026-10-25T02:00:00+02:00'))).toBe(9);
    expect(schedule.at(ms('2026-10-25T02:00:00+01:00'))).toBe(9);
    expect(schedule.transitions(ms('2026-03-28T23:00:00+01:00'), ms('2026-03-30T01:00:00+02:00')))
      .toEqual([ms('2026-03-29T00:00:00+01:00'), ms('2026-03-30T00:00:00+02:00')]);
    expect(schedule.transitions(ms('2026-10-25T00:00:00+02:00'), ms('2026-10-26T00:00:00+01:00')))
      .toEqual([ms('2026-10-25T02:00:00+02:00'), ms('2026-10-25T03:00:00+01:00')]);
  });

  it('does not offer a tariff whose only priced peak hour is absent on the short DST day', () => {
    const fixture = tekniskaTariffFixture();
    const tariff = fixture.tariffs[0];
    const validity = { fromIncluding: '2026-03-29', toExcluding: '2026-03-30' };
    tariff.validPeriod = validity;
    tariff.powerPrice.components = [{
      ...tariff.powerPrice.components[0],
      validPeriod: validity,
      recurringPeriods: [{
        reference: 'main', frequency: 'P1D',
        activePeriods: [{
          fromIncluding: '02:00:00', toExcluding: '03:00:00',
          calendarPatternReferences: { include: [], exclude: [] },
        }],
      }],
    }];
    const now = ms('2026-03-29T00:00:00+01:00');
    const versions = parseGridTariffCatalogue(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([]);
    const schedule = makeSchedule(fixture, TEKNISKA_TEST_COMPANY_ORG_NO, TEKNISKA_ALTERNATIV_NAME);
    expect(schedule.at(now)).toBe(9);
    expect(schedule.peakHoursDescription(now)).toBe('No peak hours in the published version.');
  });

  it('offers a tariff with only one published peak date and finds its transition across quiet months', () => {
    const fixture = goteborgTariffFixture();
    fixture.calendarPatterns.push({
      reference: 'special', frequency: 'P1Y', days: [], dates: ['2026-12-08'],
    });
    const tariff = fixture.tariffs[0];
    const component = tariff.powerPrice.components[0];
    tariff.powerPrice.components = [{
      ...component, validPeriod: tariff.validPeriod,
      recurringPeriods: [{
        reference: 'main', frequency: 'P1D', activePeriods: [{
          fromIncluding: '07:00:00', toExcluding: '20:00:00',
          calendarPatternReferences: { include: ['special'], exclude: [] },
        }],
      }],
    }];
    const now = ms('2026-01-01T00:00:00+01:00');
    const versions = parseGridTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-09T00:00:00+01:00'))).toEqual([]);
    const calendar = goteborgSchedule(fixture);
    expect(calendar.nextTransition(now)).toEqual({ atMs: ms('2026-12-08T07:00:00+01:00'), limitKw: 3 });
    expect(calendar.peakHoursDescription(now)).toBe('07:00–20:00 on published dates (Swedish local time)');
    expect(calendar.at(ms('2026-12-08T12:00:00+01:00'))).toBe(3);
    expect(calendar.at(ms('2026-12-09T12:00:00+01:00'))).toBe(9);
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
    const versions = parseGridTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
  });

  it('does not offer names whose only qualifying versions have expired', () => {
    const versions = parseGridTariffCatalogue(goteborgTariffFixture(), GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    const beforeExpiry = ms('2026-12-31T23:59:59+01:00');
    const expiry = ms('2027-01-01T00:00:00+01:00');
    expect(selectablePeakHoursTariffNames(versions, beforeExpiry)).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    expect(selectablePeakHoursTariffNames(versions, expiry)).toEqual([]);
  });

  it('hides a uniformly priced day/night partition even when some whole days are exempt', () => {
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
    const versions = parseGridTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([]);
    const continuous = goteborgSchedule(fixture);
    expect(continuous.at(now)).toBe(9);
    expect(continuous.nextTransition(now)).toEqual({ atMs: ms('2027-01-01T00:00:00+01:00'), limitKw: 3 });
    expect(continuous.peakHoursDescription(now)).toBe('No peak hours in the published version.');
    // Exempting an entire date changes the daily price, but creates no relative peak hours.
    for (const period of tariff.powerPrice.components[0].recurringPeriods[0].activePeriods) {
      period.calendarPatternReferences.exclude.push('holidays');
    }
    const withHoliday = parseGridTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(withHoliday, now)).toEqual([]);
    const calendar = goteborgSchedule(fixture);
    expect(calendar.at(ms('2026-12-24T12:00:00+01:00'))).toBe(9);
    expect(calendar.peakHoursDescription(now)).toBe('No peak hours in the published version.');
  });

  it('does not offer a version when its remaining component spans have constant daily prices', () => {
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
    const versions = parseGridTariffCatalogue(fixture, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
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
    const versions = parseGridTariffCatalogue(catalogue, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
  });

  it('uses the exact same name across version UUID/product changes and through cache restore', () => {
    const firstYear = goteborgTariffFixture();
    const secondYear = goteborgTariffFixture(2027, GOTEBORG_TEST_TARIFF_NAME, '08:00:00');
    const providerCatalogue = {
      ...firstYear,
      tariffs: [...firstYear.tariffs, { ...secondYear.tariffs[0], product: 'different-code', id: 'new-uuid' }],
    };
    const versions = parseGridTariffCatalogue(providerCatalogue, GOTEBORG_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, ms('2026-12-07T12:00:00+01:00'))).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    const original = goteborgSchedule(providerCatalogue);
    const restored = goteborgSchedule(projectGridTariffCache(providerCatalogue,
      GOTEBORG_TEST_COMPANY_ORG_NO, [GOTEBORG_TEST_TARIFF_NAME]));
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


describe('graceful provider catalogue admission', () => {
  const orgNo = GOTEBORG_TEST_COMPANY_ORG_NO;
  const now = ms('2026-12-07T19:00:00+01:00');

  it('skips malformed rows and patterns, preserves valid versions, and projects the same calendar for restore', () => {
    const capture = captureLogger('info');
    onTestFinished(() => capture.restore());
    const fixture = goteborgTariffFixture();
    const original = fixture.tariffs[0];
    const raw = {
      calendarPatterns: [
        ...fixture.calendarPatterns,
        null,
        { reference: 'unused', frequency: 'P1W', days: [0] },
      ],
      tariffs: [
        null, [], { companyOrgNo: orgNo },
        { ...original, validPeriod: { fromIncluding: 'invalid', toExcluding: '2027-01-01' } },
        { companyOrgNo: BORAS_TEST_COMPANY_ORG_NO }, // unrelated company row
        original,
        { ...original, name: 'Unsupported but dated', powerPrice: null },
      ],
    };
    const versions = parseGridTariffCatalogue(raw, orgNo, 'fetch');
    expect(versions).toHaveLength(2);
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([GOTEBORG_TEST_TARIFF_NAME]);
    expect(versions.find((version) => version.tariffName === 'Unsupported but dated')).toMatchObject({
      power: { state: 'unsupported' }, fromMs: ms('2026-01-01T00:00:00+01:00'), toMs: ms('2027-01-01T00:00:00+01:00'),
    });
    expect(capture.findEvents('peak_hours_catalogue_rows_skipped')).toEqual([
      expect.objectContaining({
        companyOrgNo: orgNo, skippedRows: 4, skippedPatterns: 2, ambiguousPatterns: 0,
        unsupportedVersions: 1, droppedNames: 0,
      }),
    ]);
    const projected = projectGridTariffCache(raw, orgNo);
    expect(projected.tariffs).toHaveLength(2);
    expect(parseGridTariffCatalogue(projected, orgNo, 'restore')).toEqual(versions);
    expect(capture.findEvents('peak_hours_catalogue_rows_skipped')).toHaveLength(1);
  });

  it('quarantines an ambiguous reference even after a third copy and withholds overlapping unsupported coverage', () => {
    const fixture = goteborgTariffFixture();
    const overlap = goteborgTariffFixture();
    overlap.tariffs[0].validPeriod = { fromIncluding: '2026-12-08', toExcluding: '2026-12-09' };
    overlap.tariffs[0].powerPrice.components[3].recurringPeriods[0].activePeriods[0]
      .calendarPatternReferences.include = ['ambiguous'];
    const invalid = goteborgTariffFixture(2026, 'Broken pattern reference');
    invalid.tariffs[0].powerPrice.components[3].recurringPeriods[0].activePeriods[0]
      .calendarPatternReferences.include = ['broken'];
    const capture = captureLogger('info');
    onTestFinished(() => capture.restore());
    const raw = {
      calendarPatterns: [
        ...fixture.calendarPatterns,
        { reference: 'ambiguous', frequency: 'P1W', days: [1] },
        { reference: 'ambiguous', frequency: 'P1W', days: [2] },
        { reference: 'ambiguous', frequency: 'P1W', days: [3] },
        { reference: 'broken', frequency: 'invalid' },
      ],
      tariffs: [...fixture.tariffs, ...overlap.tariffs, ...invalid.tariffs],
    };
    const calendar = goteborgSchedule(raw);
    expect(calendar.at(ms('2026-12-07T23:00:00+01:00'))).toBe(9);
    expect(calendar.coverage(ms('2026-12-08T23:00:00+01:00'))).toEqual({ kind: 'uncovered' });
    expect(calendar.at(ms('2026-12-08T23:00:00+01:00'))).toBe(3);
    expect(calendar.at(ms('2026-12-09T06:00:00+01:00'))).toBe(9);
    expect(capture.findEvent('peak_hours_catalogue_rows_skipped')).toMatchObject({
      ambiguousPatterns: 1, skippedPatterns: 1, unsupportedVersions: 2,
    });
  });

  it('drops only an over-limit name rather than selecting an arbitrary subset of its versions', () => {
    const capture = captureLogger('info');
    onTestFinished(() => capture.restore());
    const fixture = goteborgTariffFixture();
    const sibling = goteborgTariffFixture(2026, 'Sibling');
    const raw = {
      ...fixture,
      tariffs: [...Array.from({ length: 17 }, () => fixture.tariffs[0]), ...sibling.tariffs],
    };
    const versions = parseGridTariffCatalogue(raw, orgNo, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual(['Sibling']);
    expect(capture.findEvent('peak_hours_catalogue_rows_skipped')).toMatchObject({ droppedNames: 1 });
    const projected = projectGridTariffCache(raw, orgNo, [GOTEBORG_TEST_TARIFF_NAME]);
    expect(projected.tariffs).toEqual([]);
    expect(parseGridTariffCatalogue(projected, orgNo, 'restore')).toEqual([]);
  });

  it('accepts an omitted calendar pattern list and genuine empty or shared-company catalogue results', () => {
    const { tariffs } = tekniskaTariffFixture();
    const versions = parseGridTariffCatalogue({ tariffs }, TEKNISKA_TEST_COMPANY_ORG_NO, 'fetch');
    expect(selectablePeakHoursTariffNames(versions, now)).toEqual([TEKNISKA_ALTERNATIV_NAME]);
    expect(parseGridTariffCatalogue({ tariffs: [] }, orgNo, 'fetch')).toEqual([]);
    expect(parseGridTariffCatalogue({ tariffs: [{ companyOrgNo: BORAS_TEST_COMPANY_ORG_NO }] }, orgNo, 'fetch')).toEqual([]);
    expect(parseGridTariffCatalogue({ tariffs: [{ companyOrgNo: orgNo, direction: 'production' }] }, orgNo, 'fetch'))
      .toEqual([]);
  });

  it.each([
    { raw: null }, { raw: [] }, { raw: {} }, { raw: { tariffs: {} } },
    { raw: { tariffs: [], calendarPatterns: null } }, { raw: { tariffs: [null, 1, {}] } },
    { raw: { tariffs: [{ companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO }] } },
  ])('rejects an unreadable catalogue or fully malformed body: $raw', ({ raw }) => {
    expect(() => parseGridTariffCatalogue(raw, orgNo, 'fetch')).toThrow();
  });
});

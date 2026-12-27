import { describe, expect, it } from 'vitest';
import { parseGridTariffCatalogue, selectableGridTariffs } from '../../lib/tariff/gridTariffCalendar';
import { readEnergyRate } from '../../lib/tariff/gridTariffEnergyRates';
import { goteborgTariffFixture, GOTEBORG_TEST_COMPANY_ORG_NO as ORG, GOTEBORG_TEST_TARIFF_NAME as NAME } from '../helpers/goteborgTariffFixture';

const ms = Date.parse;
const at = (raw: unknown, start: string, end: string) => readEnergyRate(parseGridTariffCatalogue(raw, ORG), ms(start), ms(end));
const start = '2026-12-07T07:00:00+01:00';
const end = '2026-12-07T08:00:00+01:00';

describe('Swedish per-kWh catalogue rates', () => {
  it('adds separately validated ex-VAT and inc-VAT rates', () => {
    const result = at(goteborgTariffFixture(), start, end);
    expect(result?.fixedPriceExVat).toBeCloseTo(0.6);
    expect(result?.fixedPriceIncVat).toBeCloseTo(0.75);
  });

  it('distinguishes explicit zero from an absent or unsupported energy facet', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const { energyPrice: _energyPrice, ...withoutEnergy } = tariff;
    expect(at({ ...fixture, tariffs: [withoutEnergy] }, start, end)).toBeUndefined();
    expect(at({ ...fixture, tariffs: [{ ...tariff, energyPrice: { components: [] } }] }, start, end))
      .toEqual({ fixedPriceExVat: 0, fixedPriceIncVat: 0, spotMultiplier: 0 });
    tariff.energyPrice.components[0].price.priceIncVat = NaN;
    const versions = parseGridTariffCatalogue(fixture, ORG);
    expect(versions[0].power.state).toBe('supported');
    expect(readEnergyRate(versions, ms(start), ms(end))).toBeUndefined();
    expect(selectableGridTariffs(versions, ms(start))).toEqual([]);
  });

  it('inherits the section unit for fixed and percentage charges during their active periods', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const [{ unit: _unit, ...base }] = tariff.energyPrice.components;
    const spot = {
      type: 'spot', price: {}, validPeriod: base.validPeriod,
      spotPriceSettings: { multiplier: -0.05, currency: 'SEK' },
      recurringPeriods: [{ reference: 'day', frequency: 'P1D', activePeriods: [{
        fromIncluding: '07:15:00', toExcluding: '08:00:00', calendarPatternReferences: {},
      }] }],
    };
    const raw = { ...fixture, tariffs: [{ ...tariff, energyPrice: { unit: 'kWh', components: [base, spot] } }] };
    const versions = parseGridTariffCatalogue(raw, ORG);
    expect(selectableGridTariffs(versions, ms(start))).toEqual([{ tariffName: NAME, hasPeakHours: true }]);
    expect(readEnergyRate(versions, ms(start), ms(end))).toBeUndefined();
    expect(readEnergyRate(versions, ms(start), ms('2026-12-07T07:15:00+01:00')))
      .toEqual({ fixedPriceExVat: 0.2, fixedPriceIncVat: 0.25, spotMultiplier: 0 });
    expect(readEnergyRate(versions, ms('2026-12-07T07:15:00+01:00'), ms(end)))
      .toEqual({ fixedPriceExVat: 0.2, fixedPriceIncVat: 0.25, spotMultiplier: -0.05 });

    const wrongUnit = { ...raw, tariffs: [{ ...tariff, energyPrice: {
      unit: 'kWh', components: [{ ...base, unit: 'kW' }, spot],
    } }] };
    expect(at(wrongUnit, '2026-12-07T07:15:00+01:00', end)).toBeUndefined();
  });

  it('offers long-dated energy tariffs and orders explicit household connections first', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const tariffs = [
      { ...tariff, name: 'A standard', description: 'Connection above 63 A',
        validPeriod: { ...tariff.validPeriod, toExcluding: '2199-12-31' } },
      { ...tariff, name: 'B 35 A', description: 'Högspänning 10 kV' },
      { ...tariff, name: 'Z standard', description: 'Konsumtionsabonnemang 16–63 A' },
      { ...tariff, name: 'Y Lägenhet', description: null },
      { ...tariff, name: 'C standard', description: 'Konsumtionsabonnemang 63–200 A' },
    ];
    const options = selectableGridTariffs(parseGridTariffCatalogue({ ...fixture, tariffs }, ORG), ms(start));
    expect(options.map((option) => option.tariffName)).toEqual([
      'Y Lägenhet', 'Z standard', 'A standard', 'B 35 A', 'C standard',
    ]);
  });

  it('offers an energy-only tariff without peak-hours eligibility', () => {
    const fixture = goteborgTariffFixture();
    const { powerPrice: _powerPrice, ...tariff } = fixture.tariffs[0];
    const versions = parseGridTariffCatalogue({ ...fixture, tariffs: [tariff] }, ORG);
    expect(selectableGridTariffs(versions, ms(start))).toEqual([{ tariffName: NAME, hasPeakHours: false }]);
    expect(readEnergyRate(versions, ms(start), ms(end))?.fixedPriceIncVat).toBeCloseTo(0.75);
  });

  it('honours quarter-hour recurring windows and refuses to invent an interval average', () => {
    const fixture = goteborgTariffFixture();
    const tariff = fixture.tariffs[0];
    const [base, windowed] = tariff.energyPrice.components;
    const raw = { ...fixture, tariffs: [{ ...tariff, energyPrice: { components: [base, {
      ...windowed,
      recurringPeriods: [{ reference: 'day', frequency: 'P1W', activePeriods: [{
        fromIncluding: '07:15:00', toExcluding: '20:00:00',
        calendarPatternReferences: { include: ['weekdays'], exclude: ['holidays'] },
      }] }],
    }] } }] };
    expect(at(raw, start, end)).toBeUndefined();
    expect(at(raw, '2026-12-07T07:15:00+01:00', '2026-12-07T07:30:00+01:00')?.fixedPriceIncVat).toBeCloseTo(0.75);
    expect(at(raw, '2026-12-24T08:00:00+01:00', '2026-12-24T09:00:00+01:00')?.fixedPriceIncVat).toBeCloseTo(0.25);
  });

  it('does not grant a known charge through expiry or overlapping tariff versions', () => {
    const raw = goteborgTariffFixture();
    expect(at(raw, '2026-12-31T23:45:00+01:00', '2027-01-01T00:15:00+01:00')).toBeUndefined();
    expect(at({ ...raw, tariffs: [raw.tariffs[0], goteborgTariffFixture(2026, undefined, '08:00:00').tariffs[0]] }, start, end)).toBeUndefined();
    expect(at(raw, '2026-10-25T02:00:00+02:00', '2026-10-25T03:00:00+01:00')?.fixedPriceIncVat).toBeCloseTo(0.75);
  });
});

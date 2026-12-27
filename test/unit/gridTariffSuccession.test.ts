import { describe, expect, it } from 'vitest';
import { parseGridTariffCatalogue } from '../../lib/tariff/gridTariffCalendar';
import { resolveSelectedTariff } from '../../lib/tariff/gridTariffSuccession';
import { readEnergyRate } from '../../lib/tariff/gridTariffEnergyRates';
import { PeakHoursTariffSchedule } from '../../lib/power/peakHoursTariffCalendar';
import { GOTEBORG_TEST_COMPANY_ORG_NO as ORG, goteborgTariffFixture } from '../helpers/goteborgTariffFixture';

const OLD = 'Timed 10 kW, max 63A';
const NEW = 'Timed 10 kW';
const ENDS = Date.parse('2027-01-01T00:00:00+01:00');
const weekdayNight = Date.parse('2027-01-04T22:00:00+01:00');
const weekdayMorning = Date.parse('2027-01-04T07:30:00+01:00');
const patterns = goteborgTariffFixture().calendarPatterns;

const row = (year: number, name: string, product: string | undefined, startsAt?: string) => ({
  ...goteborgTariffFixture(year, name, startsAt).tariffs[0]!, product,
});
const resolve = (tariffs: unknown[], saved = OLD) => (
  resolveSelectedTariff(parseGridTariffCatalogue({ calendarPatterns: patterns, tariffs }, ORG), saved)
);
const limits = (versions: ReturnType<typeof resolve>['versions'], tariffName = OLD) => {
  const schedule = new PeakHoursTariffSchedule(
    versions, { kind: 'peakHours', companyOrgNo: ORG, tariffName, peakLimitKw: 3 }, 9,
  );
  return { morning: schedule.at(weekdayMorning), night: schedule.at(weekdayNight) };
};

describe('one tariff published twice', () => {
  it('reads identical rows for the same period as one version with both product codes', () => {
    const { versions } = resolve([row(2027, NEW, 'T10V'), row(2027, NEW, 'T10N')], NEW);
    expect(versions.map(({ productCodes }) => productCodes)).toEqual([['T10V', 'T10N']]);
    expect(limits(versions, NEW)).toEqual({ morning: 3, night: 9 });
    expect(readEnergyRate(versions, weekdayNight, weekdayNight + 3_600_000)).toBeDefined();
  });

  it('keeps rows apart that differ, so their overlap applies the lower target', () => {
    const { versions } = resolve([row(2027, NEW, 'T10V'), row(2027, NEW, 'T10N', '08:00:00')], NEW);
    expect(versions).toHaveLength(2);
    expect(limits(versions, NEW)).toEqual({ morning: 3, night: 3 });
  });
});

describe('a renamed tariff', () => {
  it.each([
    ['the same product code', [row(2027, NEW, 'T10')]],
    ['an extended product code', [row(2027, NEW, 'T10V')]],
    ['several identical tariffs', [row(2027, NEW, 'T10V'), row(2027, 'Timed 10 kW, other', 'T10N')]],
    ['the same code ahead of an extended one', [row(2027, 'Other', 'T10V', '08:00:00'), row(2027, NEW, 'T10')]],
  ])('continues through %s', (_label, successors) => {
    const { versions, successor } = resolve([row(2026, OLD, 'T10'), ...successors]);
    expect(successor).toEqual({ tariffName: NEW, fromMs: ENDS });
    expect(limits(versions)).toEqual({ morning: 3, night: 9 });
  });

  it.each([
    ['no product code', undefined, [row(2027, NEW, undefined)]],
    ['an unrelated product code', 'T10', [row(2027, NEW, 'T14')]],
    ['a longer number', 'T1', [row(2027, NEW, 'T10')]],
    ['candidates with different peak hours', 'T10', [row(2027, NEW, 'T10V'), row(2027, 'Other', 'T10N', '08:00:00')]],
    ['a candidate PELS cannot read', 'T10', [{ ...row(2027, NEW, 'T10V'), powerPrice: { components: [{ type: 'dynamic' }] } }]],
    ['a tariff that already ran beside it', 'T10', [row(2026, NEW, 'T10V'), row(2027, NEW, 'T10V')]],
    ['a gap before the next tariff', 'T10', [row(2028, NEW, 'T10')]],
  ])('is not guessed from %s', (_label, product, others) => {
    const { versions, successor } = resolve([row(2026, OLD, product), ...others]);
    expect(successor).toBeUndefined();
    expect(limits(versions)).toEqual({ morning: 3, night: 3 });
  });

  it('is not looked for while the saved name continues', () => {
    const { publishedNames } = resolve([row(2026, OLD, 'T10'), row(2027, OLD, 'T11'), row(2027, NEW, 'T10')]);
    expect(publishedNames).toEqual([OLD]);
  });
});

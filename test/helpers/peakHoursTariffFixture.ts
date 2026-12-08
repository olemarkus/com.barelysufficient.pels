export const HEM_TEST_COMPANY_ORG_NO = '556330-3980';
export const HEM_TEST_TARIFF_NAME = 'Synthetic HEM capacity';
export const BORAS_TEST_COMPANY_ORG_NO = '556527-5582';
export const BORAS_TEST_TARIFF_NAME = 'Synthetic Borås capacity';

const validity = (fromIncluding: string, toExcluding: string) => ({ fromIncluding, toExcluding });

const staticComponent = (from: string, to: string, priceExVat: number) => ({
  type: 'peak', unit: 'kW',
  validPeriod: validity(from, to),
  price: { currency: 'SEK', priceExVat },
  peakIdentificationSettings: { peakDuration: 'PT1H' },
});

const peakWindow = (
  from: string, to: string, end: string, frequency: 'P1D' | 'P1W', reference: string,
) => ({
  ...staticComponent(from, to, 2),
  recurringPeriods: [{
    reference, frequency,
    activePeriods: [{
      fromIncluding: '07:00:00', toExcluding: end,
      calendarPatternReferences: { include: ['weekdays'], exclude: ['holidays'] },
    }],
  }],
});

const calendarPatterns = [
  { reference: 'weekdays', frequency: 'P1W', days: [1, 2, 3, 4, 5] },
  { reference: 'holidays', frequency: 'P1Y', dates: ['2026-12-24', '2026-12-25'] },
];

/** Synthetic HEM shape: calendar records omit their unused arrays, positive-only
 * winter windows, annual informational billing period. */
export const hemTariffFixture = () => ({
  calendarPatterns,
  tariffs: [{
    companyOrgNo: HEM_TEST_COMPANY_ORG_NO, name: HEM_TEST_TARIFF_NAME,
    product: 'synthetic-hem-product', direction: 'consumption', timeZone: 'Europe/Stockholm', billingPeriod: 'P1Y',
    validPeriod: validity('2026-01-01', '2027-01-01'),
    powerPrice: {
      components: [
        peakWindow('2026-01-01', '2026-04-01', '22:00:00', 'P1D', 'main'),
        peakWindow('2026-11-01', '2027-01-01', '22:00:00', 'P1D', 'main'),
      ],
    },
  }],
});

/** Synthetic Borås shape: a positive all-day base with no recurrence,
 * plus a positive overlapping windowed peak using weekly recurrence. */
export const borasTariffFixture = () => ({
  calendarPatterns,
  tariffs: [{
    companyOrgNo: BORAS_TEST_COMPANY_ORG_NO, name: BORAS_TEST_TARIFF_NAME,
    product: 'synthetic-boras-product', direction: 'consumption', timeZone: 'Europe/Stockholm', billingPeriod: 'P1M',
    validPeriod: validity('2026-01-01', '2027-01-01'),
    powerPrice: {
      components: [
        {
          type: 'peak', validPeriod: validity('2026-01-01', '2027-01-01'),
          price: { currency: 'SEK', priceExVat: 1 },
        },
        peakWindow('2026-01-01', '2026-04-01', '18:00:00', 'P1W', 'high'),
        peakWindow('2026-11-01', '2027-01-01', '18:00:00', 'P1W', 'high'),
      ],
    },
  }],
});

export const TEKNISKA_TEST_COMPANY_ORG_NO = '556483-4926';
export const TEKNISKA_ALTERNATIV_NAME = 'Synthetic alternativ';
export const TEKNISKA_STANDARD_NAME = 'Synthetic standard';

/** Synthetic Tekniska shape: seasonal power charges throughout the day, with
 * priced daytime and split overnight periods in the alternative tariff. */
export const tekniskaTariffFixture = () => {
  const seasons = [
    { from: '2026-01-01', to: '2026-04-01', day: 3, night: 1 },
    { from: '2026-04-01', to: '2026-11-01', day: 1.5, night: 0.5 },
    { from: '2026-11-01', to: '2027-01-01', day: 3, night: 1 },
  ];
  const period = (fromIncluding: string, toExcluding: string) => ({
    fromIncluding, toExcluding, calendarPatternReferences: { include: [], exclude: [] },
  });
  const daily = (reference: string, activePeriods: ReturnType<typeof period>[]) => ({
    reference, frequency: 'P1D', activePeriods,
  });
  const identity = {
    companyOrgNo: TEKNISKA_TEST_COMPANY_ORG_NO, direction: 'consumption', timeZone: 'Europe/Stockholm',
    billingPeriod: 'P1M', validPeriod: validity('2026-01-01', '2027-01-01'),
  };
  return {
    calendarPatterns: [],
    tariffs: [
      {
        ...identity, name: TEKNISKA_ALTERNATIV_NAME,
        powerPrice: {
          components: seasons.flatMap(({ from, to, day, night }) => [
            {
              ...staticComponent(from, to, day),
              recurringPeriods: [daily('day', [period('06:00:00', '23:00:00')])],
            },
            {
              ...staticComponent(from, to, night),
              recurringPeriods: [daily('night', [period('00:00:00', '06:00:00'), period('23:00:00', '00:00:00')])],
            },
          ]),
        },
      },
      {
        ...identity, name: TEKNISKA_STANDARD_NAME,
        powerPrice: {
          components: seasons.map(({ from, to, day }) => ({
            ...staticComponent(from, to, day),
            recurringPeriods: [daily('main', [period('00:00:00', '00:00:00')])],
          })),
        },
      },
    ],
  };
};

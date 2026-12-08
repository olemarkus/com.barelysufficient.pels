export const GOTEBORG_TEST_COMPANY_ORG_NO = '556379-2729';
export const GOTEBORG_TEST_TARIFF_NAME = 'Synthetic Göteborg capacity';

/** Synthetic calendar in the public provider's schema. Dates and amounts are test inputs, not a tariff snapshot. */
export const goteborgTariffFixture = (
  year = 2026, tariffName = GOTEBORG_TEST_TARIFF_NAME, startsAt = '07:00:00',
) => {
  const validity = (fromIncluding: string, toExcluding: string) => ({ fromIncluding, toExcluding });
  const window = (fromIncluding: string, toExcluding: string, include: string[], exclude: string[] = []) => ({
    fromIncluding, toExcluding, calendarPatternReferences: { include, exclude },
  });
  const component = (from: string, to: string, chargeable: boolean, activePeriods: ReturnType<typeof window>[]) => ({
    type: 'peak', unit: 'kW',
    validPeriod: validity(from, to),
    price: { currency: 'SEK', priceIncVat: chargeable ? 1.25 : 0, priceExVat: chargeable ? 1 : 0 },
    peakIdentificationSettings: { peakDuration: 'PT1H' },
    recurringPeriods: [{ reference: 'main', frequency: 'P1D', activePeriods }],
  });
  const winter = (from: string, to: string) => [
    component(from, to, true, [window(startsAt, '20:00:00', ['weekdays'], ['holidays'])]),
    component(from, to, false, [
      window('00:00:00', startsAt, ['weekdays'], ['holidays']),
      window('20:00:00', '00:00:00', ['weekdays'], ['holidays']),
      window('00:00:00', '00:00:00', ['weekends', 'holidays']),
    ]),
  ];
  return {
    calendarPatterns: [
      { reference: 'weekdays', frequency: 'P1W', days: [1, 2, 3, 4, 5], dates: [] },
      { reference: 'weekends', frequency: 'P1W', days: [6, 7], dates: [] },
      { reference: 'holidays', frequency: 'P1Y', days: [], dates: [`${year}-12-24`, `${year}-12-25`] },
    ],
    tariffs: [{
      companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO, direction: 'consumption', timeZone: 'Europe/Stockholm', billingPeriod: 'P1M',
      name: tariffName, product: 'synthetic-goteborg-product', validPeriod: validity(`${year}-01-01`, `${year + 1}-01-01`),
      energyPrice: {
        components: [{
          type: 'fixed', unit: 'kWh', validPeriod: validity(`${year}-01-01`, `${year + 1}-01-01`),
          price: { currency: 'SEK', priceExVat: 0.2, priceIncVat: 0.25 },
        }, {
          type: 'fixed', unit: 'kWh', validPeriod: validity(`${year}-01-01`, `${year + 1}-01-01`),
          price: { currency: 'SEK', priceExVat: 0.4, priceIncVat: 0.5 },
        }],
      },
      powerPrice: {
        components: [
          ...winter(`${year}-01-01`, `${year}-04-01`),
          component(`${year}-04-01`, `${year}-11-01`, false,
            [window('00:00:00', '00:00:00', ['weekdays', 'weekends'])]),
          ...winter(`${year}-11-01`, `${year + 1}-01-01`),
        ],
      },
    }],
  };
};

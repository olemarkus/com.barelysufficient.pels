import { expect, renderTest as test, type Page } from './fixtures/test';
import type { StubWindow } from './stubWindow';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power';
import type { ActiveCapacityTariffSelection } from '../../../contracts/src/capacityTariff';

const NOW = Date.parse('2026-12-07T18:00:00Z');
const selection: ActiveCapacityTariffSelection = {
  kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Residential hourly peaks', peakLimitKw: 3,
};

const seedTariff = async (page: Page, active = true, country = 'SE'): Promise<void> => {
  const payload: SettingsUiPowerPayload = {
    tracker: {},
    readings: { state: 'never' },
    status: { state: 'unavailable', reason: 'no_measurement' },
    phaseLoad: { state: 'none' },
    capacityPeak: { state: 'no_completed_quarter' },
    hardCapConfiguration: { state: 'resolved', configured: true },
    capacityScalars: {
      state: 'resolved',
      scalars: {
        capacityEnabled: true, gridImportLimitKw: null, limitKw: 9, marginKw: 0.2, dryRun: true,
        periodMinutes: active ? 60 : 15, followMonthPeak: !active,
        ...(active && { capacityTariff: selection }),
      },
    },
    capacityTariff: active ? {
      kind: 'peakHours', selection, currentLimitKw: 3,
      nextTransition: { atMs: Date.parse('2026-12-07T20:00:00Z'), limitKw: 9 },
      coverage: { kind: 'covered', endsAtMs: Date.parse('2027-01-01T00:00:00Z') },
      peakHoursDescription: 'Weekdays, 07:00–20:00',
      tariffNameListed: true,
    } : { kind: 'none' },
  };
  await page.addInitScript(({ selected, power, enabled, market }) => {
    (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
      settings: {
        ui_hub_market_country: market, capacity_enabled: true,
        capacity_limit_kw: 9, capacity_margin_kw: 0.2, capacity_period_minutes: 15,
        capacity_follow_month_peak: true, capacity_tariff: enabled ? selected : { kind: 'none' },
      },
      apiHandlers: {
        'GET /ui_power': (_body: unknown, query: unknown) => {
          const read = query as { capacityTariffs?: string; companyOrgNo?: string };
          if (read.capacityTariffs !== 'options') return power;
          return {
            capacityTariffCatalogue: read.companyOrgNo ? {
              kind: 'company', companyOrgNo: selected.companyOrgNo,
              tariffs: [{ tariffName: selected.tariffName }],
            } : {
              kind: 'directory', companies: [{ companyOrgNo: selected.companyOrgNo, companyName: 'Example Grid' }],
            },
          };
        },
      },
    };
  }, { selected: selection, power: payload, enabled: active, market: country });
};

const openLimits = async (page: Page) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  const panel = page.locator('#limits-panel');
  await expect(panel).toBeVisible();
  return panel;
};

test('shows the selected tariff, effective targets and missing future coverage', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await expect(panel.getByRole('switch', { name: 'Lower target in peak hours' })).toBeChecked();
  await expect(panel.getByRole('combobox', { name: 'Grid company' })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Tariff', exact: true })).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Peak hours target' })).toBeVisible();
  // Material Web's disabled host sets the inner field's tabindex to -1;
  // that inner combobox is not itself a native/ARIA-disabled form control.
  await expect(panel.locator('#settings-capacity-period')).toHaveJSProperty('disabled', true);
  await expect(panel.getByRole('combobox', { name: 'Averaging period' })).toHaveAttribute('tabindex', '-1');
  await expect(panel.locator('#settings-capacity-follow-month-peak-row')).toBeHidden();
  await expect(panel.locator('#settings-capacity-tariff-current')).toHaveText('3 kW');
  await expect(panel.locator('#settings-capacity-tariff-next')).toHaveText('Until 20:00, then 9 kW.');
  await expect(panel.locator('#settings-capacity-tariff-peak-hours')).toHaveText('Weekdays, 07:00–20:00');
  await expect(panel.locator('#settings-capacity-tariff-coverage')).toContainText('Calendar available until 1 Jan 2027');
  await expect(panel.locator('#settings-capacity-tariff-coverage')).toContainText('PELS applies the lower target after that');
  const fits = await panel.locator('#settings-capacity-tariff-status').evaluate((element) =>
    element.scrollWidth <= element.clientWidth + 1);
  expect(fits).toBe(true);
  await panel.locator('#settings-limits-form').screenshot({ path: testInfo.outputPath('tariff-limits.png') });
});

type TariffStubWindow = Window & { Homey: { __stub: {
  getApiCallCount: (key: string) => number;
  getSetting: (key: string) => unknown;
} } };

test('discovers dependent Swedish tariff choices only when the lower-target switch is enabled', async ({ page }) => {
  await seedTariff(page, false);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  const enable = panel.getByRole('switch', { name: 'Lower target in peak hours' });
  await expect(enable).toBeVisible();
  await expect(enable).not.toBeChecked();
  const directoryCalls = () => page.evaluate(() =>
    (window as unknown as TariffStubWindow).Homey.__stub.getApiCallCount('GET /ui_power?capacityTariffs=options'));
  expect(await directoryCalls()).toBe(0);
  await enable.click();
  const company = panel.locator('#settings-capacity-tariff-company');
  await expect(company).toHaveJSProperty('disabled', false);
  expect(await directoryCalls()).toBe(1);
  await company.click();
  await company.locator(`md-select-option[value="${selection.companyOrgNo}"]`).click();
  const tariff = panel.locator('#settings-capacity-tariff-name');
  await expect(tariff).toHaveJSProperty('disabled', false);
  await tariff.click();
  await tariff.locator(`md-select-option[value="${selection.tariffName}"]`).click();
  const save = panel.locator('#settings-capacity-tariff-save');
  await expect(save).toHaveJSProperty('disabled', true);
  const target = panel.getByRole('textbox', { name: 'Peak hours target' });
  await target.fill('3');
  await expect(save).toHaveJSProperty('disabled', false);
  const stored = () => page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub.getSetting('capacity_tariff'));
  expect(await stored()).toEqual({ kind: 'none' });
  await save.click();
  await expect.poll(stored).toEqual(selection);
});

test('does not show or discover the peak-hours section for a non-Swedish Main home', async ({ page }) => {
  await seedTariff(page, false, 'NO');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await expect(panel.locator('#settings-capacity-period')).toBeVisible();
  await expect(panel.locator('#settings-capacity-tariff-section')).toBeHidden();
  const calls = await page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub
    .getApiCallCount('GET /ui_power?capacityTariffs=options'));
  expect(calls).toBe(0);
});

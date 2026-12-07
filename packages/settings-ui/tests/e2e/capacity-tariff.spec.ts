import { expect, renderTest as test, type Page } from './fixtures/test';
import type { StubWindow } from './stubWindow';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power';
import type { CapacityTariffSelection } from '../../../contracts/src/capacityTariff';

const NOW = Date.parse('2026-12-07T18:00:00Z');
const selection: CapacityTariffSelection = { kind: 'goteborg', productCode: 'GN6KW', chargeableLimitKw: 3 };

const seedTariff = async (page: Page): Promise<void> => {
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
        periodMinutes: 60, followMonthPeak: false, capacityTariff: selection,
      },
    },
    capacityTariff: {
      kind: 'goteborg', selection, currentLimitKw: 3,
      nextTransition: { atMs: Date.parse('2026-12-07T20:00:00Z'), limitKw: 6 },
      coverage: { kind: 'covered', endsAtMs: Date.parse('2027-01-01T00:00:00Z') },
    },
  };
  await page.addInitScript(({ selected, power }) => {
    (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
      settings: {
        capacity_limit_kw: 9, capacity_margin_kw: 0.2, capacity_period_minutes: 15,
        capacity_follow_month_peak: true, capacity_tariff: selected,
      },
      apiHandlers: { 'GET /ui_power': () => power },
    };
  }, { selected: selection, power: payload });
};

test('shows the selected tariff, effective targets and missing future coverage', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  const panel = page.locator('#limits-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Peak demand tariff' })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Contracted product' })).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Target during chargeable hours' })).toBeVisible();
  // Material Web's disabled host sets the inner field's tabindex to -1;
  // that inner combobox is not itself a native/ARIA-disabled form control.
  await expect(panel.locator('#settings-capacity-period')).toHaveJSProperty('disabled', true);
  await expect(panel.getByRole('combobox', { name: 'Averaging period' })).toHaveAttribute('tabindex', '-1');
  await expect(panel.locator('#settings-capacity-follow-month-peak-row')).toBeHidden();
  await expect(panel.locator('#settings-capacity-tariff-current')).toHaveText('3 kW');
  await expect(panel.locator('#settings-capacity-tariff-next')).toHaveText('Until 20:00, then 6 kW.');
  await expect(panel.locator('#settings-capacity-tariff-coverage')).toContainText('Calendar available until 1 Jan 2027');
  await expect(panel.locator('#settings-capacity-tariff-coverage')).toContainText('PELS applies the lower target after that');
  const fits = await panel.locator('#settings-capacity-tariff-status').evaluate((element) =>
    element.scrollWidth <= element.clientWidth + 1);
  expect(fits).toBe(true);
  await panel.locator('#settings-limits-form').screenshot({ path: testInfo.outputPath('tariff-limits.png') });
});

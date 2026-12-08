import { expect, renderTest as test, type Page } from './fixtures/test';
import type { StubWindow } from './stubWindow';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power';
import type { ActiveCapacityTariffSelection } from '../../../contracts/src/capacityTariff';

const NOW = Date.parse('2026-12-07T18:00:00Z');
const selection: ActiveCapacityTariffSelection = {
  kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Residential hourly peaks', peakLimitKw: 3,
};

const seedTariff = async (page: Page, active = true, country = 'SE', capacityEnabled = true): Promise<void> => {
  const activeStatus = {
    kind: 'peakHours', selection, currentLimitKw: 3,
    nextTransition: { atMs: Date.parse('2026-12-07T20:00:00Z'), limitKw: 9 },
    coverage: { kind: 'covered', endsAtMs: Date.parse('2027-01-01T00:00:00Z') },
    peakHoursDescription: 'Weekdays, 07:00–20:00',
    tariffNameListed: true,
  } as const;
  const payload: SettingsUiPowerPayload = {
    tracker: {},
    readings: { state: 'received', lastPowerUpdateMs: NOW },
    status: { state: 'unavailable', reason: 'no_measurement' },
    phaseLoad: { state: 'none' },
    capacityPeak: { state: 'no_completed_quarter' },
    hardCapConfiguration: { state: 'resolved', configured: true },
    capacityScalars: {
      state: 'resolved',
      scalars: {
        capacityEnabled, gridImportLimitKw: null, limitKw: 9, marginKw: 0.2, dryRun: true,
        periodMinutes: active ? 60 : 15, followMonthPeak: !active,
        ...(active && { capacityTariff: selection }),
      },
    },
    capacityTariff: active ? activeStatus : { kind: 'none' },
  };
  await page.addInitScript(({ selected, power, enabled, market, capacityOn, activeStatus }) => {
    (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
      settings: {
        ui_hub_market_country: market, capacity_enabled: capacityOn,
        target_devices_snapshot: [{
          id: 'heater', name: 'Hall heater', available: true, deviceClass: 'socket',
          deviceType: 'onoff', binaryControllable: true, canSetControl: true, powerCapable: true,
          capabilities: ['onoff', 'measure_power'], targets: [], expectedPowerKw: 1,
        }],
        managed_devices: { heater: true }, controllable_devices: { heater: true },
        capacity_limit_kw: 9, capacity_margin_kw: 0.2, capacity_period_minutes: 15,
        capacity_follow_month_peak: true, capacity_tariff: enabled ? selected : { kind: 'none' },
        plan_snapshot_meta_patch: { hardCapLimitKw: 3, configuredHardCapLimitKw: 9 },
      },
      powerPayloadOverride: power,
      apiHandlers: {
        'GET /ui_power': (_body: unknown, query: unknown) => {
          const read = query as { capacityTariffs?: string; companyOrgNo?: string };
          if (read.capacityTariffs !== 'options') {
            const stub = (window as unknown as TariffStubWindow).Homey.__stub;
            const observedSelection = stub.getSetting('capacity_tariff') as { kind?: string };
            if (power.capacityScalars.state !== 'resolved') return power;
            const applied = observedSelection.kind === 'peakHours';
            return {
              ...power,
              capacityScalars: { state: 'resolved', scalars: {
                ...power.capacityScalars.scalars,
                capacityEnabled: stub.getSetting('capacity_enabled') === true,
                ...(applied && { capacityTariff: selected, periodMinutes: 60, followMonthPeak: false }),
              } },
              capacityTariff: applied ? activeStatus : { kind: 'none' },
            };
          }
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
  }, { selected: selection, power: payload, enabled: active, market: country,
    capacityOn: capacityEnabled, activeStatus });
};

const openLimits = async (page: Page) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  const panel = page.locator('#limits-panel');
  await expect(panel).toBeVisible();
  return panel;
};

const chooseTariff = async (panel: ReturnType<Page['locator']>): Promise<void> => {
  const company = panel.locator('#settings-capacity-tariff-company');
  await expect(company).toHaveJSProperty('disabled', false);
  await company.click();
  await company.locator(`md-select-option[value="${selection.companyOrgNo}"]`).click();
  const tariff = panel.locator('#settings-capacity-tariff-name');
  await expect(tariff).toHaveJSProperty('disabled', false);
  await tariff.click();
  await tariff.locator(`md-select-option[value="${selection.tariffName}"]`).click();
};

test('shows the selected tariff, effective targets and missing future coverage', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await expect(panel.getByRole('switch', { name: 'Lower target in peak hours' })).toBeChecked();
  await expect(panel.getByRole('combobox', { name: 'Grid company' })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Tariff', exact: true })).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Peak hours target', exact: true })).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Outside peak hours target' })).toHaveValue('9');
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
  await expect(panel.getByRole('textbox', { name: 'Outside peak hours target' })).toHaveValue('9');
  await chooseTariff(panel);
  expect(await directoryCalls()).toBe(1);
  const save = panel.locator('#settings-capacity-tariff-save');
  await expect(save).toHaveJSProperty('disabled', true);
  const target = panel.getByRole('textbox', { name: 'Peak hours target', exact: true });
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

test('setup review names both scheduled hourly targets', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/?page=settings/setup-review&setup=review');
  await expect(page.locator('#setup-review-root')).toContainText(
    '3 kW during peak hours · 9 kW outside peak hours · hourly averages',
  );
});

test('guided Limits setup asks for both targets and warns before leaving an unsaved draft', async ({ page }) => {
  await seedTariff(page, false, 'SE', false);
  await page.goto('/?page=settings/limits&setup=hardCap');
  const panel = page.locator('#limits-panel');
  await expect(panel.locator('.setup-journey')).toContainText('turn on Peak demand target');
  const enablePeakHours = panel.getByRole('switch', { name: 'Lower target in peak hours' });
  await expect(enablePeakHours).toBeHidden();
  await panel.getByRole('switch', { name: 'Peak demand target', exact: true }).click();
  await enablePeakHours.click();
  await expect(panel.getByRole('textbox', { name: 'Outside peak hours target' })).toHaveValue('9');
  await panel.locator('.setup-journey').getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  await expect(panel.locator('.setup-journey')).toContainText('Save the peak-hours settings before continuing.');
  await expect(page).toHaveURL(/setup=hardCap/);
  await chooseTariff(panel);
  await panel.getByRole('textbox', { name: 'Peak hours target', exact: true }).fill('3');
  await panel.getByRole('button', { name: 'Save tariff' }).click();
  await expect(panel.locator('.setup-journey')).toContainText('3 kW during peak hours');
  await expect(panel.locator('.setup-journey')).not.toContainText('Save the peak-hours settings before continuing.');
});

test('Overview shows the held peak-hours target and next change', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/');
  await expect(page.locator('#overview-panel .plan-hero:visible')).toContainText('Peak hours · 3 kW hourly average. Until 20:00, then 9 kW.');
});

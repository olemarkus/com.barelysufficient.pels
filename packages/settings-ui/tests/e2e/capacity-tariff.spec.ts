import { expect, renderTest as test, type Page } from './fixtures/test';
import type { StubWindow } from './stubWindow';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power';
import type { ActiveCapacityTariffSelection, CapacityTariffStatus } from '../../../contracts/src/capacityTariff';

const NOW = Date.parse('2026-12-07T18:00:00Z');
const selection: ActiveCapacityTariffSelection = {
  kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Residential hourly peaks', peakLimitKw: 3,
};

type TariffSeedOptions = {
  directory?: 'retry' | 'unavailable' | 'empty';
  company?: 'retry' | 'unavailable' | 'empty';
  secondCompanyUnavailable?: boolean;
  status?: Partial<Omit<Extract<CapacityTariffStatus, { kind: 'peakHours' }>, 'kind' | 'selection'>>;
};

const seedTariff = async (
  page: Page, active = true, country = 'SE', capacityEnabled = true, options: TariffSeedOptions = {},
): Promise<void> => {
  const activeStatus = {
    kind: 'peakHours', selection, currentLimitKw: 3,
    nextTransition: { atMs: Date.parse('2026-12-07T20:00:00Z'), limitKw: 9 },
    coverage: { kind: 'covered', endsAtMs: Date.parse('2027-01-01T00:00:00Z') },
    peakHoursDescription: 'Weekdays, 07:00–20:00',
    tariffNameListed: true,
    ...options.status,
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
  await page.addInitScript(({ selected, power, enabled, market, capacityOn, activeStatus, options }) => {
    let directoryReads = 0;
    let companyReads = 0;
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
          if (read.companyOrgNo) {
            companyReads += 1;
            if (options.company === 'unavailable' || (options.company === 'retry' && companyReads === 1)
              || (options.secondCompanyUnavailable && read.companyOrgNo !== selected.companyOrgNo)) {
              return { capacityTariffCatalogue: { kind: 'unavailable', reason: 'company' } };
            }
            return { capacityTariffCatalogue: {
              kind: 'company', companyOrgNo: read.companyOrgNo,
              tariffs: options.company === 'empty' ? [] : [{ tariffName: selected.tariffName }],
            } };
          }
          directoryReads += 1;
          if (options.directory === 'unavailable' || (options.directory === 'retry' && directoryReads === 1)) {
            return { capacityTariffCatalogue: { kind: 'unavailable', reason: 'directory' } };
          }
          const companies = [{ companyOrgNo: selected.companyOrgNo, companyName: 'Example Grid' }];
          if (options.secondCompanyUnavailable) {
            companies.push({ companyOrgNo: '234567-8901', companyName: 'Second grid company' });
          }
          return { capacityTariffCatalogue: {
            kind: 'directory', companies: options.directory === 'empty' ? [] : companies,
          } };
        },
      },
    };
  }, { selected: selection, power: payload, enabled: active, market: country,
    capacityOn: capacityEnabled, activeStatus, options });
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

test('retries unavailable tariff lists without leaving Limits & safety', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { directory: 'retry', company: 'retry' });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await panel.getByRole('switch', { name: 'Lower target in peak hours' }).click();
  const retryDirectory = panel.getByRole('button', { name: 'Retry grid companies' });
  await expect(panel.locator('#settings-capacity-tariff-company-hint')).toContainText('Grid company list unavailable');
  await expect(retryDirectory).toBeVisible();
  await retryDirectory.click();
  const company = panel.locator('#settings-capacity-tariff-company');
  await expect(company).toHaveJSProperty('disabled', false);
  await expect(retryDirectory).toBeHidden();
  await company.click();
  await company.locator(`md-select-option[value="${selection.companyOrgNo}"]`).click();

  const retryTariffs = panel.getByRole('button', { name: 'Retry tariffs' });
  await expect(panel.locator('#settings-capacity-tariff-name-hint')).toContainText('Tariff list unavailable');
  await expect(retryTariffs).toBeVisible();
  await retryTariffs.click();
  const tariff = panel.locator('#settings-capacity-tariff-name');
  await expect(tariff).toHaveJSProperty('disabled', false);
  await expect(retryTariffs).toBeHidden();
  await tariff.click();
  await tariff.locator(`md-select-option[value="${selection.tariffName}"]`).click();
  await panel.getByRole('textbox', { name: 'Peak hours target', exact: true }).fill('3');
  await panel.getByRole('button', { name: 'Save tariff' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub
    .getSetting('capacity_tariff'))).toEqual(selection);
});

test('guided Limits setup can continue with the ordinary target when the grid catalogue is unavailable', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { directory: 'unavailable' });
  await page.goto('/?page=settings/limits&setup=hardCap');
  const panel = page.locator('#limits-panel');
  const toggle = panel.getByRole('switch', { name: 'Lower target in peak hours' });
  await toggle.click();
  await expect(panel.locator('#settings-capacity-tariff-company-hint')).toContainText('Grid company list unavailable');
  await expect(panel.getByRole('button', { name: 'Retry grid companies' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Save tariff' })).toBeDisabled();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await panel.locator('.setup-journey').getByRole('button', { name: 'Continue with ordinary target' }).click();
  await expect(page).not.toHaveURL(/setup=hardCap/);
  expect(await page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub
    .getSetting('capacity_tariff'))).toEqual({ kind: 'none' });
});

test('guided Limits setup continues with the ordinary target when a tariff list is empty', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { company: 'empty' });
  await page.goto('/?page=settings/limits&setup=hardCap');
  const panel = page.locator('#limits-panel');
  await panel.getByRole('switch', { name: 'Lower target in peak hours' }).click();
  const company = panel.locator('#settings-capacity-tariff-company');
  await expect(company).toHaveJSProperty('disabled', false);
  await company.click();
  await company.locator(`md-select-option[value="${selection.companyOrgNo}"]`).click();
  await expect(panel.locator('#settings-capacity-tariff-name-hint'))
    .toContainText('No tariff with peak hours is available');
  await expect(panel.locator('#settings-capacity-tariff-name')).toHaveJSProperty('disabled', true);
  await expect(panel.getByRole('button', { name: 'Retry tariffs' })).toBeHidden();
  await panel.locator('.setup-journey').getByRole('button', { name: 'Continue with ordinary target' }).click();
  await expect(page).not.toHaveURL(/setup=hardCap/);
  expect(await page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub
    .getSetting('capacity_tariff'))).toEqual({ kind: 'none' });
});

test('guided Limits setup can keep its saved tariff after a replacement list fails', async ({ page }) => {
  await seedTariff(page, true, 'SE', true, { secondCompanyUnavailable: true });
  await page.goto('/?page=settings/limits&setup=hardCap');
  const panel = page.locator('#limits-panel');
  const company = panel.locator('#settings-capacity-tariff-company');
  await expect(company).toHaveJSProperty('disabled', false);
  await company.click();
  await company.locator('md-select-option[value="234567-8901"]').click();
  await expect(panel.locator('#settings-capacity-tariff-name-hint')).toContainText('Tariff list unavailable');
  await panel.locator('.setup-journey').getByRole('button', { name: 'Continue with saved tariff' }).click();
  await expect(page).not.toHaveURL(/setup=hardCap/);
  expect(await page.evaluate(() => (window as unknown as TariffStubWindow).Homey.__stub
    .getSetting('capacity_tariff'))).toEqual(selection);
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


test('a saved missing calendar counts as an Overview recommendation and opens the Limits notice', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page, true, 'SE', true, {
    status: { coverage: { kind: 'uncovered' }, nextTransition: null, tariffNameListed: false, peakHoursDescription: null },
  });
  await page.goto('/');
  const banner = page.locator('#setup-recommendations-banner-root');
  await expect(banner).toContainText(/\d+ recommendation/);
  await banner.getByRole('button', { name: 'Review', exact: true }).click();
  const card = page.locator('#setup-recommendations-root .setup-recommendation-card', {
    hasText: 'Peak-hours calendar unavailable',
  });
  await expect(card).toContainText('PELS uses the lower target of 3 kW');
  await expect(card).toContainText('Choose another tariff or turn off Lower target in peak hours.');
  await card.getByRole('button', { name: 'Review tariff' }).click();
  const notice = page.locator('#settings-capacity-tariff-listing');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('PELS uses the lower target of 3 kW');
});

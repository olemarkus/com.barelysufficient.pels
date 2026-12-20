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
  unselected?: boolean;
  noPeakHours?: boolean;
  scheme?: 'homey' | 'sweden' | 'automatic';
  firstRun?: boolean;
  peakPowerGoal?: boolean;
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
    hardCapConfiguration: { state: 'resolved', configured: !options.firstRun },
    capacityScalars: {
      state: 'resolved',
      scalars: {
        capacityEnabled, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: options.firstRun ? 10 : 9, marginKw: 0.2, dryRun: true,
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
      priceSetupSuggestion: {
        gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'none' },
        swedenPriceArea: { kind: 'from_homey_energy', area: 'SE3' },
      },
      unsetSettings: [
        ...(options.scheme === 'automatic' ? ['price_scheme', 'price_area', 'provider_surcharge', 'norway_price_model',
          'nettleie_fylke', 'nettleie_orgnr', 'nettleie_tariffgruppe'] : []),
        ...(options.firstRun ? ['capacity_limit_kw', 'capacity_margin_kw'] : []),
      ],
      settings: {
        ui_hub_market_country: market, capacity_enabled: capacityOn,
        ...(options.scheme !== 'automatic' && { price_scheme: options.scheme ?? 'sweden' }),
        ...(options.peakPowerGoal && {
          setup_intent: 'quarter-hour',
          daily_budget_enabled: false,
          price_optimization_enabled: false,
          price_optimization_settings: {},
        }),
        ...(!options.unselected && {
          sweden_price_area: 'SE3',
          sweden_tariff: {
            companyOrgNo: selected.companyOrgNo, tariffName: options.noPeakHours ? 'All-day power tariff' : selected.tariffName,
          },
        }),
        target_devices_snapshot: [{
          id: 'heater', name: 'Hall heater', available: true, deviceClass: 'socket',
          deviceType: 'onoff', binaryControllable: true, canSetControl: true, powerCapable: true,
          capabilities: ['onoff', 'measure_power'], targets: [], expectedPowerKw: 1,
        }],
        managed_devices: options.firstRun ? {} : { heater: true },
        controllable_devices: options.firstRun ? {} : { heater: true },
        ...(options.firstRun && {
          setup_intent: 'general',
          capacity_dry_run: true,
          daily_budget_enabled: false,
          price_optimization_enabled: false,
          price_optimization_settings: {},
          ui_price_level_summary: {
            state: 'ready', lines: { average: 1.5, cheapAtOrBelow: 1.25, expensiveFrom: 1.75 },
            lowest: 1, highest: 2, hasCheap: true, hasExpensive: true, priceUnit: 'SEK/kWh',
            suggestion: { kind: 'none' },
          },
        }),
        capacity_limit_kw: 9, capacity_margin_kw: 0.2, capacity_period_minutes: 15,
        capacity_follow_month_peak: true,
        capacity_tariff: enabled ? { kind: 'peakHours', peakLimitKw: selected.peakLimitKw } : { kind: 'none' },
        plan_snapshot_meta_patch: { hardCapLimitKw: 3, configuredHardCapLimitKw: 9 },
      },
      powerPayloadOverride: power,
      apiHandlers: {
        'GET /ui_power': (_body: unknown, query: unknown) => {
          const read = query as { capacityTariffs?: string; companyOrgNo?: string };
          if (read.capacityTariffs !== 'options') {
            const stub = (window as unknown as TariffStubWindow).Homey.__stub;
            const observedSelection = stub.getSetting('capacity_tariff') as { kind?: string; peakLimitKw?: number };
            const chosen = stub.getSetting('sweden_tariff') as { tariffName?: string } | null;
            if (power.capacityScalars.state !== 'resolved') return power;
            // An unsaved source on a new Swedish install is the Swedish source.
            const scheme = stub.getSetting('price_scheme') ?? (market === 'SE' ? 'sweden' : undefined);
            const eligible = scheme === 'sweden' && chosen?.tariffName === selected.tariffName;
            const applied = eligible && observedSelection.kind === 'peakHours';
            const peakLimitKw = observedSelection.peakLimitKw ?? selected.peakLimitKw;
            return {
              ...power,
              hardCapConfiguration: { state: 'resolved', configured: typeof stub.getSetting('capacity_limit_kw') === 'number' },
              capacityScalars: { state: 'resolved', scalars: {
                ...power.capacityScalars.scalars,
                capacityEnabled: stub.getSetting('capacity_enabled') === true,
                capacityTariff: applied ? { ...selected, peakLimitKw } : undefined,
                periodMinutes: applied ? 60 : 15,
                followMonthPeak: !applied,
              } },
              capacityTariff: applied ? { ...activeStatus, selection: { ...selected, peakLimitKw }, currentLimitKw: peakLimitKw }
                : eligible ? {
                  kind: 'available', coverage: activeStatus.coverage,
                  peakHoursDescription: activeStatus.peakHoursDescription, tariffNameListed: true,
                } : { kind: 'none' },
            };
          }
          if (read.companyOrgNo) {
            companyReads += 1;
            if (options.company === 'unavailable' || (options.company === 'retry' && companyReads === 1)) {
              return { capacityTariffCatalogue: { kind: 'unavailable', reason: 'company' } };
            }
            return { capacityTariffCatalogue: {
              kind: 'company', companyOrgNo: read.companyOrgNo,
              tariffs: options.company === 'empty' ? [] : [
                { tariffName: selected.tariffName, hasPeakHours: true },
                { tariffName: 'All-day power tariff', hasPeakHours: false },
              ],
            } };
          }
          directoryReads += 1;
          if (options.directory === 'unavailable' || (options.directory === 'retry' && directoryReads === 1)) {
            return { capacityTariffCatalogue: { kind: 'unavailable', reason: 'directory' } };
          }
          const companies = [{ companyOrgNo: selected.companyOrgNo, companyName: 'Example Grid' }];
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

const openPrices = async (page: Page) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="electricity-prices"]').click();
  return page.locator('#electricity-prices-panel');
};

const chooseOption = async (page: Page, field: string, name: string): Promise<void> => {
  const select = page.locator(field);
  await expect(select).toHaveJSProperty('disabled', false);
  await select.click();
  await select.getByRole('option', { name, exact: true }).click();
};

const stored = (page: Page, key: string) => page.evaluate((selectedKey) =>
  (window as unknown as TariffStubWindow).Homey.__stub.getSetting(selectedKey), key);

test('shows the selected tariff, effective targets and missing future coverage', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await expect(panel.getByRole('switch', { name: 'Lower target in peak hours' })).toBeChecked();
  await expect(panel.getByRole('combobox', { name: 'Grid company' })).toHaveCount(0);
  await expect(panel.getByRole('combobox', { name: 'Tariff', exact: true })).toHaveCount(0);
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

test('configures a Swedish tariff in Electricity prices and its peak target in Limits', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { unselected: true, directory: 'retry', company: 'retry' });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  let panel = await openLimits(page);
  await expect(panel.locator('#settings-capacity-tariff-section')).toBeHidden();
  panel = await openPrices(page);
  await panel.getByRole('button', { name: 'Use SE3 from Homey Energy' }).click();
  await expect.poll(() => stored(page, 'sweden_price_area')).toBe('SE3');
  await panel.getByRole('switch', { name: 'Include grid tariff' }).click();
  await panel.getByRole('button', { name: 'Retry grid companies' }).click();
  await chooseOption(page, '#sweden-grid-company', 'Example Grid');
  await panel.getByRole('button', { name: 'Retry tariffs' }).click();
  await chooseOption(page, '#sweden-grid-tariff', selection.tariffName);
  await expect.poll(() => stored(page, 'sweden_tariff')).toEqual({
    companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName,
  });
  panel = await openLimits(page);
  await panel.getByRole('switch', { name: 'Lower target in peak hours' }).click();
  await panel.getByRole('textbox', { name: 'Peak hours target', exact: true }).fill('3');
  await panel.getByRole('button', { name: 'Save peak hours target' }).click();
  await expect.poll(() => stored(page, 'capacity_tariff')).toEqual({ kind: 'peakHours', peakLimitKw: 3 });
});

test('keeps the ordinary target with a tariff that has no peak hours', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { noPeakHours: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const panel = await openLimits(page);
  await expect(panel.locator('#settings-capacity-tariff-section')).toBeHidden();
  await expect(panel.getByRole('textbox', { name: 'Target', exact: true })).toHaveValue('9');
});

test('confirms a switch to Homey Energy and clears the scheduled target without reload', async ({ page }) => {
  await seedTariff(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const limits = await openLimits(page);
  const status = limits.locator('#settings-capacity-tariff-status');
  await expect(status).toBeVisible();
  const panel = await openPrices(page);
  await panel.getByRole('button', { name: 'Use Homey Energy', exact: true }).click();
  const confirmation = panel.locator('#sweden-price-source-confirm');
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('Your ordinary target then applies.');
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  expect(await stored(page, 'price_scheme')).toBe('sweden');
  await page.evaluate(() => {
    const { Homey } = window as unknown as StubWindow & {
      Homey: { set: (key: string, value: unknown, callback: (error: null) => void) => void };
    };
    Homey.set = (key, value, callback) => {
      Homey.__stub.setSetting(key, value);
      callback(null);
    };
  });
  await panel.getByRole('button', { name: 'Use Homey Energy', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Change price source' }).click();
  await expect.poll(() => stored(page, 'price_scheme')).toBe('homey');
  expect(await stored(page, 'capacity_tariff')).toEqual({ kind: 'none' });
  await expect(status).toHaveJSProperty('hidden', true);
  await openLimits(page);
  await expect(limits.locator('#settings-capacity-tariff-current')).toBeHidden();
  await expect(limits.getByRole('textbox', { name: 'Target', exact: true })).toHaveValue('9');
  await expect(limits.locator('#settings-capacity-period')).toHaveJSProperty('disabled', false);
});

test('a Swedish first run sets up prices and peak hours at 360 px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await page.clock.setFixedTime(NOW);
  await seedTariff(page, false, 'SE', false, { firstRun: true, unselected: true, scheme: 'automatic' });
  await page.goto('/');
  const setup = page.locator('#overview-setup-path');
  await setup.getByText('Devices', { exact: true }).click();
  await expect(page).toHaveURL(/setup=devices/);
  await page.getByRole('switch', { name: 'Manage Hall heater', exact: true }).click();
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=prices/);
  const prices = page.locator('#electricity-prices-panel');
  const priceStep = prices.locator('.setup-journey');
  await expect(priceStep).not.toContainText('Not needed for your devices');
  await expect(prices.locator('#electricity-prices-location-suggestion')).toContainText('SE3');
  await prices.getByRole('button', { name: 'Use this', exact: true }).click();
  await expect.poll(() => stored(page, 'sweden_price_area')).toBe('SE3');
  await prices.getByRole('switch', { name: 'Include grid tariff' }).click();
  await chooseOption(page, '#sweden-grid-company', 'Example Grid');
  await chooseOption(page, '#sweden-grid-tariff', selection.tariffName);
  await expect.poll(() => stored(page, 'sweden_tariff')).toEqual({
    companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await priceStep.getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=hardCap/);
  const limits = page.locator('#limits-panel');
  const limitsStep = limits.locator('.setup-journey');
  await expect(limits.locator('#settings-capacity-tariff-peak-hours')).toBeVisible();
  await expect(limits.locator('#settings-capacity-tariff-peak-hours')).toHaveText('Weekdays, 07:00–20:00');
  expect(await stored(page, 'capacity_tariff')).toEqual({ kind: 'none' });
  await expect(limitsStep).toContainText('Your tariff has peak hours.');
  // The fuse offer is its own line under the peak hours text, its action after the peak action.
  await expect(limitsStep.locator('[data-setup-main-fuse-offer]')).toHaveText(
    'You can also set your main fuse so PELS keeps your home under it by lowering or pausing managed devices.',
  );
  await expect(limitsStep.locator('p.pels-card-supporting').first()).not.toContainText('main fuse');
  await expect(limitsStep.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  const peakAction = limitsStep.getByRole('button', { name: 'Turn on Peak demand target', exact: true });
  const fuseAction = limitsStep.getByRole('button', { name: 'Set main fuse', exact: true });
  await expect(fuseAction).toBeVisible();
  for (const width of [480, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const [peakBox, fuseBox] = [await peakAction.boundingBox(), await fuseAction.boundingBox()];
    expect(fuseBox!.y).toBeGreaterThanOrEqual(peakBox!.y + peakBox!.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`main-fuse-offer-peak-hours-${width}.png`), scale: 'css' });
  }
  await limitsStep.getByRole('button', { name: 'Turn on Peak demand target', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(true);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await limitsStep.getByRole('button', { name: 'Keep 10 kW', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_limit_kw')).toBe(10);
  await expect(limits.getByRole('switch', { name: 'Lower target in peak hours' })).toBeChecked();
  expect(await stored(page, 'capacity_tariff')).toEqual({ kind: 'none' });
  await limits.getByRole('textbox', { name: 'Peak hours target', exact: true }).fill('3');
  await limits.getByRole('button', { name: 'Save peak hours target' }).click();
  await expect.poll(() => stored(page, 'capacity_tariff')).toEqual({ kind: 'peakHours', peakLimitKw: 3 });
  // With the target on and the fuse still off, the fuse offer and its action stay.
  await expect(limitsStep.locator('[data-setup-main-fuse-offer]')).toHaveText(
    'You can also set your main fuse so PELS keeps your home under it by lowering or pausing managed devices.',
  );
  await expect(limitsStep.getByRole('button', { name: 'Set main fuse', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await limitsStep.getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  await expect(page).toHaveURL(/setup=goals/);
  const goals = page.locator('#devices-panel .setup-journey');
  await expect(goals).toContainText('PELS uses your prices from Swedish spot prices.');
  await goals.getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  await expect(page).toHaveURL(/setup=review/);
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText(`Sweden · SE3 · ${selection.tariffName}`);
  await expect(review.getByRole('button', { name: 'Start managing', exact: true })).toBeEnabled();
});

test('a Swedish first run without a peak-hours tariff is offered Main fuse and finishes with it set', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await page.clock.setFixedTime(NOW);
  await seedTariff(page, false, 'SE', false, { firstRun: true, unselected: true, scheme: 'automatic' });
  await page.goto('/');
  await page.locator('#overview-setup-path').getByText('Devices', { exact: true }).click();
  await expect(page).toHaveURL(/setup=devices/);
  await page.getByRole('switch', { name: 'Manage Hall heater', exact: true }).click();
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=prices/);
  const prices = page.locator('#electricity-prices-panel');
  await prices.getByRole('button', { name: 'Use this', exact: true }).click();
  await expect.poll(() => stored(page, 'sweden_price_area')).toBe('SE3');
  await expect(prices.getByRole('switch', { name: 'Include grid tariff' })).not.toBeChecked();
  await prices.locator('.setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=hardCap/);
  const limits = page.locator('#limits-panel');
  const limitsStep = limits.locator('.setup-journey');
  await expect(limitsStep.locator('[data-setup-main-fuse-offer]')).toHaveText('Set your main fuse so PELS can keep charging '
    + 'and heating at the same time from tripping it. PELS lowers or pauses managed devices to stay under it.');
  await expect(limitsStep).not.toContainText('Optional.');
  await expect(limitsStep.getByRole('button', { name: 'Turn on Peak demand target', exact: true })).toHaveCount(0);
  await expect(limitsStep.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  // Peak demand target is off, so its quarter readout and month-peak switch stay hidden.
  await expect(limits.locator('#settings-capacity-monthly-peak')).toBeHidden();
  await expect(limits.getByRole('switch', { name: 'Follow this month’s peak' })).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('main-fuse-offer-360.png'), scale: 'css' });
  await limitsStep.getByRole('button', { name: 'Set main fuse', exact: true }).click();
  await expect(limits.getByRole('switch', { name: 'Main fuse', exact: true })).toBeChecked();
  // The switch is on, so the form's size field is the way on; the offer's button goes.
  await expect(limitsStep.getByRole('button', { name: 'Set main fuse', exact: true })).toHaveCount(0);
  const fuse = limits.getByRole('textbox', { name: 'Fuse size per phase', exact: true });
  await expect(fuse).toBeFocused();
  await expect(fuse).toBeInViewport();
  expect(await stored(page, 'main_fuse_amps')).toBeUndefined();
  await fuse.fill('20');
  await fuse.press('Tab');
  await expect.poll(() => stored(page, 'main_fuse_amps')).toBe(20);
  await expect(limits.locator('#settings-main-fuse-hint'))
    .toHaveText('PELS starts reducing loads near 13.1 kW for your home (4.36 kW per phase).');
  expect(await stored(page, 'main_fuse_supply')).toBe('three_phase_neutral');
  expect(await stored(page, 'capacity_enabled')).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await limitsStep.getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  await expect(page).toHaveURL(/setup=(goals|review)/);
  const goals = page.locator('#devices-panel .setup-journey');
  if (/setup=goals/.test(page.url())) await goals.getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  await expect(page).toHaveURL(/setup=review/);
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText('Main fuse 3×20 A');
  await expect(review).not.toContainText('Set your main fuse');
  // Main fuse alone is a limit PELS holds, so the device has a job.
  await expect(review).toContainText('Power-limit control on');
  await expect(review).not.toContainText('Nothing for PELS to do yet');
  await expect(review).not.toContainText('PELS has nothing to control');
  await expect(review.getByRole('button', { name: 'Start managing', exact: true })).toBeEnabled();
});

test('Limits shows the month\'s quarter peak and its switch only with Peak demand target on', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page, false, 'SE', false);
  await page.goto('/?page=settings/limits');
  const limits = page.locator('#limits-panel');
  const peak = limits.locator('#settings-capacity-monthly-peak');
  const follow = limits.getByRole('switch', { name: 'Follow this month’s peak' });
  await expect(limits.getByRole('switch', { name: 'Peak demand target', exact: true })).not.toBeChecked();
  await expect(peak).toBeHidden();
  await expect(follow).toBeHidden();
  await limits.getByRole('switch', { name: 'Peak demand target', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(true);
  await expect(peak).toBeVisible();
  await expect(follow).toBeVisible();
  await expect(follow).toBeChecked();
  await limits.getByRole('switch', { name: 'Peak demand target', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
  await expect(follow).toBeHidden();
  expect(await stored(page, 'capacity_follow_month_peak')).toBe(true);
});

test('guided Swedish setup can continue with the ordinary target when the catalogue is unavailable', async ({ page }) => {
  await seedTariff(page, false, 'SE', true, { unselected: true, directory: 'unavailable', peakPowerGoal: true });
  await page.goto('/?page=settings/electricity-prices&setup=prices');
  const panel = page.locator('#electricity-prices-panel');
  await panel.getByRole('switch', { name: 'Include grid tariff' }).click();
  await expect(panel.getByRole('button', { name: 'Retry grid companies' })).toBeVisible();
  await panel.getByRole('button', { name: 'Continue with ordinary target' }).click();
  await expect(page).toHaveURL(/setup=hardCap/);
  await expect(page.locator('#settings-capacity-tariff-section')).toBeHidden();
  expect(await stored(page, 'capacity_tariff')).toEqual({ kind: 'none' });
});

test('setup review names both scheduled hourly targets', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/?page=settings/setup-review&setup=review');
  await expect(page.locator('#setup-review-root')).toContainText(
    '3 kW during peak hours · 9 kW outside peak hours · hourly averages',
  );
});

test('Overview shows the held peak-hours target and next change', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page);
  await page.goto('/');
  await expect(page.locator('#overview-panel .plan-hero:visible')).toContainText('Peak hours · 3 kW hourly average. Until 20:00, then 9 kW.');
});


test('a saved missing calendar counts as an Overview recommendation and opens Electricity prices', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await seedTariff(page, true, 'SE', true, {
    status: { coverage: { kind: 'uncovered' }, nextTransition: null, tariffNameListed: false, peakHoursDescription: null },
  });
  await page.goto('/');
  await expect(page.locator('#overview-panel .plan-hero:visible')).toBeVisible({ timeout: 15_000 });
  const banner = page.locator('#setup-recommendations-banner-root');
  await expect(banner).toContainText(/\d+ recommendation/);
  await banner.getByRole('button', { name: 'Review', exact: true }).click();
  const card = page.locator('#setup-recommendations-root .setup-recommendation-card', {
    hasText: 'Peak-hours calendar unavailable',
  });
  await expect(card).toContainText('PELS uses the lower target of 3 kW');
  await expect(card).toContainText('Choose another tariff in Electricity prices or turn off Lower target in peak hours.');
  await card.getByRole('button', { name: 'Review tariff' }).click();
  await expect(page.locator('#electricity-prices-panel')).toBeVisible();
});

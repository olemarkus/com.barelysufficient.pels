import { expect, injectHomeyHostCss, renderTest as test, type Page } from './fixtures/test';

const seed = async (
  page: Page, market = 'NL', solarAvailable = false, solarDevice = true, powerSource: string | null = null,
  startingSettings: Record<string, unknown> = {},
) => {
  await page.addInitScript(({ market, solarAvailable, solarDevice, powerSource, startingSettings }) => {
    const saved = JSON.parse(sessionStorage.getItem('setup-saved-settings') ?? '{}') as Record<string, unknown>;
    const device = {
      id: 'setup-pump', name: 'Pool pump', zone: 'Garden', available: true,
      deviceClass: 'socket', deviceType: 'onoff', isEvCharger: false,
      isBatteryOrSolar: false, binaryControllable: true, canSetControl: true,
      powerCapable: true, capabilities: ['onoff', 'measure_power'], targets: [],
      measuredPowerKw: 0, expectedPowerKw: 1, expectedPowerSource: 'measured-peak',
      managed: false,
    };
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: unknown;
      Homey: { __stub: { getSetting: (key: string) => unknown } };
    };
    const devices = () => ({
      devices: [{ ...device, managed: (w.Homey.__stub.getSetting('managed_devices') as Record<string, boolean>)?.[device.id] === true }],
      chargerPhasePresets: { state: 'resolved', presets: {} },
      hasManagedSolarDevice: solarDevice, hasExhibitedExport: false, surplusPoolReachable: solarAvailable,
    });
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: [device], managed_devices: {}, controllable_devices: {},
        price_optimization_settings: {}, capacity_dry_run: true,
        daily_budget_enabled: false,
        ui_hub_market_country: market,
        ui_devices_has_managed_solar: solarDevice, ui_devices_has_exhibited_export: false,
        ui_devices_surplus_pool_reachable: solarAvailable,
        ...(powerSource === null ? {} : { power_source: powerSource }),
        ...startingSettings, ...saved,
      },
      unsetSettings: ['capacity_limit_kw', 'capacity_margin_kw'].filter((key) => !(key in saved)),
      apiHandlers: { 'GET /ui_devices': devices },
    };
  }, { market, solarAvailable, solarDevice, powerSource, startingSettings });
};

const stored = (page: Page, key: string) => page.evaluate((key) => (
  window as unknown as { Homey: { __stub: { getSetting: (key: string) => unknown } } }
).Homey.__stub.getSetting(key), key);

// Homey persists these writes across WebView reloads; the in-memory fixture does not.
const persistSetupFixture = async (page: Page) => {
  await page.evaluate(() => {
    const stub = (window as unknown as { Homey: { __stub: { getSetting: (key: string) => unknown } } }).Homey.__stub;
    const keys = ['managed_devices', 'controllable_devices', 'price_optimization_settings',
      'setup_intent', 'setup_recommendation_dismissals', 'capacity_enabled', 'capacity_period_minutes',
      'capacity_limit_kw', 'capacity_margin_kw'];
    sessionStorage.setItem('setup-saved-settings', JSON.stringify(Object.fromEntries(keys.map((key) => [key, stub.getSetting(key)]))));
  });
};

const reloadSavedSetup = async (page: Page) => {
  await persistSetupFixture(page);
  await page.reload();
};

const choosePump = async (page: Page) => {
  await page.getByRole('switch', { name: 'Manage Pool pump', exact: true }).click();
  await expect.poll(() => stored(page, 'controllable_devices')).toEqual({ 'setup-pump': true });
  await expect(page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
};

for (const market of ['NL', 'BE'] as const) {
  test(`first setup asks why before connecting the meter in ${market} and resumes after reload`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: market === 'NL' ? 320 : 480, height: 900 });
    await seed(page, market, false, true, 'flow', { power_tracker_state: null, pels_status: null });
    await page.goto('/');
    const powerStep = page.locator('#overview-setup-path [data-setup-step="power"]');
    await expect(powerStep).toHaveAttribute('data-setup-status', 'next');
    await powerStep.click();
    await expect(page).toHaveURL(/setup=intent/);
    const question = page.locator('#setup-review-root');
    const solar = 'Use spare solar';
    const battery = 'Coordinate my home battery';
    const quarterHour = 'Limit power peaks';
    const heating = 'Heat in the cheapest hours';
    const prices = 'Schedule devices for cheaper electricity';
    await expect(question.locator('md-outlined-button')).toHaveText([
      ...(market === 'NL' ? [heating, prices, solar, battery, quarterHour] : [quarterHour, heating, prices, solar, battery]),
      'Continue with general setup',
    ]);
    await expect(question).toContainText('Your Flow must send net import, negative when exporting.');
    await expect(page.locator('#stale-data-banner')).toBeHidden();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('setup-intent.png'), fullPage: true, scale: 'css' });
    await question.getByRole('button', { name: 'Back to setup', exact: true }).click();
    await expect(powerStep).toBeVisible();
    expect(await stored(page, 'setup_intent')).toBeUndefined();
    await powerStep.click();
    await expect(page).toHaveURL(/setup=intent/);
    await question.getByRole('button', { name: market === 'NL' ? solar : quarterHour, exact: true }).click();
    await expect(page).toHaveURL(/setup=power/);
    await expect.poll(() => stored(page, 'setup_intent')).toBe(market === 'NL' ? 'solar' : 'quarter-hour');
    expect(await stored(page, 'capacity_period_minutes')).not.toBe(15);
    expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
    expect(await stored(page, 'price_optimization_settings')).toEqual({});

    await page.goBack();
    await expect(powerStep).toBeVisible();
    await expect(page).not.toHaveURL(/setup=intent/);
    await page.goForward();
    await expect(page).toHaveURL(/setup=power/);
    await reloadSavedSetup(page);
    const meterStep = page.locator('#limits-panel .setup-journey');
    await expect(meterStep).toContainText('Connect your meter');
    await expect(meterStep).toContainText('No power readings yet');
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await expect(page.locator('#stale-data-banner')).toBeVisible();
    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    await powerStep.click();
    await expect(page).toHaveURL(/setup=power/);
  });
}

test('an existing owner can change the setup goal without changing their setup', async ({ page }) => {
  await seed(page, 'NL', true, true, 'flow', {
    capacity_dry_run: false, managed_devices: { 'setup-pump': true },
    controllable_devices: { 'setup-pump': true }, capacity_enabled: false,
  });
  await page.goto('/?page=settings/recommendations');
  const keys = ['managed_devices', 'controllable_devices', 'capacity_enabled', 'capacity_period_minutes',
    'capacity_limit_kw', 'capacity_dry_run', 'price_optimization_settings'];
  await expect(page.locator('#setup-setup-path')).toHaveCount(0);
  const previous = await Promise.all(keys.map((key) => stored(page, key)));
  await page.getByRole('button', { name: 'Choose your setup goal', exact: true }).click();
  await page.getByRole('button', { name: 'Coordinate my home battery', exact: true }).click();
  await expect(page.locator('#setup-recommendations-root')).toBeVisible();
  await expect.poll(() => stored(page, 'setup_intent')).toBe('battery');
  expect(await Promise.all(keys.map((key) => stored(page, key)))).toEqual(previous);
  await persistSetupFixture(page);
  await page.goto('/?page=settings/setup-review&setup=review');
  await expect(page.locator('#setup-review-root')).toContainText('Coordinate my home battery');
});

test('a solar home waiting for its first surplus keeps its setup context after reload and Back', async ({ page }) => {
  await seed(page);
  await page.goto('/');
  // Solar has no entry of its own: `Choose what PELS does` offers it once it can act.
  await expect(page.locator('#overview-setup-path')).toBeVisible();
  await expect(page.locator('#overview-setup-path').getByText('Use more of your own solar', { exact: true })).toHaveCount(0);
  await page.goto('/?page=settings/devices&setup=devices');
  await expect(page.locator('#devices-panel .setup-journey').getByText('Check meter', { exact: true })).toHaveCount(0);
  await expect(page.locator('#device-control-legend')).toBeHidden();
  await choosePump(page);
  // The card names no control the device page does not have yet.
  await expect(page.locator('#device-card-list')).not.toContainText('Solar control is available');
  await expect(page.locator('#device-card-list').getByText('Run on solar surplus', { exact: true })).toHaveCount(0);
  await page.locator('#device-card-list').getByText('Device settings', { exact: true }).click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible();
  await expect(page.locator('#device-detail-dump-load-row')).toBeHidden();
  expect(await stored(page, 'price_optimization_settings')).toEqual({});
  await page.locator('#device-detail-close').click();
  await expect(page.locator('#device-detail-overlay')).toBeHidden();
  await reloadSavedSetup(page);
  await expect(page.locator('#devices-panel')).toContainText('Choose one device to start');
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=hardCap/);
  await page.goBack();
  await expect(page).toHaveURL(/setup=devices/);
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(page).not.toHaveURL(/setup=/);
});

test('a Flow meter home waiting for solar is told how the Flow must report it', async ({ page }) => {
  await seed(page, 'NL', false, true, 'flow');
  const note = 'Solar control is available once PELS sees your solar produce more than the home is using. '
    + 'Your Flow must send net import, negative when exporting.';
  // The review tells every such home, with or without a device to choose for.
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await page.locator('#settings-capacity-enabled').click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
  await page.locator('#limits-panel .setup-journey').getByRole('button', { name: 'Review setup', exact: true }).click();
  await expect(page.locator('#setup-review-root')).toContainText(note);
  // `Choose what PELS does` says it once in its header, next to the meter check.
  await page.goto('/?page=settings/devices&setup=goals');
  const header = page.locator('#devices-panel .setup-journey');
  await expect(header).toContainText(note);
  await expect(header.getByText('Check meter', { exact: true })).toBeVisible();
});

test('a solar setup goal explains how to get started before PELS detects any export', async ({ page }) => {
  await seed(page, 'NL', false, false, 'homey_energy', {
    setup_intent: 'solar', managed_devices: { 'setup-pump': true }, capacity_enabled: false,
  });
  await page.goto('/?page=settings/devices&setup=goals');
  await expect(page.locator('#devices-panel .setup-journey')).toContainText(
    'use a whole-home meter that reports grid export',
  );
});

test('an idle metered home can choose a job from Review or deliberately stay in Simulation', async ({ page }, testInfo) => {
  await seed(page, 'NL', true, true, 'flow', {
    managed_devices: { 'setup-pump': true }, controllable_devices: { 'setup-pump': true }, capacity_enabled: false,
  });
  await page.goto('/');
  await page.locator('#simulation-disable-button').click();
  const review = page.locator('#setup-review-root');
  const primary = review.locator('md-filled-button');
  await expect(primary).toHaveText('Choose what PELS does');
  await expect(review.getByRole('button', { name: 'Start managing' })).toBeEnabled();
  for (const width of [320, 480]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await review.screenshot({ path: testInfo.outputPath(`choose-goals-${width}.png`) });
  }
  await primary.click();
  await expect(page).toHaveURL(/setup=goals/);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Review setup' }).click();
  await expect(primary).toHaveText('Choose what PELS does');
  await review.getByRole('button', { name: 'Keep simulating' }).click();
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
});

test('one solar device can be configured without prices and the action reaches its existing control', async ({ page }) => {
  await seed(page, 'NL', true);
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.locator('#limits-panel .setup-journey')).toContainText('Dutch household grid charges depend on connection size');
  await expect(page.locator('#limits-panel .setup-journey')).toContainText('turn off Peak demand target and still use prices and solar');
  await page.locator('#settings-capacity-enabled').click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
  await page.locator('#limits-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=goals/);
  await expect(page.locator('#devices-panel .setup-journey')).not.toContainText('Solar control is available');
  await page.locator('#device-card-list').getByText('Run on solar surplus', { exact: true }).click();
  const row = page.locator('#device-detail-dump-load-row');
  await expect(row).toBeInViewport();
  await page.locator('#device-detail-dump-load-opt').click();
  await expect.poll(async () => {
    const map = await stored(page, 'price_optimization_settings') as Record<string, { surplusWilling?: boolean; enabled?: boolean }>;
    return map['setup-pump'];
  }).toMatchObject({ surplusWilling: true, enabled: false });
  await page.locator('#device-detail-close').click();
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Review setup', exact: true }).click();
  await expect(page.locator('#setup-review-root')).toContainText('Run on solar surplus');
  await expect(page.locator('#setup-review-root')).toContainText('PricesNot needed for your devices');
  await page.getByText('Keep simulating', { exact: true }).click();
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  await page.locator('#simulation-disable-button').click();
  await expect(page.locator('#setup-review-root')).toBeVisible();
});

// A Dutch home with a heat pump and an EV charger and no limit to hold: after
// the required steps, setup offers what PELS can do with them.
const seedHeatPumpAndCharger = async (
  page: Page, managedAtStart = false, exported = false, showPhaseSample = false, priceOnlySetup = false,
) => {
  await page.addInitScript(({ managedAtStart, exported, showPhaseSample, priceOnlySetup }) => {
    const devices = [{
      id: 'setup-heatpump', name: 'Heat pump', zone: 'z-hall', zoneName: 'Hall', available: true,
      deviceClass: 'heater', deviceType: 'temperature', isEvCharger: false,
      isBatteryOrSolar: false, binaryControllable: true, canSetControl: true,
      powerCapable: true, capabilities: ['onoff', 'target_temperature', 'measure_power'],
      targets: [{ name: 'target_temperature', value: 21 }],
      measuredPowerKw: 0, expectedPowerKw: 2, expectedPowerSource: 'measured-peak',
    }, {
      id: 'setup-charger', name: 'Car charger', zone: 'z-garage', zoneName: 'Garage', available: true,
      deviceClass: 'evcharger', deviceType: 'onoff', isEvCharger: true,
      isBatteryOrSolar: false, binaryControllable: true, canSetControl: true, controlModel: 'binary_power',
      powerCapable: true, capabilities: ['onoff', 'evcharger_charging', 'measure_power'], targets: [],
      measuredPowerKw: 0, expectedPowerKw: 7, expectedPowerSource: 'load-setting',
    }];
    if (priceOnlySetup) devices.push({ ...devices[0], id: 'setup-bedroom', name: 'Bedroom heater' });
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: unknown;
      Homey: { __stub: { getSetting: (key: string) => unknown } };
    };
    const managed = () => (w.Homey.__stub.getSetting('managed_devices') ?? {}) as Record<string, boolean>;
    const all = managedAtStart ? Object.fromEntries(devices.map((device) => [device.id, true])) : {};
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: devices, managed_devices: all, controllable_devices: all,
        price_optimization_settings: {}, capacity_dry_run: true, capacity_enabled: false,
        daily_budget_enabled: false,
        ...(priceOnlySetup ? {
          power_tracker_state: null, pels_status: null,
          plan_snapshot: {
            generatedAtMs: Date.now(), meta: { operatingMode: 'price_only', generation: 1, powerIsMeasured: false },
            devices: [{ id: 'setup-heatpump', name: 'Heat pump', controllable: true, available: true,
              isEvCharger: false, priceOnlyJob: 'temperature', status: {
                cardKind: 'temperature', kind: 'active', tone: 'active', label: 'Heating',
                powerText: null, powerVariant: 'expected', factText: 'Target 22 °C', limited: false,
                wouldLimit: false, canEaseOff: false, controlOffDrawing: false, holdCause: null,
                reason: { text: 'Cheap electricity' }, rail: null, reading: null,
              } }],
          },
          ui_price_timeline: { state: 'ready', priceUnit: 'SEK', hasExportPrice: false,
            lines: { average: 1, cheapAtOrBelow: 0.75, expensiveFrom: 1.25 },
            periods: [{ startsAt: new Date(Date.now() - 60_000).toISOString(),
              durationMinutes: 15, importPrice: 0.50, level: 'cheap' }] },
        } : {}),
        // Homey Energy, chosen and with prices: the Prices step has nothing to ask.
        price_scheme: 'homey',
        homey_prices_today: { dateKey: new Date().toISOString().slice(0, 10), pricesByHour: { 0: 0.21, 1: 0.2 } },
        ui_hub_market_country: priceOnlySetup ? 'SE' : 'NL',
        ui_devices_has_managed_solar: false, ui_devices_has_exhibited_export: exported,
        ui_devices_surplus_pool_reachable: false,
      },
      unsetSettings: ['capacity_limit_kw', 'capacity_margin_kw'],
      apiHandlers: {
        ...(showPhaseSample ? {
          'GET /ui_power': () => {
            const atMs = Date.now();
            return {
              tracker: { lastTimestamp: atMs, lastPowerW: 1600 },
              readings: { state: 'received', lastPowerUpdateMs: atMs },
              status: { state: 'live', status: { powerNowKw: 1.6 } },
              phaseLoad: {
                state: 'none',
                meterCapabilityIds: ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'],
                phasesRecognised: true,
                measuredCurrent: { phase: 'L2', amps: 9.1, atMs },
              },
              capacityScalars: {
                state: 'resolved',
                scalars: {
                  capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10,
                  marginKw: 0.2, dryRun: true, periodMinutes: 60, followMonthPeak: false,
                },
              },
              hardCapConfiguration: { state: 'resolved', configured: false },
            };
          },
        } : {}),
        'GET /ui_devices': () => ({
          devices: devices.map((device) => ({ ...device, managed: managed()[device.id] === true }))
            .sort((a, b) => Number(b.managed) - Number(a.managed)),
          chargerPhasePresets: { state: 'resolved', presets: {} },
          hasManagedSolarDevice: false, hasExhibitedExport: exported, surplusPoolReachable: false,
        }),
      },
    };
  }, { managedAtStart, exported, showPhaseSample, priceOnlySetup });
};

test('a home with only prices can set up heating and review it without a meter', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await seedHeatPumpAndCharger(page, false, false, false, true);
  await page.goto('/');
  await page.getByRole('button', { name: 'Start with electricity prices' }).click();
  await page.getByRole('button', { name: 'Heat in the cheapest hours', exact: true }).click();
  await expect(page).toHaveURL(/setup=devices/);
  expect(await stored(page, 'main_power_control_mode')).toEqual({ mode: 'price_only', generation: 1 });
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  await expect(page.locator('#stale-data-banner')).toBeHidden();
  await page.getByRole('switch', { name: 'Manage Heat pump', exact: true }).click();
  await page.getByRole('switch', { name: 'Manage Bedroom heater', exact: true }).click();
  const journey = page.locator('#devices-panel .setup-journey');
  await journey.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=goals/);
  await page.getByRole('switch', { name: 'Price-based control for Heat pump', exact: true }).click();
  await page.getByRole('switch', { name: 'Price-based control for Bedroom heater', exact: true }).click();
  await journey.getByRole('button', { name: 'Review setup', exact: true }).click();
  await expect(page.locator('#setup-review-root')).toContainText('Price-based control on');
  await expect(page.locator('#setup-review-root')).not.toContainText('Connect your meter');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator('#setup-review-root')).toContainText('Target 22 °C');
  await expect(page.locator('#setup-review-root')).toContainText('Electricity is cheap now');
  await expect(page.locator('#setup-review-root')).toContainText('Bedroom heater');
  await expect(page.locator('#setup-review-root')).toContainText('Waiting for a current price plan for this device.');
  await expect(page.locator('#setup-review-root')).toContainText('PELS will manage each waiting device');
  await page.getByRole('button', { name: 'Start managing', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_dry_run')).toBe(false);
  await expect(page.locator('#plan-redesign-surface')).toContainText('Electricity is cheap now');
  await page.locator('#plan-redesign-surface').getByRole('button', { name: 'View prices' }).click();
  await expect(page.locator('#electricity-prices-panel')).not.toContainText('Awaiting prices');
  await page.getByRole('tab', { name: 'Usage' }).click();
  await expect(page.locator('#usage-panel .meter-required-note')).toBeVisible();
  await page.getByRole('tab', { name: 'Budget' }).click();
  await expect(page.locator('#budget-panel .meter-required-note')).toBeVisible();

});

test('a home without a meter runs a device on solar surplus and sets the power to keep for the house', async ({ page }) => {
  await seed(page, 'NL', true, true, null, {
    main_power_control_mode: { mode: 'price_only', generation: 1 }, capacity_dry_run: false,
    managed_devices: { 'setup-pump': true }, capacity_limit_kw: 10, capacity_margin_kw: 0.2,
  });
  await page.goto('/');
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="devices"]').click();
  await page.getByRole('button', { name: 'Open settings for Pool pump', exact: true }).click();
  const row = page.locator('#device-detail-dump-load-row');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  await expect(page.locator('#device-detail-dump-load-power-limit-hint')).toBeHidden();
  await page.locator('#device-detail-dump-load-opt').click();
  await expect.poll(async () => (
    await stored(page, 'price_optimization_settings') as Record<string, unknown>
  )['setup-pump']).toMatchObject({ surplusWilling: true, enabled: false });
  await page.locator('#device-detail-close').click();
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  const reserve = page.locator('#main-operating-mode').getByLabel('Power to keep for the house (W)');
  await reserve.scrollIntoViewIfNeeded();
  await expect(reserve).toHaveValue('500');
  await reserve.fill('800');
  await reserve.press('Tab');
  await expect.poll(() => stored(page, 'solar_house_reserve_w')).toBe(800);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a home without a meter sends an unmetered relay to Homey for its power, never to a last resort', async ({ page }) => {
  await seedHeatPumpAndCharger(page, false, false, false, true);
  await page.addInitScript(() => {
    const { settings } = (window as unknown as { __PELS_HOMEY_STUB__: { settings: Record<string, unknown> } }).__PELS_HOMEY_STUB__;
    const devices = settings.target_devices_snapshot as Record<string, unknown>[];
    devices.push({ id: 'relay', name: 'Water heater relay', available: true, deviceClass: 'socket', deviceType: 'onoff',
      targets: [], capabilities: ['onoff'], binaryControllable: true, powerCapable: false, isEvCharger: false,
      isBatteryOrSolar: false, batteryControl: 'not_battery', expectedPowerKw: 1, expectedPowerSource: 'default' });
    settings.controllable_devices = { relay: true };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Start with electricity prices' }).click();
  await page.getByRole('button', { name: 'Heat in the cheapest hours', exact: true }).click();
  await expect(page.locator('#devices-panel')).toContainText(
    'PELS can run it in the cheapest hours once “Energy used when on” is set in Homey.',
  );
  await page.getByRole('switch', { name: 'Manage Water heater relay', exact: true }).click();
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=goals/);
  const relay = page.locator('.setup-journey__device[data-device-id="relay"]');
  await expect(relay).toContainText('Set “Energy used when on” in Homey.');
  await relay.getByRole('button', { name: 'Device settings for Water heater relay' }).click();
  await expect(page.locator('#device-detail-homey-energy-setup')).toBeVisible();
  await expect(page.locator('#device-detail-controllable-row, #device-detail-last-resort').filter({ visible: true })).toHaveCount(0);
});

test('a home battery nobody turned on does not hide the start with prices', async ({ page }) => {
  await seedHeatPumpAndCharger(page, false, false, false, true);
  await page.addInitScript(() => {
    const { settings } = (window as unknown as { __PELS_HOMEY_STUB__: { settings: Record<string, unknown> } }).__PELS_HOMEY_STUB__;
    const devices = settings.target_devices_snapshot as Record<string, unknown>[];
    devices.push({ ...devices[0], id: 'setup-battery', name: 'Home battery', deviceClass: 'battery',
      deviceType: 'onoff', isBatteryOrSolar: true, batteryControl: 'drivable', targets: [], capabilities: ['measure_battery'] });
    settings.managed_devices = { 'setup-battery': true };
  });
  await page.goto('/');
  await expect(page.locator('#overview-setup-path')).not.toContainText('Review price-only setup');
  await page.getByRole('button', { name: 'Start with electricity prices' }).click();
  await page.getByRole('button', { name: 'Heat in the cheapest hours', exact: true }).click();
  await expect(page).toHaveURL(/setup=devices/);
  expect(await stored(page, 'main_power_control_mode')).toEqual({ mode: 'price_only', generation: 1 });
  const next = page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true });
  await expect(next).toBeDisabled();
  await page.getByRole('switch', { name: 'Manage Heat pump', exact: true }).click();
  await next.click();
  await expect(page).toHaveURL(/setup=goals/);
  await expect(page.locator('#devices-panel')).toContainText('Price-based control');
});

test('a new Swedish home without a meter or grid tariff sets up spot prices and reaches the review', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await seedHeatPumpAndCharger(page, false, false, false, true);
  // A new install in Sweden: no saved price source, so PELS assumes the Swedish one,
  // which needs only the price area Homey Energy suggests.
  await page.addInitScript(() => {
    const stub = (window as unknown as { __PELS_HOMEY_STUB__: {
      settings: Record<string, unknown>; unsetSettings: string[]; priceSetupSuggestion?: unknown;
    } }).__PELS_HOMEY_STUB__;
    delete stub.settings.price_scheme;
    delete stub.settings.homey_prices_today;
    stub.unsetSettings.push('price_scheme', 'price_area', 'provider_surcharge', 'norway_price_model',
      'nettleie_fylke', 'nettleie_orgnr', 'nettleie_tariffgruppe');
    stub.priceSetupSuggestion = {
      gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'none' },
      swedenPriceArea: { kind: 'from_homey_energy', area: 'SE3' },
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Start with electricity prices' }).click();
  await page.getByRole('button', { name: 'Heat in the cheapest hours', exact: true }).click();

  await expect(page).toHaveURL(/setup=prices/);
  const prices = page.locator('#electricity-prices-panel');
  await expect(prices.getByRole('switch', { name: 'Include grid tariff' })).not.toBeChecked();
  await prices.getByRole('button', { name: 'Use this', exact: true }).click();
  await expect.poll(() => stored(page, 'sweden_price_area')).toBe('SE3');
  expect(await stored(page, 'sweden_tariff')).toBeUndefined();
  await prices.locator('.setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=devices/);
  await page.getByRole('switch', { name: 'Manage Heat pump', exact: true }).click();
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=goals/);
  await page.getByRole('switch', { name: 'Price-based control for Heat pump', exact: true }).click();
  await page.locator('#devices-panel .setup-journey')
    .getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText('Sweden · SE3 · spot price without grid tariff');
  await expect(review).not.toContainText('Connect your meter');
  await expect(review.getByRole('button', { name: 'Start managing', exact: true })).toBeEnabled();
  expect(await stored(page, 'main_power_control_mode')).toEqual({ mode: 'price_only', generation: 1 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a returning metered home reviews protections and keeps simulation while enrolling', async ({ page }) => {
  await seedHeatPumpAndCharger(page, true, false, false, true);
  await page.goto('/');
  await page.getByRole('button', { name: 'Review price-only setup' }).click();
  const mode = page.locator('#main-operating-mode');
  await mode.getByRole('button', { name: 'Use prices without a meter' }).click();
  await expect(mode).toContainText('pauses peak demand, grid import and main fuse limits');
  await mode.getByRole('button', { name: 'Cancel' }).click();
  expect(await stored(page, 'main_power_control_mode')).toBeUndefined();
  await mode.getByRole('button', { name: 'Use prices without a meter' }).click();
  await mode.getByRole('button', { name: 'Confirm change' }).click();
  await expect(page).toHaveURL(/setup=goals/);
  expect(await stored(page, 'main_power_control_mode')).toEqual({ mode: 'price_only', generation: 1 });
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
});

// The phase reading names its time in the browser's locale, so this test pins one.
test.describe('in a pinned locale', () => {
  test.use({ locale: 'en-GB', timezoneId: 'Europe/Oslo' });

  test('setup offers what PELS can do before the review, and the review names it', async ({ page }, testInfo) => {
    await seedHeatPumpAndCharger(page, false, false, true);
    await page.goto('/?page=settings/devices&setup=devices');
    await expect(page.locator('#devices-panel .setup-journey')).toContainText('Step 2 of 4');
    const deviceCards = page.locator('#device-card-list .setup-journey__device');
    await expect(deviceCards).toHaveText([/Car charger.*EV Charger · Garage · 0 kW/, /Heat pump.*Heater · Hall · 0 kW/]);
    await page.getByRole('switch', { name: 'Manage Heat pump', exact: true }).click();
    await expect(deviceCards).toHaveText([/Car charger/, /Heat pump/]);
    await page.getByRole('switch', { name: 'Manage Car charger', exact: true }).click();
    await expect.poll(() => stored(page, 'managed_devices')).toEqual({ 'setup-heatpump': true, 'setup-charger': true });
    const devicesHeader = page.locator('#devices-panel .setup-journey');
    await devicesHeader.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(page).toHaveURL(/setup=hardCap/);
    const limitsHeader = page.locator('#limits-panel .setup-journey');
    await expect(limitsHeader).toContainText('Set your main fuse so PELS can keep charging and heating at the same time from tripping it.');
    await expect(limitsHeader).toContainText('Your meter reports three phases, so check Connection.');
    await expect(limitsHeader).toContainText(/The highest phase current at \d{2}:\d{2} was 9\.1 A on L2\./);
    await expect(page.getByRole('switch', { name: 'Main fuse', exact: true })).toBeVisible();
    for (const width of [320, 480]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`optional-main-fuse-${width}.png`), scale: 'css', fullPage: true });
    }
    await limitsHeader.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(page).toHaveURL(/setup=goals/);
    const header = page.locator('#devices-panel .setup-journey');
    await expect(header).toContainText('Choose what PELS does');
    await expect(header.getByRole('button', { name: 'Review setup', exact: true })).toBeEnabled();
    const picker = page.locator('#device-card-list');
    await expect(picker.locator('[data-device-id="setup-charger"]').getByText('New smart task', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('goals.png'), scale: 'css', fullPage: true });
    await page.getByRole('switch', { name: 'Price-based control for Heat pump', exact: true }).click();
    await expect.poll(async () => {
      const map = await stored(page, 'price_optimization_settings') as Record<string, { enabled?: boolean }>;
      return map['setup-heatpump']?.enabled;
    }).toBe(true);

    // With Power limits off and no solar the order decides nothing yet, so setup
    // skips the priority step and goes on to the review; the order stays in Modes.
    await header.getByRole('button', { name: 'Review setup', exact: true }).click();
    await expect(page).not.toHaveURL(/setup=priorities/);
    const review = page.locator('#setup-review-root');
    await expect(review).toContainText('Power limits off');
    await expect(review).toContainText('Price-based control on');
    await expect(review).toContainText('Nothing for PELS to do yet');
    await expect(review).not.toContainText('Power-limit control on');
    await page.screenshot({ path: testInfo.outputPath('review.png'), scale: 'css', fullPage: true });
  });
});

// Varying 15-minute prices, and the charger as a Smart task charger once it is managed.
const seedQuarterHourCharger = async (page: Page) => {
  await seedHeatPumpAndCharger(page);
  await page.addInitScript(() => {
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: { settings: Record<string, unknown>; apiHandlers: Record<string, () => unknown> };
      Homey: { __stub: { getSetting: (key: string) => unknown } };
    };
    const startsAt = Date.now() - 60_000;
    Object.assign(w.__PELS_HOMEY_STUB__.settings, {
      ev_charging_session_smoothing: {},
      setup_recommendation_dismissals: {},
      ui_price_timeline: { state: 'ready', priceUnit: 'kr/kWh', hasExportPrice: false,
        lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
        periods: [1.1, 0.7, 1.3, 0.9].map((importPrice, index) => ({
          startsAt: new Date(startsAt + index * 15 * 60_000).toISOString(),
          durationMinutes: 15, importPrice, level: 'normal',
        })) },
    });
    w.__PELS_HOMEY_STUB__.apiHandlers['GET /ui_smart_task_devices'] = () => {
      const managed = (w.Homey.__stub.getSetting('managed_devices') ?? {}) as Record<string, boolean>;
      return { state: 'ready', devices: managed['setup-charger'] ? [{
        deviceId: 'setup-charger', deviceName: 'Car charger', group: 'ev_charger', kind: 'ev_soc',
        unitSymbol: '%', goalMin: 1, goalMax: 100, goalStep: 1, otherGoals: [],
        defaultGoal: 80, currentValue: 40, offersQuickTargets: true, supportsLimitLowerPriority: true,
      }] : [] };
    };
  });
};

test('managing a charger in setup on 15-minute prices avoids charging breaks until switched off', async ({ page }) => {
  await seedQuarterHourCharger(page);
  await page.goto('/?page=settings/devices&setup=devices');
  const card = page.locator('#device-card-list [data-device-id="setup-charger"]');
  const breaks = page.getByRole('switch', { name: 'Avoid charging breaks for Car charger', exact: true });
  const manage = page.getByRole('switch', { name: 'Manage Car charger', exact: true });
  await expect(manage).toBeEnabled();
  await expect(card).not.toContainText('Avoid charging breaks');

  await manage.click();
  await expect.poll(() => stored(page, 'ev_charging_session_smoothing')).toEqual({ 'setup-charger': true });
  await expect(breaks).toBeChecked();
  await expect(card).toContainText('Charges in one go when that costs little extra. Each break can make the car heat its battery again.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await breaks.click();
  await expect.poll(() => stored(page, 'ev_charging_session_smoothing')).toEqual({});
  await expect.poll(() => stored(page, 'setup_recommendation_dismissals')).toEqual({ 'charging-breaks:setup-charger': 1 });
  await expect(breaks).not.toBeChecked();

  // Off is final: managing the charger again does not turn it back on.
  await manage.click();
  await expect.poll(() => stored(page, 'managed_devices')).toEqual({ 'setup-charger': false });
  await expect(breaks).toBeHidden();
  await manage.click();
  await expect.poll(() => stored(page, 'managed_devices')).toEqual({ 'setup-charger': true });
  await expect(breaks).toBeVisible();
  await expect(breaks).not.toBeChecked();
  expect(await stored(page, 'ev_charging_session_smoothing')).toEqual({});
});

const seedModeReview = async (page: Page, temperatureControlMode: 'mode' | 'external' = 'mode') => {
  await seedHeatPumpAndCharger(page, true);
  await page.addInitScript((temperatureControlMode) => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: { settings: Record<string, unknown> } };
    Object.assign(w.__PELS_HOMEY_STUB__.settings, {
      operating_mode: 'Home',
      mode_device_targets: { Home: { 'setup-heatpump': 23 }, Night: { 'setup-heatpump': 18 } },
      capacity_priorities: {
        Home: { 'setup-charger': 1, 'setup-heatpump': 2 },
        Night: { 'setup-heatpump': 1, 'setup-charger': 2 },
      },
      controllable_devices: { 'setup-heatpump': false, 'setup-charger': false },
      temperature_control_modes: { 'setup-heatpump': temperatureControlMode },
    });
  }, temperatureControlMode);
};

test('simulation review names active mode targets and priorities rather than the edited mode', async ({ page }, testInfo) => {
  await seedModeReview(page);
  await page.goto('/?page=settings/modes');
  await page.locator('#mode-select').click();
  await page.getByRole('option', { name: 'Night', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Target temperature for Heat pump' })).toHaveValue('18');
  await expect(page.locator('#priority-list')).toContainText('No temperature target');
  await expect(page.locator('#priority-list')).not.toContainText('On/off only');
  await page.locator('#simulation-disable-button').click();
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText('Active modeHome');
  const rows = review.locator('.setup-journey__review-device');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Car charger');
  await expect(rows.nth(0)).toContainText('Priority 1');
  await expect(rows.nth(0)).not.toContainText('Mode target');
  const heater = review.locator('[data-device-id="setup-heatpump"]');
  await expect(heater).toContainText('Priority 2');
  await expect(heater).toContainText('Mode target: 23 °C');
  await expect(heater).toContainText('Follows mode temperatures');
  await expect(heater).not.toContainText('Nothing for PELS to do yet');
  await expect(heater).not.toContainText('Power-limit control on');
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('simulation-review-480.png'), fullPage: true, scale: 'css' });
  await page.setViewportSize({ width: 320, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('simulation-review-320.png'), fullPage: true, scale: 'css' });
});

test('simulation review does not promise mode temperatures when the owner keeps external changes', async ({ page }) => {
  await seedModeReview(page, 'external');
  await page.goto('/?page=settings/setup-review&setup=review');
  const heater = page.locator('#setup-review-root [data-device-id="setup-heatpump"]');
  await expect(heater).toContainText('Nothing for PELS to do yet');
  await expect(heater).not.toContainText('Follows mode temperatures');
  await expect(heater).not.toContainText('Mode target');
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
});

test('simulation review withdraws mode metadata when the Main catalog cannot be read', async ({ page }) => {
  await seedModeReview(page);
  await page.goto('/?page=settings/setup-review&setup=review');
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText('Mode target: 23 °C');
  await page.evaluate(() => {
    type Callback = (error: Error | null, value?: unknown) => void;
    const w = window as unknown as {
      Homey: { get: (key: string, cb: Callback) => void; __stub: { emitSettingsSet: (key: string) => void } };
    };
    const get = w.Homey.get;
    w.Homey.get = (key, cb) => key === 'capacity_priorities' ? cb(new Error('Offline')) : get(key, cb);
    w.Homey.__stub.emitSettingsSet('capacity_priorities');
  });
  await expect(review).not.toContainText('Active mode');
  await expect(review).not.toContainText('Mode target');
  await expect(review.locator('.setup-journey__review-device')).not.toContainText(['Priority 1', 'Priority 2']);
  await expect(review).not.toContainText('Follows mode temperatures');
  await expect(review).not.toContainText('Nothing for PELS to do yet');
});

test('pending priorities remain offered after leaving, and explicit Continue skips them without looping', async ({ page }) => {
  // With Power limits off the order decides only who gets spare solar first, so
  // the step is offered in a home that has exported solar.
  await seedHeatPumpAndCharger(page, true, true);
  await page.goto('/?page=settings/devices&setup=goals');
  await expect(page.locator('#devices-panel .setup-journey')).toContainText('Choose what PELS does');
  await page.evaluate(() => {
    type Callback = (error: Error | null, value?: unknown) => void;
    const w = window as unknown as {
      Homey: { get: (key: string, callback: Callback) => void; __stub: { emitSettingsSet: (key: string) => void } };
      releaseModeReads: Array<() => void>;
      failModeReads: boolean;
    };
    const get = w.Homey.get;
    w.failModeReads = true;
    w.releaseModeReads = [];
    w.Homey.get = (key, callback) => {
      if (key !== 'capacity_priorities') { get(key, callback); return; }
      if (w.failModeReads) { callback(new Error('offline')); return; }
      w.releaseModeReads.push(() => get(key, callback));
    };
    w.Homey.__stub.emitSettingsSet('capacity_priorities');
  });
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('.settings-nav-card[data-settings-target="modes"]').click();
  await expect(page.locator('#priority-empty')).toContainText('Modes couldn’t be loaded.');
  await page.evaluate(() => { (window as unknown as { failModeReads: boolean }).failModeReads = false; });
  await page.goBack();
  await page.goBack();
  const goals = page.locator('#devices-panel .setup-journey');
  await goals.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=priorities/);
  await expect(page.locator('#priority-empty')).toHaveText('Loading priorities…');
  await page.goBack();
  await goals.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=priorities/);
  const priorities = page.locator('#modes-panel .setup-journey');
  await expect(priorities).toContainText('Choose what gets spare solar first');
  await expect(priorities).toContainText('the top device gets spare solar first.');
  await priorities.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=review/);
  await page.evaluate(() => {
    const w = window as unknown as { releaseModeReads: Array<() => void> };
    w.releaseModeReads.forEach((release) => release());
  });
  await expect(page.locator('#setup-review-root')).toBeVisible();
});

test('New smart task in setup opens the flow on the Smart tasks page', async ({ page }) => {
  await seedHeatPumpAndCharger(page, true);
  await page.goto('/?page=settings/devices&setup=goals');
  await page.locator('#device-card-list [data-device-id="setup-charger"]').getByText('New smart task', { exact: true }).click();
  await expect(page.locator('#smart-task-create-root')).toBeVisible();
});

test('Flemish period advice changes only the period and respects dismissal', async ({ page }) => {
  await seed(page, 'BE');
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  await expect(header.getByText('Use 15-minute average', { exact: true })).toBeVisible();
  await expect(header.getByText('Turn off Peak demand target', { exact: true })).toHaveCount(0);
  expect(await stored(page, 'capacity_period_minutes')).not.toBe(15);
  await header.getByText('Dismiss', { exact: true }).click();
  await expect(header.getByText('Use 15-minute average', { exact: true })).toHaveCount(0);
  await reloadSavedSetup(page);
  await expect(header.getByText('Use 15-minute average', { exact: true })).toHaveCount(0);
  await page.locator('#settings-capacity-period').evaluate((element) => {
    (element as HTMLElement & { value: string }).value = '15';
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect.poll(() => stored(page, 'capacity_period_minutes')).toBe(15);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await expect(header.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await expect(page.locator('#settings-capacity-monthly-peak')).toContainText('No completed quarter yet');
});

test('the power peaks goal outside Belgium keeps the hourly average without a 15-minute offer', async ({ page }) => {
  await seed(page, 'NO', false, false, null, { setup_intent: 'quarter-hour' });
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  await expect(header.getByRole('button', { name: /^Keep / })).toBeVisible();
  await expect(header).not.toContainText('15-minute');
  await expect(header.getByRole('button', { name: 'Use 15-minute average', exact: true })).toHaveCount(0);
  expect(await stored(page, 'capacity_period_minutes')).not.toBe(15);
});

test('the power peaks goal in Belgium offers the 15-minute average, shows the measured peak and retries a cap save independently', async ({ page }, testInfo) => {
  await seed(page, 'BE', false, false, null, {
    setup_intent: 'quarter-hour', capacity_follow_month_peak: true,
    ui_current_month_quarter_peak_kw: 11.2, ui_current_month_quarter_peak_source: 'meter',
  });
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  await expect(header).toContainText('In Flanders? Use the 15-minute average for measured peaks.');
  await header.getByRole('button', { name: 'Use 15-minute average', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_period_minutes')).toBe(15);
  const peak = page.locator('#settings-capacity-monthly-peak');
  await expect(peak).toBeVisible();
  await expect(peak).toContainText('11.20 kW');
  await expect(peak).toContainText('Reported by your meter.');
  await expect(page.locator('#settings-capacity-reaction-label')).toContainText('This month PELS holds 11.2 kW');
  await page.screenshot({ path: testInfo.outputPath('quarter-hour-setup.png'), fullPage: true, scale: 'css' });
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();

  await page.evaluate(() => {
    const { Homey } = window as unknown as {
      Homey: { set: (key: string, value: unknown, cb: (error?: Error) => void) => void };
    };
    const set = Homey.set;
    let fail = true;
    Homey.set = (key, value, cb) => {
      if (key === 'capacity_limit_kw' && fail) {
        fail = false;
        cb(new Error('Offline. Try again.'));
        return;
      }
      set(key, value, cb);
    };
  });
  const keep = header.getByRole('button', { name: 'Keep 10 kW', exact: true });
  await keep.click();
  await expect(page.locator('#toast')).toContainText('Offline. Try again.');
  expect(await stored(page, 'capacity_period_minutes')).toBe(15);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await expect(header.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await keep.click();
  await expect.poll(() => stored(page, 'capacity_limit_kw')).toBe(10);
});

test('Set main fuse beside an unchosen peak demand target leaves Keep / Change for the owner', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await seed(page, 'DE', false, false, null, { capacity_enabled: true });
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/setup=hardCap/);
  const header = page.locator('#limits-panel .setup-journey');
  await expect(header.getByRole('button', { name: 'Keep 10 kW', exact: true })).toBeVisible();
  await header.getByRole('button', { name: 'Set main fuse', exact: true }).click();
  const fuse = page.locator('#limits-panel').getByRole('textbox', { name: 'Fuse size per phase', exact: true });
  await expect(fuse).toBeFocused();
  await fuse.fill('20');
  await fuse.press('Tab');
  await expect.poll(() => stored(page, 'main_fuse_amps')).toBe(20);
  expect(await stored(page, 'main_fuse_supply')).toBe('three_phase_neutral');
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await expect(header.getByRole('button', { name: 'Keep 10 kW', exact: true })).toBeVisible();
  await expect(header).not.toContainText('grid import limit');
});

test('the Dutch Limits step turns off Peak demand target in one tap without confirming the peak demand target', async ({ page }) => {
  await seed(page, 'NL');
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  await expect(header).toContainText('Dutch household grid charges depend on connection size');
  await expect(header.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await header.getByRole('button', { name: 'Turn off Peak demand target', exact: true }).click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await expect.poll(() => page.locator('#settings-capacity-enabled').evaluate(
    (element) => (element as HTMLElement & { selected: boolean }).selected,
  )).toBe(false);
  await expect(header.getByText('Turn off Peak demand target', { exact: true })).toHaveCount(0);
  await expect(header.getByRole('button', { name: 'Review setup', exact: true })).toBeEnabled();
});

test('the Dutch Peak demand target action retries a failed save', async ({ page }) => {
  await seed(page, 'NL');
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  const action = header.getByRole('button', { name: 'Turn off Peak demand target', exact: true });
  await expect(action).toBeVisible();
  await page.evaluate(() => {
    const homey = (window as unknown as { Homey: { set: (key: string, value: unknown, cb: (error?: Error) => void) => void } }).Homey;
    const original = homey.set;
    let fail = true;
    homey.set = (key, value, cb) => {
      if (key === 'capacity_enabled' && fail) { fail = false; cb(new Error('Offline. Try again.')); return; }
      original(key, value, cb);
    };
  });
  await action.click();
  await expect(header.getByRole('alert')).toContainText('Offline');
  expect(await stored(page, 'capacity_enabled')).not.toBe(false);
  await expect.poll(() => page.locator('#settings-capacity-enabled').evaluate(
    (element) => (element as HTMLElement & { selected: boolean }).selected,
  )).toBe(true);
  await action.click();
  await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
  await expect(action).toHaveCount(0);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
});

test('the Flemish period action retries a failed save without confirming the peak demand target', async ({ page }) => {
  await seed(page, 'BE');
  await page.goto('/?page=settings/devices&setup=devices');
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
  const header = page.locator('#limits-panel .setup-journey');
  const action = header.getByRole('button', { name: 'Use 15-minute average', exact: true });
  await expect(action).toBeVisible();
  await page.evaluate(() => {
    const homey = (window as unknown as { Homey: { set: (key: string, value: unknown, cb: (error?: Error) => void) => void } }).Homey;
    const original = homey.set;
    let fail = true;
    homey.set = (key, value, cb) => {
      if (key === 'capacity_period_minutes' && fail) { fail = false; cb(new Error('Offline. Try again.')); return; }
      original(key, value, cb);
    };
  });
  await action.click();
  await expect(header.getByRole('alert')).toContainText('Offline');
  expect(await stored(page, 'capacity_period_minutes')).not.toBe(15);
  await action.click();
  await expect.poll(() => stored(page, 'capacity_period_minutes')).toBe(15);
  await expect(action).toHaveCount(0);
  expect(await stored(page, 'capacity_limit_kw')).toBeUndefined();
  await expect(header.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
});

test('activation waits for an explicit action, reports failure, and retries without duplicate writes', async ({ page }) => {
  await page.goto('/');
  await page.locator('#simulation-disable-button').click();
  await expect(page.locator('#setup-review-root')).toContainText('Simulation mode is on');
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  await page.evaluate(() => {
    const homey = (window as unknown as { Homey: { set: (key: string, value: unknown, cb: (error?: Error) => void) => void } }).Homey;
    const original = homey.set;
    let fail = true;
    homey.set = (key, value, cb) => {
      if (key === 'capacity_dry_run' && fail) { fail = false; cb(new Error('Offline. Try again.')); return; }
      original(key, value, cb);
    };
  });
  await page.getByText('Start managing', { exact: true }).click();
  await expect(page.locator('#setup-review-root [role="alert"]')).toContainText('Offline');
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  await page.getByText('Start managing', { exact: true }).click();
  await expect(page.locator('#overview-panel')).toBeVisible();
  expect(await stored(page, 'capacity_dry_run')).toBe(false);
});


test('missing readings offer Fluvius help without exposing unrelated limit settings', async ({ page }) => {
  await seed(page, 'BE');
  await page.addInitScript(() => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: { settings: Record<string, unknown> } };
    w.__PELS_HOMEY_STUB__.settings.power_tracker_state = null;
    w.__PELS_HOMEY_STUB__.settings.pels_status = null;
  });
  await page.goto('/?page=settings/limits&setup=power');
  await expect(page.getByText('Activate the Fluvius P1 port', { exact: true })).toBeVisible();
  await expect(page.locator('#settings-power-source')).toBeVisible();
  await expect(page.locator('#settings-limits-form')).toBeHidden();
  await expect(page.locator('#limits-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  await expect(page.locator('#limits-meter-setup-note')).toBeVisible();
  await expect(page.locator('#settings-limits-form')).toBeHidden();
});

test('a Homey without devices says so instead of offering support or warning about the meter', async ({ page }) => {
  await seed(page, 'NL', false, false);
  await page.addInitScript(() => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: {
      settings: Record<string, unknown>; apiHandlers: Record<string, () => unknown>;
    } };
    Object.assign(w.__PELS_HOMEY_STUB__.settings, {
      target_devices_snapshot: [], power_tracker_state: null, pels_status: null,
    });
    w.__PELS_HOMEY_STUB__.apiHandlers['GET /ui_devices'] = () => ({
      devices: [], homeyHasNoDevices: true, chargerPhasePresets: { state: 'resolved', presets: {} },
    });
  });
  for (const url of ['/?page=settings/devices', '/?page=settings/devices&setup=devices', '/?page=settings/devices&setup=goals']) {
    await page.goto(url);
    await expect(page.locator('#no-homey-devices')).toHaveText(
      'Homey lists no devices for PELS. Add devices in Homey. '
      + 'If your Homey lets you choose which devices an app can use, allow them for PELS.',
    );
    await expect(page.locator('#missing-device-card')).toBeHidden();
    await expect(page.locator('#empty-state')).toBeHidden();
    await expect(page.locator('#device-card-list')).toBeEmpty();
    await expect(page.locator('#stale-data-banner')).toBeHidden();
  }
});

test('unavailable home membership offers a retry instead of claiming there are no suitable devices', async ({ page }) => {
  await seed(page);
  await page.addInitScript(() => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: { apiHandlers: Record<string, () => unknown> } };
    w.__PELS_HOMEY_STUB__.apiHandlers['GET /ui_homes'] = () => ({ configDegraded: true });
  });
  await page.goto('/?page=settings/devices&setup=devices');
  const picker = page.locator('#device-card-list');
  await expect(picker).toContainText('Device setup could not be read.');
  await expect(picker).not.toContainText('No suitable devices');
  await page.evaluate(() => {
    const stub = (window as unknown as { Homey: { __stub: { clearApiHandler: (key: string) => void } } }).Homey.__stub;
    stub.clearApiHandler('GET /ui_homes');
  });
  await picker.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('switch', { name: 'Manage Pool pump', exact: true })).toBeVisible();
});

for (const [width, mobile] of [[320, true], [390, false], [480, true]] as const) {
  test.describe(`setup at ${width}px ${mobile ? 'mobile' : 'desktop'}`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
    test('keeps setup actions and device controls usable', async ({ page }, testInfo) => {
      await seed(page);
      await page.goto('/?page=settings/devices&setup=devices');
      await expect(page.getByRole('switch', { name: 'Manage Pool pump', exact: true })).toBeEnabled();
      await expect(page.locator('#devices-panel .setup-journey')).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`setup-${width}.png`), scale: 'css' });
      await choosePump(page);
      await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.locator('#settings-capacity-enabled')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`limits-${width}.png`), scale: 'css' });
      await page.locator('#settings-capacity-enabled').click();
      await expect.poll(() => stored(page, 'capacity_enabled')).toBe(false);
      await page.locator('#limits-panel .setup-journey').getByRole('button', { name: 'Review setup', exact: true }).click();
      await expect(page.locator('#setup-review-root')).toContainText(
        'Solar control is available once PELS sees your solar produce more than the home is using.',
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`review-${width}.png`), scale: 'css' });
    });
  });
}

test('the simulation banner on unfinished setup also offers Simulation mode, for that visit only', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('setup-saved-settings', JSON.stringify({
      managed_devices: { 'setup-pump': true }, controllable_devices: { 'setup-pump': true },
    }));
  });
  await seed(page, 'NO', false, false, 'homey_energy');
  await page.goto('/');
  // The setup card stands in for the banner on Overview; other tabs show it.
  await page.getByRole('tab', { name: 'Budget' }).click();
  await page.locator('#simulation-disable-button').click();

  const exit = page.locator('.setup-journey:visible').getByText('before you start managing, or turn off simulation now.');
  await expect(exit).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('simulation-exit.png') });
  await page.getByRole('button', { name: 'Open Simulation mode', exact: true }).click();
  await expect(page.locator('#simulation-panel')).toBeVisible();
  expect(await stored(page, 'capacity_dry_run')).toBe(true);

  await page.goBack();
  await expect(page.locator('.setup-journey:visible')).toBeVisible();
  await expect(exit).toBeHidden();
});

test('a fresh install goes from the Overview setup card to Start managing in one visit', async ({ page }) => {
  await seed(page, 'NO', false, false);
  await page.goto('/');
  const setupCard = page.locator('#overview-setup-path');
  await expect(setupCard).toContainText('Simulation mode is on');
  // The setup card speaks for simulation while setup is unfinished.
  await expect(page.locator('#dry-run-banner')).toBeHidden();

  await setupCard.getByText('Devices', { exact: true }).click();
  await page.getByRole('button', { name: 'Continue with general setup', exact: true }).click();
  await expect(page).toHaveURL(/setup=devices/);
  await choosePump(page);
  await page.locator('#devices-panel .setup-journey').getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page).toHaveURL(/setup=hardCap/);
  await expect(page.locator('#dry-run-banner')).toBeHidden();
  const limitsHeader = page.locator('#limits-panel .setup-journey');
  await limitsHeader.getByRole('button', { name: 'Keep 10 kW' }).click();
  await expect.poll(() => stored(page, 'capacity_limit_kw')).toBe(10);
  await expect(limitsHeader.getByRole('button', { name: /^(Continue|Review setup)$/ })).toBeEnabled();
  await limitsHeader.getByRole('button', { name: /^(Continue|Review setup)$/ }).click();

  // Optional pages may follow; each moves on without a choice.
  for (let step = 0; step < 3 && !/setup=review/.test(page.url()); step += 1) {
    await page.locator('[data-setup-journey-panel] .setup-journey')
      .getByRole('button', { name: /^(Continue|Review setup)$/ }).click();
  }
  await expect(page).toHaveURL(/setup=review/);
  const review = page.locator('#setup-review-root');
  await expect(review).toContainText('Simulation mode is on');
  await expect(review).toContainText('Pool pump');
  await expect(review).toContainText('Peak demand target · 10 kW');
  expect(await stored(page, 'capacity_dry_run')).toBe(true);

  await review.getByText('Start managing', { exact: true }).click();
  await expect(page.locator('#overview-panel')).toBeVisible();
  expect(await stored(page, 'capacity_dry_run')).toBe(false);
  await expect(page.locator('#dry-run-banner')).toBeHidden();
  await expect(setupCard).toBeHidden();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await expect(page.locator('#settings-nav-chip-simulation')).toBeHidden();
  await expect(page.locator('[data-settings-target="simulation"]')).toBeVisible();
});

const seedGuidedSpa = async (page: Page) => {
  await page.addInitScript(() => {
    const ready = {
      id: 'ordinary', name: 'Pool pump', available: true, deviceClass: 'socket', deviceType: 'onoff',
      isEvCharger: false, isBatteryOrSolar: false, binaryControllable: true, canSetControl: true,
      powerCapable: true, capabilities: ['onoff', 'measure_power'], targets: [], measuredPowerKw: 1,
      batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    };
    const spa = { ...ready, id: 'spa', name: 'Tuins Spa', deviceClass: 'other' };
    const meter = { ...ready, id: 'meter', name: 'Spa-stroommeter', measuredPowerKw: 1.7 };
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: unknown;
      Homey: { __stub: { getSetting: (key: string) => unknown } };
    };
    const devices = () => {
      const managed = w.Homey.__stub.getSetting('managed_devices') as Record<string, boolean>;
      const sources = w.Homey.__stub.getSetting('device_power_sources') as Record<string, string>;
      const switches = w.Homey.__stub.getSetting('device_binary_switches') as Record<string, string>;
      const sourceReady = w.Homey.__stub.getSetting('test_spa_meter_ready') === true && sources.spa === 'meter';
      return {
        devices: [ready, meter, ...(sourceReady ? [spa] : [])]
          .map((device) => ({ ...device, managed: managed[device.id] === true })),
        devicePowerSetup: {
          temperatureSensorsByHome: {},
          waitingForValue: [], meteringSockets: [{
            id: 'meter', name: 'Spa-stroommeter', homeId: 'main', usedBy: sources.spa === 'meter' ? 'spa' : null,
            state: managed.meter ? 'managed' : 'selectable', ...(sourceReady ? { measuredPowerW: 1700 } : {}),
          }],
          devices: [{
            id: 'spa', name: 'Tuins Spa', homeId: 'main', configured: Object.hasOwn(sources, 'spa'),
            sourceId: sources.spa ?? null, sourceReady, binarySwitchId: switches.spa ?? null,
            defaultBinarySwitchAvailable: true, binarySwitches: [{ id: 'onoff.heater', name: 'Heater' }],
            lastResortAvailable: true, usedBy: null, acceptsMeteringSocket: true,
          }, {
            id: 'light', name: 'Hall light', homeId: 'main', configured: false, sourceId: null,
            sourceReady: true, defaultBinarySwitchAvailable: true, usedBy: null, acceptsMeteringSocket: true,
          }],
        },
        chargerPhasePresets: { state: 'resolved', presets: {} },
      };
    };
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: [ready, meter], managed_devices: { meter: true }, controllable_devices: {},
        device_power_sources: {}, device_binary_switches: {}, capacity_dry_run: true,
        ui_hub_market_country: 'NL',
      },
      apiHandlers: { 'GET /ui_devices': devices, 'POST /ui_refresh_devices': devices },
    };
  });
};

test('sets up a named spa without changing how ready devices are managed', async ({
  page, browser, browserName, baseURL,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await seedGuidedSpa(page);
  await page.goto('/?page=settings/devices');
  await expect(page.getByRole('button', { name: 'Set up Tuins Spa' })).toBeVisible();
  await page.goto('/?page=settings/devices&setup=devices');
  await expect(page.getByRole('switch', { name: 'Manage Pool pump' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Set up Pool pump' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Set up Hall light' })).toHaveCount(0);
  const search = page.getByRole('textbox', { name: 'Find another device' });
  await search.fill('hall');
  await expect(page.getByRole('button', { name: 'Set up Hall light' })).toBeVisible();
  await search.clear();
  await page.getByRole('button', { name: 'Set up Tuins Spa' }).click();
  const dialog = page.locator('#device-power-setup');
  await expect(page.getByRole('dialog', { name: 'Set up Tuins Spa' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('spa-setup-320.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Use Spa-stroommeter only as a meter' }).click();
  await expect.poll(() => stored(page, 'managed_devices')).toEqual({ meter: false });
  const review = dialog.getByRole('button', { name: 'Review setup' });
  await expect(review).toBeDisabled();
  await dialog.getByRole('combobox', { name: 'On/off control' }).click();
  await dialog.getByRole('option', { name: 'Heater', exact: true }).click();
  await review.click();
  await expect(dialog).toContainText('PELS can turn off Heater.');
  await expect(dialog).toContainText('Simulation mode is on.');
  await dialog.getByRole('button', { name: 'Add to PELS' }).click();
  await expect(dialog.getByRole('status')).toContainText('Wait for its first power reading');
  await expect.poll(() => stored(page, 'managed_devices')).toEqual({ meter: false });
  await expect.poll(() => stored(page, 'device_power_sources')).toEqual({ spa: 'meter' });
  await expect.poll(() => stored(page, 'device_binary_switches')).toEqual({ spa: 'onoff.heater' });
  await page.setViewportSize({ width: 480, height: 840 });
  await page.screenshot({ path: testInfo.outputPath('spa-waiting-480.png'), animations: 'disabled' });
  await page.evaluate(() => {
    (window as unknown as { Homey: { __stub: { setSetting: (key: string, value: unknown) => void } } })
      .Homey.__stub.setSetting('test_spa_meter_ready', true);
  });
  await dialog.getByRole('button', { name: 'Check meter' }).click();
  await expect(page.getByRole('dialog', { name: 'Set up Tuins Spa' })).toBeHidden();
  await expect(page.getByRole('switch', { name: 'Manage Tuins Spa' })).toBeChecked();
  await expect.poll(() => stored(page, 'controllable_devices')).toMatchObject({ spa: true });
  expect(await stored(page, 'capacity_dry_run')).toBe(true);
  if (browserName !== 'chromium') return;
  const touch = await browser.newContext({ baseURL, viewport: { width: 480, height: 840 }, isMobile: true, hasTouch: true });
  try {
    const mobile = await touch.newPage();
    await injectHomeyHostCss(mobile);
    await seedGuidedSpa(mobile);
    await mobile.goto('/?page=settings/devices&setup=devices');
    await mobile.getByRole('button', { name: 'Set up Tuins Spa' }).tap();
    await expect(mobile.getByRole('dialog', { name: 'Set up Tuins Spa' })).toBeVisible();
    await mobile.screenshot({ path: testInfo.outputPath('spa-setup-480-touch.png'), animations: 'disabled' });
  } finally {
    await touch.close();
  }
});

test('a last-resort relay closes setup after a delayed managed readback', async ({ page }) => {
  await page.addInitScript(() => {
    const relay = {
      id: 'relay', name: 'Water heater relay', available: true, deviceClass: 'socket', deviceType: 'onoff',
      isEvCharger: false, isBatteryOrSolar: false, binaryControllable: true, canSetControl: true,
      powerCapable: false, capabilities: ['onoff'], targets: [],
    };
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: unknown;
      Homey: { __stub: { getSetting: (key: string) => Record<string, unknown> } };
    };
    let sawStaleDiscovery = false;
    let confirmationReads = 0;
    const devices = (discovery: boolean) => {
      const settings = w.Homey.__stub;
      const maximum = settings.getSetting('last_resort_devices').relay;
      const requested = settings.getSetting('managed_devices').relay === true;
      if (discovery && requested) sawStaleDiscovery = true;
      const managed = requested && sawStaleDiscovery && !discovery && ++confirmationReads > 1;
      return {
        devices: maximum === undefined ? [] : [{ ...relay, managed }],
        devicePowerSetup: { temperatureSensorsByHome: {}, waitingForValue: [], meteringSockets: [], devices: [{
          id: relay.id, name: relay.name, homeId: 'main',
          configured: Object.hasOwn(settings.getSetting('device_power_sources'), relay.id),
          sourceId: null, sourceReady: false, defaultBinarySwitchAvailable: true, usedBy: null, acceptsMeteringSocket: true,
          lastResortAvailable: true, lastResortMaximumW: maximum,
        }] },
        chargerPhasePresets: { state: 'resolved', presets: {} },
      };
    };
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        managed_devices: {}, controllable_devices: {}, device_power_sources: {}, device_binary_switches: {},
        last_resort_devices: {}, capacity_dry_run: true,
      },
      apiHandlers: { 'GET /ui_devices': () => devices(false), 'POST /ui_refresh_devices': () => devices(true) },
    };
  });
  await page.goto('/?page=settings/devices&setup=devices');
  await page.getByRole('textbox', { name: 'Find another device' }).fill('Water heater relay');
  await page.getByRole('button', { name: 'Set up Water heater relay' }).click();
  const dialog = page.locator('#device-power-setup');
  await expect(dialog.getByRole('heading', { name: 'Set up Water heater relay' })).toBeVisible();
  await dialog.getByRole('switch', { name: 'Power-limit control' }).click();
  await dialog.getByRole('spinbutton', { name: 'Maximum power' }).fill('2000');
  await dialog.getByRole('button', { name: 'Review setup' }).click();
  await dialog.getByRole('button', { name: 'Add to PELS' }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByRole('switch', { name: 'Manage Water heater relay' })).toBeChecked();
  await expect(page.locator('#missing-device-card')).not.toContainText('No other device matches that name.');
  expect(await stored(page, 'last_resort_devices')).toEqual({ relay: 2000 });
});

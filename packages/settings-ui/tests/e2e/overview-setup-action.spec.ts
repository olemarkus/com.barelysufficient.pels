import { expect, renderTest as test, type Page } from './fixtures/test';
import { setMdSwitch } from './fixtures/materialWeb';

type Scenario = 'no-job' | 'vehicle' | 'dismissed' | 'target';

const openOverview = async (page: Page, scenario: Scenario) => {
  await page.addInitScript((setupCase: Scenario) => {
    const vehicle = setupCase === 'vehicle';
    let setup = { method: 'built_in', confirmation: 'none' };
    const charger = {
      id: 'charger', name: 'Family car', available: true, managed: true,
      deviceClass: vehicle ? 'sensor' : 'evcharger', deviceType: 'onoff', isEvCharger: true,
      isBatteryOrSolar: false, binaryControllable: true, powerCapable: true, targets: [], measuredPowerKw: 0,
      expectedPowerKw: 3.68, expectedPowerSource: 'default', controlModel: 'stepped_load',
      capabilities: ['measure_power'],
      steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 },
        { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
        { id: '16a', planningPowerW: 3680, planningCurrentA: 16 }] },
    };
    (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: [charger], managed_devices: { charger: true }, controllable_devices: { charger: true },
        capacity_enabled: false, capacity_dry_run: true, daily_budget_enabled: false, ui_hub_market_country: 'NL',
        price_optimization_settings: vehicle ? { charger: { enabled: false, cheapDelta: 0, expensiveDelta: 0,
          priceConfigured: false, surplusWilling: true, surplusDelta: 0 } } : {},
        plan_snapshot: {
          meta: {
            totalKw: 1, powerIsMeasured: true, controlledKw: 0, uncontrolledKw: 1, lastPowerUpdateMs: Date.now(),
            softLimitKw: null, capacitySoftLimitKw: null, softLimitSource: null, budgetPaceKw: null,
            projectedExemptKw: null, gridImportCeiling: { kind: 'off' }, gridImportTargetKw: null,
            hardCapLimitKw: 10, hardCapSource: 'configured', configuredHardCapLimitKw: 10,
            capacityPeriodMinutes: 60, capacityPeriodCoverageComplete: true, usedKWh: 1,
            hourBudgetKWh: 10, minutesRemaining: 45,
          },
          devices: [{ id: charger.id, name: charger.name, isEvCharger: true,
            status: { cardKind: 'stepped', kind: 'idle', label: 'Idle', tone: 'idle', powerText: null,
              powerVariant: 'live', factText: null, limited: false, wouldLimit: false, canEaseOff: false,
              controlOffDrawing: false, holdCause: null, reason: null, rail: null, reading: null } }],
        },
        ui_devices_has_managed_solar: vehicle, ui_devices_surplus_pool_reachable: vehicle,
        ui_devices_has_exhibited_export: false,
        // Finished tasks stay in history. They leave the charger available for a new job.
        'deferred_objective.charger': {
          enabled: false, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80, deadlineAtMs: Date.now() - 3_600_000,
        },
        ev_charge_target_settings: setupCase === 'target'
          ? { charger: { targetPercent: 80, chargeBeforeLevelKnown: true } } : {},
        setup_recommendation_dismissals: setupCase === 'dismissed' ? { 'after-setup:goals': 1 } : {},
      },
      unsetSettings: ['deferred_objective.dev_connected300'],
      apiHandlers: {
        'GET /ui_devices': () => ({ devices: [charger], hasManagedSolarDevice: vehicle,
          hasExhibitedExport: false, surplusPoolReachable: vehicle,
          chargerPhasePresets: { state: 'resolved', presets: {} } }),
        'GET /ui_charging_current': () => vehicle ? [{ deviceId: charger.id, name: charger.name, setup,
          scope: 'vehicle', usesHomeyApiKey: true, supportsAppAction: true, capabilityWritable: false,
          sharedInstallation: false, flowCheck: 'clear', flowNames: [],
          currentRoute: setup.method, missingCompanion: 'none' }] : [],
        'GET /ui_charging_access': () => ({ configured: true, state: 'ready' }),
        'PUT /ui_charging_current/charger': (body: typeof setup) => { setup = body; },
      },
    };
  }, scenario);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#dry-run-banner')).toBeVisible();
};

for (const [width, dark] of [[320, true], [480, false]] as const) {
  test.describe(`${width}px ${dark ? 'dark' : 'light'}`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: dark, hasTouch: dark });
    test.skip(({ browserName }) => dark && browserName === 'firefox', 'Mobile host emulation uses Chromium');

    test('opens goals directly in a simulating home with no work', async ({ page }, testInfo) => {
      await openOverview(page, 'no-job');
      const banner = page.locator('#setup-recommendations-banner-root');
      await expect(banner).toContainText('No device has a job yet.');
      await expect(page.locator('#plan-redesign-surface .plan-hero')).not.toContainText('Choose what PELS does');
      expect(await banner.evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('overview-choose-goals.png') });
      await banner.getByRole('button', { name: 'Choose what PELS does' }).click();
      await expect(page).toHaveURL(/setup=goals/);
      await expect(page.locator('#device-card-list')).toContainText('New smart task');
    });

    test('points to missing vehicle permission and clears that action after consent', async ({ page }, testInfo) => {
      await openOverview(page, 'vehicle');
      const banner = page.locator('#setup-recommendations-banner-root');
      const action = banner.getByRole('button', { name: 'Finish charging setup' });
      await expect(action).toBeVisible();
      await expect(banner).toContainText('Family car needs setup.');
      await expect(banner).toContainText('Control charging through this car');
      expect(await banner.evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('overview-vehicle-permission.png') });
      await action.click();
      const consent = page.locator('#device-detail-vehicle-control');
      await expect(consent).toBeFocused();
      await setMdSwitch(page, '#device-detail-vehicle-control', true);
      await page.getByRole('button', { name: 'Save car control', exact: true }).click();
      await expect(page.locator('#device-detail-solar-charging-setup')).toBeHidden();
      await page.locator('#device-detail-close').click();
      await expect(page.locator('#plan-redesign-surface .plan-hero')).toBeVisible();
      await expect(banner).not.toContainText('Finish charging setup');
      await expect(page.locator('#plan-redesign-surface .plan-hero .plan-hero__decision'))
        .toContainText('Saved for Family car · Charge on solar surplus');
    });
  });
}

test('a dismissed goals suggestion stays off Overview in Simulation', async ({ page }) => {
  await openOverview(page, 'dismissed');
  await expect(page.locator('#setup-recommendations-root .setup-recommendations-dismissed'))
    .toContainText('Choose what PELS does');
  await expect(page.locator('#setup-recommendations-banner-root')).not.toContainText('Choose what PELS does');
});

test('an everyday charge target still applies after a Smart task ends', async ({ page }) => {
  await openOverview(page, 'target');
  await expect(page.locator('#plan-redesign-surface .plan-hero__decision'))
    .toContainText('Saved for Family car · Battery level target 80%');
  await expect(page.locator('#setup-recommendations-banner-root')).not.toContainText('No device has a job yet.');
});

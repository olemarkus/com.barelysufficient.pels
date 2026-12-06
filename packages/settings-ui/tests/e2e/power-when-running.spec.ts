import { expect, injectHomeyHostCss, test } from './fixtures/test';
import { setMdValue } from './fixtures/materialWeb';

// A metered device without on/off control keeps "Power when running": the
// owner's figure corrects the running power PELS learns. An on/off device
// takes its figure from Homey Energy instead, so it has no field.
const thermostat = {
  id: 'thermostat', name: 'Bathroom floor', deviceClass: 'thermostat', deviceType: 'temperature',
  capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
  targets: [{ id: 'target_temperature', value: 22, unit: '°C' }], currentTemperature: 21,
  binaryControllable: false, isEvCharger: false, isBatteryOrSolar: false, managed: true, controllable: true,
  powerCapable: true, available: true, measuredPowerKw: 0.6, expectedPowerKw: 1.1,
  expectedPowerSource: 'measured-peak', zoneName: 'Bathroom',
};
const relay = {
  id: 'relay', name: 'Hall heater', deviceClass: 'socket', deviceType: 'onoff', capabilities: ['onoff', 'measure_power'],
  binaryControl: { on: true }, binaryControllable: true, isEvCharger: false, isBatteryOrSolar: false, managed: true,
  controllable: true, powerCapable: true, available: true, measuredPowerKw: 0.8, expectedPowerKw: 0.8,
  expectedPowerSource: 'measured-peak', zoneName: 'Hall',
};

test('Power when running shows for a metered device without on/off control and saves the figure', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 360, height: 900 } });
  try {
    const page = await context.newPage();
    await injectHomeyHostCss(page);
    await page.addInitScript(([devices]) => {
      Object.assign(window, { __PELS_HOMEY_STUB__: { settings: {
        target_devices_snapshot: devices,
        managed_devices: { thermostat: true, relay: true }, controllable_devices: { thermostat: true, relay: true },
      } } });
    }, [[thermostat, relay]] as const);
    const open = async (id: string) => {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.getByRole('tab', { name: 'Settings' }).click();
      await page.locator('.settings-nav-card[data-settings-target="devices"]').click();
      await page.locator(`#devices-panel [data-device-id="${id}"] .pels-device-card__detail-button`).first().click();
      await expect(page.locator('#device-detail-overlay')).toBeVisible({ timeout: 10000 });
      await page.locator('#device-detail-shedding-disclosure summary').click();
    };

    await open('relay');
    await expect(page.locator('#device-detail-expected-power-row')).toBeHidden();

    await open('thermostat');
    const row = page.locator('#device-detail-expected-power-row');
    await expect(row).toBeVisible();
    await expect(page.locator('#device-detail-expected-power-source'))
      .toHaveText('PELS measured this while the device was running.');
    await setMdValue(page, '#device-detail-expected-power', '1800');
    await expect.poll(() => page.evaluate(() => new Promise((resolve) => {
      (window as unknown as { Homey: { get: (k: string, cb: (e: unknown, v: unknown) => void) => void } })
        .Homey.get('device_expected_power_overrides', (_error, value) => resolve(value));
    }))).toMatchObject({ thermostat: { kw: 1.8, origin: 'settings' } });
    await row.scrollIntoViewIfNeeded();
    await page.locator('#device-detail-shedding-section').screenshot({ path: test.info().outputPath('power-when-running.png') });
  } finally {
    await context.close();
  }
});

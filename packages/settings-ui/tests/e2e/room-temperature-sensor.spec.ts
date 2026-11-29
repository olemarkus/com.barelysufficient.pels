import { expect, test, type Page } from './fixtures/test';

// A panel heater behind a relay module, managed as an on/off device, and a
// room sensor beside it. Choosing the sensor under External sensors saves it.
const seed = async (page: Page) => {
  await page.addInitScript(() => {
    const heater = {
      id: 'relay', name: 'Kitchen heater', available: true, deviceClass: 'light', deviceType: 'onoff',
      isEvCharger: false, isBatteryOrSolar: false, binaryControllable: true, canSetControl: true,
      powerCapable: true, capabilities: ['onoff', 'measure_power'], targets: [], measuredPowerKw: 0.8,
      binaryControl: { on: true }, managed: true, controllable: true,
      batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    };
    const w = window as unknown as {
      __PELS_HOMEY_STUB__: unknown;
      Homey: { __stub: { getSetting: (key: string) => unknown } };
    };
    const devices = () => {
      const sources = (w.Homey.__stub.getSetting('device_temperature_sources') ?? {}) as Record<string, string>;
      return {
        devices: [heater],
        devicePowerSetup: { devices: [{
          id: 'relay', name: 'Kitchen heater', homeId: 'main', configured: true, sourceId: null,
          sourceReady: true, defaultBinarySwitchAvailable: true, usedBy: null, ownPowerW: 800, sources: [],
          temperatureSourceId: sources.relay ?? null,
          temperatureSensors: [
            { id: 'aqara', name: 'Kitchen sensor', available: true, temperatureC: 20.5 },
            { id: 'netatmo', name: 'Living room', available: false },
          ],
        }] },
        chargerPhasePresets: { state: 'resolved', presets: {} },
      };
    };
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: [heater], managed_devices: { relay: true }, controllable_devices: { relay: true },
        device_power_sources: { relay: null }, device_temperature_sources: {},
      },
      apiHandlers: { 'GET /ui_devices': devices, 'POST /ui_refresh_devices': devices },
    };
  });
};

test('an on/off heater can be given a room temperature sensor under External sensors', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await seed(page);
  await page.goto('/?page=settings/devices');
  const row = page.locator('#devices-panel [data-device-id="relay"]').first();
  await row.locator('.pels-device-card__detail-button').click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible({ timeout: 10000 });
  const sensors = page.locator('#device-detail-power-setup-disclosure');
  await sensors.locator('summary').click();
  const field = page.locator('#device-detail-temperature-source-field');
  await expect(field).toBeVisible();
  await expect(page.locator('#device-detail-temperature-source-help'))
    .toHaveText(/run this device as a thermostat/);
  await page.locator('#device-detail-temperature-source').click();
  await page.getByRole('option', { name: 'Kitchen sensor (20.5 °C)' }).click();
  await expect(page.locator('#device-detail-temperature-source-help'))
    .toHaveText('PELS turns the device on below the target temperature and off at it, using Kitchen sensor.');
  await sensors.screenshot({ path: testInfo.outputPath('room-temperature-sensor.png') });
  await page.locator('#device-detail-temperature-source-save').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    Homey: { __stub: { getSetting: (key: string) => unknown } };
  }).Homey.__stub.getSetting('device_temperature_sources'))).toEqual({ relay: 'aqara' });
});

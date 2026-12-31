import { expect, test, type Page } from './fixtures/test';

// Homey uses UTC in the settings stub. The phone can be in a different zone.
test.use({ timezoneId: 'Pacific/Auckland' });

// A panel heater behind a relay module, managed as an on/off device, and a
// room sensor beside it. Choosing the sensor under Room sensor saves it.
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
          sourceReady: true, defaultBinarySwitchAvailable: true, usedBy: null, ownPowerW: 800, acceptsMeteringSocket: true,
          temperatureSource: { sourceId: sources.relay ?? null, usedAsSensor: false },
        }], waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {
          main: [
            {
              id: 'aqara', name: 'Kitchen sensor', available: true, temperatureC: 20.5,
              temperatureChangedAtMs: Date.UTC(2026, 0, 12, 11, 15),
            },
            { id: 'netatmo', name: 'Living room', available: false, temperatureC: 20 },
          ],
        } },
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

test('an on/off heater can be given a room temperature sensor under Room sensor', async ({ page }, testInfo) => {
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
    .toHaveText('PELS turns the device on below the target temperature and off at it, using Kitchen sensor. '
      + 'Temperature last changed on 12 Jan 2026, 11:15.');
  await sensors.screenshot({ path: testInfo.outputPath('room-temperature-sensor.png'), animations: 'disabled' });
  await page.locator('#device-detail-temperature-source-save').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    Homey: { __stub: { getSetting: (key: string) => unknown } };
  }).Homey.__stub.getSetting('device_temperature_sources'))).toEqual({ relay: 'aqara' });
});

test('a room-sensor thermostat without a power reading offers last-resort control', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await page.addInitScript(() => {
    const target = { id: 'target_temperature', value: 21, unit: '°C', min: 5, max: 30, step: 0.5 };
    const heater = {
      id: 'shelly', name: 'Waterborne heating', available: true, deviceClass: 'thermostat',
      deviceType: 'temperature', isEvCharger: false, isBatteryOrSolar: false, binaryControllable: true,
      canSetControl: true, powerCapable: false, capabilities: ['onoff', 'target_temperature', 'measure_temperature'],
      targets: [target], temperature: { currentTemperature: 20.5, target }, currentTemperature: 20.5,
      binaryControl: { on: true }, managed: true, controllable: true,
      batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    };
    const w = window as unknown as { __PELS_HOMEY_STUB__: unknown };
    const devices = () => ({
      devices: [heater],
      devicePowerSetup: { devices: [{
        id: 'shelly', name: 'Waterborne heating', homeId: 'main', configured: true, sourceId: null,
        sourceReady: true, defaultBinarySwitchAvailable: true, usedBy: null, acceptsMeteringSocket: true,
        lastResortAvailable: true, temperatureSource: { sourceId: 'netatmo', usedAsSensor: false },
      }], waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {
        main: [{ id: 'netatmo', name: 'Living room', available: true, temperatureC: 20.5 }],
      } },
      chargerPhasePresets: { state: 'resolved', presets: {} },
    });
    w.__PELS_HOMEY_STUB__ = {
      settings: {
        target_devices_snapshot: [heater], managed_devices: { shelly: true }, controllable_devices: { shelly: true },
        device_power_sources: { shelly: null }, device_temperature_sources: { shelly: 'netatmo' },
      },
      apiHandlers: { 'GET /ui_devices': devices, 'POST /ui_refresh_devices': devices },
    };
  });
  await page.goto('/?page=settings/devices');
  await page.locator('#devices-panel [data-device-id="shelly"] .pels-device-card__detail-button').first().click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible({ timeout: 10000 });
  await page.evaluate(() => {
    const disclosure = document.getElementById('device-detail-shedding-disclosure');
    if (disclosure instanceof HTMLDetailsElement) disclosure.open = true;
  });
  await expect(page.locator('#device-detail-last-resort')).toBeVisible();
  await expect(page.locator('#device-detail-power-source-line')).toHaveText('No power reading');
  await expect(page.getByRole('switch', { name: 'Power-limit control' })).toBeVisible();
});

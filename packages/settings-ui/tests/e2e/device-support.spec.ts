import type { Page } from './fixtures/test';
import { expect, injectHomeyHostCss, test } from './fixtures/test';
import { readMdSelectHeadlineText, readMdValue, setMdValue } from './fixtures/materialWeb';
import { installDeviceSupportReportStub, readDeviceSupportStub } from './fixtures/deviceSupportStub';

const expectProblemReportForm = async (page: Page): Promise<void> => {
  const panel = page.locator('#report-problem-panel');
  await expect(panel.getByRole('heading', { name: 'Report a problem', exact: true })).toBeVisible();
  await expect(panel.locator('[data-report-device-name]')).toHaveCount(0);
  await expect.poll(() => readMdSelectHeadlineText(page, '[data-report-field="device"]')).toBe('App or several devices');
  await expect.poll(() => readMdValue(page, '[data-report-field="problem"]')).toBe('');
};

test('finds an unsupported Homey device and sends a device support request for it', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await injectHomeyHostCss(page);
  await installDeviceSupportReportStub(page);
  await page.goto('/?page=settings/devices');
  await page.locator('#device-support-link').click();

  const picker = page.locator('#device-support-panel');
  await expect(picker.locator('[data-device-picker-id="dev_knx_relay"]')).toBeVisible();
  await expect(picker.locator('[data-device-picker-id="dev_bath_fan"]')).toBeVisible();
  // A device already on Devices is listed too, and says so.
  await expect(picker.locator('[data-device-picker-id="dev_heatpump"]')).toContainText('Thermostat · On Devices');

  await setMdValue(page, '[data-device-picker-field="search"]', 'basement');
  await expect(picker.locator('[data-device-picker-id="dev_bath_fan"]')).toHaveCount(0);
  await expect(picker.locator('[data-device-picker-id="dev_knx_relay"]')).toBeVisible();
  await setMdValue(page, '[data-device-picker-field="search"]', 'no such device');
  await expect(picker).toContainText('No devices match.');
  await picker.locator('[data-device-picker-action="clear-search"]').click();
  await expect(picker.locator('[data-device-picker-id="dev_bath_fan"]')).toBeVisible();
  await setMdValue(page, '[data-device-picker-field="search"]', 'relay');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await picker.locator('[data-device-picker-id="dev_knx_relay"]').click();
  const panel = page.locator('#report-problem-panel');
  await expect(panel).toContainText('Water heater relay');
  await expect(panel.getByRole('link', { name: /forum/i })).toHaveCount(0);
  await panel.locator('[data-report-action="send"]').click();
  await expect(panel.getByRole('textbox', { name: 'Describe the device' })).toHaveAttribute('aria-invalid', 'true');
  expect((await readDeviceSupportStub(page)).requests).toHaveLength(0);

  await setMdValue(page, '[data-report-field="problem"]', 'KNX relay switching my water heater.');
  await panel.locator('[data-report-action="send"]').click();
  await expect(panel.getByRole('heading', { name: 'Request sent' })).toBeInViewport();
  await expect(panel.getByRole('link', { name: /forum/i }).first()).toBeVisible();
  const email = new URL(await panel.locator('a[href^="mailto:"]').getAttribute('href') ?? '');
  expect(email.searchParams.get('body')).toContain('KNX relay switching my water heater.');
  expect(email.searchParams.get('body')).toContain('homey-receipt-1');
  const { requests, sends } = await readDeviceSupportStub(page);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    problem: 'KNX relay switching my water heater.',
    subject: { kind: 'device_support', deviceId: 'dev_knx_relay' },
  });
  expect(sends).toEqual([{ consent: true }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Done steps back to the picker, so Back leaves it instead of reopening the sent request.
  await panel.locator('[data-report-action="done"]').click();
  await expect(page).toHaveURL(/page=settings%2Fdevice-support|page=settings\/device-support/);
  await expect(picker.locator('[data-device-picker-id="dev_knx_relay"]')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/page=settings%2Fdevices|page=settings\/devices(&|$)/);

  // Report a problem in Settings opens a problem report, not another request for the device.
  await page.locator('.tab[data-tab="settings"]').click();
  await page.locator('.settings-nav-card[data-settings-target="report-problem"]').click();
  await expectProblemReportForm(page);
});

test('opens a problem report from Advanced after leaving a device support request unsent', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await installDeviceSupportReportStub(page);
  await page.goto('/?page=settings/device-support');
  await page.locator('#device-support-panel [data-device-picker-id="dev_knx_relay"]').click();
  const panel = page.locator('#report-problem-panel');
  await expect(panel.getByRole('heading', { name: 'Device support', exact: true })).toBeVisible();
  await setMdValue(page, '[data-report-field="problem"]', 'KNX relay switching my water heater.');
  await panel.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#device-support-panel')).toBeVisible();

  await page.locator('.tab[data-tab="settings"]').click();
  await page.locator('.settings-nav-card[data-settings-target="advanced"]').click();
  await page.locator('#advanced-panel summary', { hasText: 'Diagnostics reports' }).click();
  await page.locator('#advanced-report-problem-link').click();
  await expectProblemReportForm(page);
  expect((await readDeviceSupportStub(page)).requests).toHaveLength(0);
});

test('a device already on Devices opens it instead of a support request', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await installDeviceSupportReportStub(page);
  await page.goto('/?page=settings/device-support');
  const picker = page.locator('#device-support-panel');
  await expect(picker.locator('[data-device-picker-id="dev_knx_relay"]')).toBeVisible();
  await picker.locator('[data-device-picker-id="dev_heatpump"]').click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible();
  await expect(page.locator('#report-problem-panel')).toBeHidden();
  expect((await readDeviceSupportStub(page)).requests).toHaveLength(0);
});

test('a device that can be set up opens its setup instead of a support request', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await installDeviceSupportReportStub(page);
  await page.addInitScript(() => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: { apiHandlers: Record<string, () => unknown> } };
    w.__PELS_HOMEY_STUB__.apiHandlers['GET /ui_devices'] = () => ({
      devices: [],
      devicePowerSetup: { temperatureSensorsByHome: {}, waitingForValue: [], meteringSockets: [], devices: [{
        id: 'dev_knx_relay', name: 'Water heater relay', homeId: 'main', configured: false, sourceId: null,
        sourceReady: true, defaultBinarySwitchAvailable: true, usedBy: null, acceptsMeteringSocket: true,
        lastResortAvailable: true,
      }] },
      chargerPhasePresets: { state: 'resolved', presets: {} },
    });
  });
  await page.goto('/?page=settings/devices');
  const discovery = page.getByRole('region', { name: 'Missing a device?' });
  await expect(discovery).toContainText('Search for a relay, switch, or other device by its name in Homey.');
  await expect(discovery.getByRole('textbox', { name: 'Find another device' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Needs setup' })).toBeHidden();

  await page.goto('/?page=settings/devices&setup=devices');
  await expect(discovery.getByRole('textbox', { name: 'Find another device' })).toBeVisible();
  await discovery.getByRole('button', { name: 'Browse Homey devices' }).click();
  const relay = page.locator('#device-support-panel [data-device-picker-id="dev_knx_relay"]');
  await expect(relay).toContainText('Light · Can be set up');
  await relay.click();
  await expect(page).toHaveURL(/page=settings(?:%2F|\/)devices&setup=devices/);
  const dialog = page.locator('#device-power-setup');
  await expect(dialog.getByRole('heading', { name: 'Set up Water heater relay' })).toBeVisible();
  await expect(dialog.getByRole('switch', { name: 'Power-limit control' })).toBeVisible();
  await expect(page.locator('#report-problem-panel')).toBeHidden();
  expect((await readDeviceSupportStub(page)).requests).toHaveLength(0);
});

test('a device without a value in Homey says why on Devices, and its picker row leads there', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await injectHomeyHostCss(page);
  await installDeviceSupportReportStub(page);
  await page.addInitScript(() => {
    const w = window as unknown as { __PELS_HOMEY_STUB__: { apiHandlers: Record<string, () => unknown> } };
    w.__PELS_HOMEY_STUB__.apiHandlers['GET /ui_devices'] = () => ({
      devices: [],
      devicePowerSetup: { temperatureSensorsByHome: {}, meteringSockets: [], devices: [], waitingForValue: [{
        id: 'dev_knx_relay', name: 'Virtual charger switch', homeId: 'main', deviceClass: 'socket',
        available: true, missing: ['on_off'],
      }] },
      chargerPhasePresets: { state: 'resolved', presets: {} },
    });
  });
  await page.goto('/?page=settings/devices');
  const listed = page.locator('[data-device-class="socket"] [data-device-id="dev_knx_relay"]');
  await expect(listed).toContainText('Virtual charger switch');
  await expect(listed).toContainText('No value in Homey yet');
  const reason = page.locator('.tippy-box');
  // The list is drawn again as the page's settings load, which closes an open reason.
  await expect(async () => {
    await listed.locator('[data-waiting-device-id="dev_knx_relay"]').click();
    await expect(reason).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(reason).toContainText('Turn it on or off once in Homey.');
  await expect(reason).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.locator('#device-support-link').click();
  const row = page.locator('#device-support-panel [data-device-picker-id="dev_knx_relay"]');
  await expect(row).toContainText('No value in Homey yet');
  await row.click();
  await expect(listed).toBeInViewport();
  await expect(reason).toContainText('Turn it on or off once in Homey.');
  expect((await readDeviceSupportStub(page)).requests).toHaveLength(0);
});

test('setup shows Missing a device? under its device list, and Back returns to setup', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1100 });
  await page.goto('/?page=settings/devices&setup=devices');
  const prompt = page.locator('#missing-device-card');
  await expect(prompt).toContainText('Missing a device?');
  await prompt.getByRole('button', { name: 'Browse Homey devices' }).click();
  const picker = page.locator('#device-support-panel');
  await expect(picker.locator('[data-device-picker-id="dev_knx_relay"]')).toBeVisible();
  await picker.getByRole('button', { name: 'Back to Devices' }).click();
  await expect(page).toHaveURL(/setup=devices/);
  await expect(prompt).toBeVisible();
});

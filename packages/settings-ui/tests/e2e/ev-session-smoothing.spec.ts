import { expect, renderTest as test, captureOutputDir } from './fixtures/test';
import type { StubWindow } from './stubWindow';

for (const width of [320, 480]) {
  for (const mobile of [false, true]) {
    test.describe(`${width}px ${mobile ? 'dark' : 'light'} charging sessions`, () => {
      test.use({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
      test.skip(({ browserName }) => browserName !== 'chromium', 'Narrow-layout inspection uses Chromium');

      test('opts in from the charging card and preserves other chargers', async ({ page }) => {
        await page.addInitScript(() => {
          (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
            settings: {
              ev_charging_session_smoothing: { 'other-charger': { maxExtraCostPerBreak: 1, priceUnit: 'kr' } },
              ui_price_timeline: { state: 'ready', periods: [{
                startsAt: new Date().toISOString(), durationMinutes: 60, importPrice: 1, level: 'normal',
              }], priceUnit: 'kr/kWh', hasExportPrice: false,
              lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 } },
            },
            apiHandlers: {
              'GET /ui_smart_task_devices': () => ({ state: 'ready', devices: [{
                deviceId: 'dev_zaptec', deviceName: 'Zaptec Go', group: 'ev_charger', kind: 'ev_soc',
                unitSymbol: '%', goalMin: 1, goalMax: 100, goalStep: 1, otherGoals: [],
                defaultGoal: 80, currentValue: 40, offersQuickTargets: true, supportsLimitLowerPriority: true,
              }] }),
            },
          };
        });
        await page.goto('/', { waitUntil: 'domcontentloaded' });
        await page.getByRole('tab', { name: 'Settings', exact: true }).click();
        await page.locator('.settings-nav-card[data-settings-target="devices"]').click();
        await page.locator('#devices-panel [data-device-id="dev_zaptec"] .pels-device-card__detail-button').first().click();
        const row = page.locator('#device-detail-charging-session-smoothing');
        const toggle = page.locator('#device-detail-charging-session-smoothing-enabled');
        await expect(row).toBeVisible();
        await row.scrollIntoViewIfNeeded();
        await expect(toggle).toHaveJSProperty('selected', false);
        await expect(row).toContainText('Avoid charging breaks');
        const field = row.locator('#device-detail-charging-break-allowance-amount');
        await expect(field).toBeHidden();
        expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        await row.locator('.md-switch-row__label').click();
        await expect(toggle).toHaveJSProperty('selected', true);
        const readPreference = () => page.evaluate(() => new Promise((resolve, reject) => {
          (window as unknown as StubWindow).Homey.get('ev_charging_session_smoothing', (error, value) => {
            if (error) reject(error);
            else resolve(value);
          });
        }));
        const sibling = { maxExtraCostPerBreak: 1, priceUnit: 'kr' };
        await expect.poll(readPreference).toEqual({ 'other-charger': sibling, dev_zaptec: true });
        await expect(field).toBeVisible();
        const input = field.locator('input');
        await expect(input).toHaveAttribute('placeholder', 'Automatic');
        const allowanceRow = row.locator('#device-detail-charging-break-allowance');
        await expect(allowanceRow.getByText('1 kWh at the plan’s average price')).toBeVisible();
        expect(await allowanceRow.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        await expect(page.locator('#toast.show')).toBeHidden();
        await row.screenshot({ path: `${captureOutputDir('pels-ev-smoothing')}/${width}-${mobile ? 'dark' : 'light'}.png` });
        await input.fill('0,25');
        await input.blur();
        await expect.poll(readPreference).toEqual({
          'other-charger': sibling, dev_zaptec: { maxExtraCostPerBreak: 0.25, priceUnit: 'kr' },
        });
        await input.fill('');
        await input.blur();
        await expect.poll(readPreference).toEqual({ 'other-charger': sibling, dev_zaptec: true });
        await row.locator('.md-switch-row__label').click();
        await expect.poll(readPreference).toEqual({ 'other-charger': sibling });
        await expect(toggle).toHaveJSProperty('selected', false);
      });
    });
  }
}

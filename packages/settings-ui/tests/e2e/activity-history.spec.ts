import { expect, test, injectHomeyHostCss } from './fixtures/test';

test('activity navigation, filtering and session boundaries at narrow widths in both themes', async ({ browser, browserName, baseURL }, testInfo) => {
  test.skip(browserName !== 'chromium', 'Touch emulation uses Chromium');
  for (const width of [320, 480]) {
    for (const dark of [false, true]) {
      const context = await browser.newContext({
        baseURL, viewport: { width, height: 1100 }, isMobile: dark, hasTouch: dark,
      });
      try {
        const page = await context.newPage();
        await injectHomeyHostCss(page);
        await page.addInitScript(() => {
          const now = Date.now();
          const entries = Array.from({ length: 55 }, (_, i) => ({
            id: `event-${i}`, deviceId: i % 2 ? 'charger' : 'heater',
            deviceName: i % 2 ? 'Car charger' : 'Hall heater',
            atMs: now - i * 60_000, recordingStartedAtMs: now - (i < 2 ? 120_000 : 86_400_000),
            stateMsg: i % 2 ? 'Limited' : 'Running', stateKind: i % 2 ? 'held' : 'active',
            stateTone: i % 2 ? 'held' : 'active', powerMsg: null,
            usageMsg: i % 2 ? '64 % · target 80 %' : '18 °C · target 22 °C',
            statusMsg: i % 2 ? 'Waiting for capacity' : '',
          }));
          const stubWindow = window as Window & { __PELS_HOMEY_STUB__?: unknown };
          stubWindow.__PELS_HOMEY_STUB__ = {
            apiHandlers: {
              'GET /ui_device_log': () => ({
                version: 2, entries, retentionDays: 7, maxEntriesPerDevice: 100, maxEntries: 1000, persistence: 'stored',
              }),
            },
          };
        });
        // Activity has no Settings row; the Overview offers it below the cards.
        await page.goto('/?page=settings');
        await expect(page.locator('#settings-panel [data-settings-target="activity"]')).toHaveCount(0);
        await page.getByRole('tab', { name: 'Overview' }).click();
        const overviewLink = page.locator('#plan-activity-link');
        await overviewLink.scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath(`overview-link-${width}-${dark ? 'dark' : 'light'}.png`) });
        await overviewLink.click();
        const panel = page.locator('#activity-panel');
        await expect(panel).toBeVisible();
        await expect(page).toHaveURL(/page=settings%2Factivity/);
        await expect(panel.locator('.device-log__entry')).toHaveCount(50);
        await expect(panel.locator('.device-log__session')).toHaveCount(2);
        await panel.getByRole('button', { name: 'Show older activity' }).click();
        await expect(panel.locator('.device-log__entry')).toHaveCount(55);
        const select = panel.locator('md-filled-select');
        await select.click();
        await select.getByRole('option', { name: 'Car charger', exact: true }).click();
        await expect(select.getByRole('option', { name: 'Car charger', exact: true })).toBeHidden();
        await expect(panel.locator('.device-log__entry')).toHaveCount(2);
        await expect(panel.locator('.device-log__entry').first()).toContainText('Car charger');
        await expect(panel.locator('.device-log__entry').first()).toContainText('Waiting for capacity');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await panel.screenshot({ path: testInfo.outputPath(`activity-${width}-${dark ? 'dark' : 'light'}.png`) });
        await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
        await expect(panel.locator('.device-log__entry')).toHaveCount(2);
        // Back returns to the page that opened Activity.
        await panel.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(page.locator('#overview-panel')).toBeVisible();
        await expect(page).not.toHaveURL(/page=settings%2Factivity/);
      } finally {
        await context.close();
      }
    }
  }
});

test('device detail opens Activity from its Activity log, and Back returns to Devices', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto('/?page=settings/devices', { waitUntil: 'domcontentloaded' });
  const row = page.locator('#devices-panel [data-device-id="dev_heatpump"]').first();
  await row.locator('.pels-device-card__detail-button').click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible();
  await page.locator('#device-detail-activity-log-disclosure summary').click();
  const link = page.locator('#device-detail-activity-link');
  await expect(link).toBeVisible();
  await link.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('device-detail-activity-link.png') });
  await link.click();
  await expect(page.locator('#device-detail-overlay')).toBeHidden();
  await expect(page.locator('#activity-panel')).toBeVisible();
  await page.locator('#activity-panel').getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#devices-panel')).toBeVisible();
  await expect(page.locator('#device-detail-overlay')).toBeHidden();
});

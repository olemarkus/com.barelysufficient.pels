import { expect, test } from './fixtures/test';

const LONG_MODE = 'Weekend at the cabin with guests';

for (const width of [320, 360] as const) {
  test(`groups the Settings hub under headings and fits a long mode name at ${width}px`, async ({ page }, testInfo) => {
    await page.addInitScript((mode) => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: {
          operating_mode: mode,
          capacity_priorities: { Home: { dev_heatpump: 1 }, [mode]: { dev_heatpump: 1 } },
          mode_device_targets: { Home: { dev_heatpump: 21 }, [mode]: { dev_heatpump: 19 } },
        },
      };
    }, LONG_MODE);
    await page.setViewportSize({ width, height: 1100 });
    await page.goto('/?page=settings', { waitUntil: 'domcontentloaded' });
    const panel = page.locator('#settings-panel');
    await expect(panel).toBeVisible();

    await expect(panel.locator('.settings-nav-group__heading')).toHaveText([
      'Home', 'Prices & budget', 'Automation', 'Help',
    ]);
    const chip = page.locator('#settings-nav-chip-modes');
    await expect(chip).toHaveText(LONG_MODE);
    await expect(chip).toHaveAttribute('title', LONG_MODE);
    // The name ellipsizes inside the row rather than pushing it wider.
    const fit = await page.locator('.settings-nav-card[data-settings-target="modes"]').evaluate((row) => {
      const chipEl = row.querySelector<HTMLElement>('#settings-nav-chip-modes')!;
      return {
        chipRight: chipEl.getBoundingClientRect().right,
        rowRight: row.getBoundingClientRect().right,
        clipped: chipEl.scrollWidth > chipEl.clientWidth,
      };
    });
    expect(fit.chipRight).toBeLessThanOrEqual(fit.rowRight);
    expect(fit.clipped).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`settings-hub-${width}.png`), fullPage: true });

    await page.locator('.settings-nav-card[data-settings-target="modes"]').click();
    const modes = page.locator('#modes-panel');
    await expect(modes.locator('#settings-active-mode-summary')).toHaveText('Current mode');
    await expect(modes.locator('.settings-current-mode__hint')).toHaveText(
      'PELS uses this mode now. Edit mode below changes a mode without switching to it.',
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await modes.screenshot({ path: testInfo.outputPath(`modes-${width}.png`) });
  });
}

test('a fresh install landing on Settings lists Setup & recommendations with its progress', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
      settings: {
        pels_status: null,
        power_tracker_state: null,
        managed_devices: {},
        controllable_devices: {},
        plan_snapshot: null,
        daily_budget_enabled: false,
      },
      unsetSettings: ['capacity_limit_kw', 'capacity_margin_kw'],
    };
  });
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto('/?page=settings', { waitUntil: 'domcontentloaded' });
  const row = page.locator('#settings-nav-group-recommendations');
  await expect(row).toBeVisible();
  await expect(page.locator('#settings-nav-chip-recommendations')).toHaveText(/of/);
  await row.locator('.settings-nav-card').click();
  await expect(page.locator('#setup-setup-path')).toBeVisible();
});

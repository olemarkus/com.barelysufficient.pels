/**
 * Captures screenshots sized for the docs landing page.
 * Skipped in CI — run locally with:
 *   npx playwright test landing-screenshots.spec.ts --project=chromium-mobile-width
 */
import { expect, renderTest as test } from './fixtures/test';
import { LIMIT_BATTERY, prepDocsPage, seedDocsDemoHome } from './fixtures/docsDemoHome';

const OUT = '../../docs/public/screenshots';

test.beforeEach(() => {
  test.skip(Boolean(process.env.CI), 'Landing screenshots are for local use only');
});

test.use({ viewport: { width: 480, height: 900 } });

const openSettingsSection = async (page: import('@playwright/test').Page, target: string) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator(`.settings-nav-card[data-settings-target="${target}"]`).click();
};

test('overview', async ({ page }) => {
  await seedDocsDemoHome(page, LIMIT_BATTERY);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  await expect(page.locator('#overview-panel .plan-hero__decision')).toHaveText('Sessy battery is supplying 2.4 kW to hold your limit.');
  await expect(page.locator('#plan-hero-solar-now')).toBeVisible();
  await prepDocsPage(page);

  await page.screenshot({
    path: `${OUT}/landing-overview.png`,
    clip: { x: 0, y: 0, width: 480, height: 720 },
  });
});

test('devices', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  await openSettingsSection(page, 'devices');
  await page.waitForTimeout(800);
  await prepDocsPage(page);

  await page.screenshot({
    path: `${OUT}/landing-devices.png`,
    clip: { x: 0, y: 0, width: 480, height: 540 },
  });
});

test('usage', async ({ page }) => {
  await seedDocsDemoHome(page, LIMIT_BATTERY);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  await page.getByRole('tab', { name: 'Usage' }).click();
  await page.waitForTimeout(1200);
  await prepDocsPage(page);

  await expect(page.locator('#solar-usage-history')).toBeVisible();

  await page.screenshot({
    path: `${OUT}/landing-usage.png`,
    clip: { x: 0, y: 0, width: 480, height: 560 },
  });
});

test('price', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  await openSettingsSection(page, 'electricity-prices');
  await page.waitForTimeout(800);
  await prepDocsPage(page);

  await page.screenshot({
    path: `${OUT}/landing-price.png`,
    clip: { x: 0, y: 0, width: 480, height: 540 },
  });
});

/**
 * Captures the home battery screenshots for docs/solar.md and the battery use case.
 * Skipped in CI - run locally with:
 *   npm run test:e2e:capture -- docs-battery-screenshots.spec.ts
 */
import { expect, renderTest as test } from './fixtures/test';
import { LIMIT_BATTERY, PRICE_BATTERY, prepDocsPage, seedDocsDemoHome } from './fixtures/docsDemoHome';

const OUT = '../../docs/public/screenshots/battery';

test.beforeEach(() => {
  test.skip(Boolean(process.env.CI), 'Docs battery screenshots are for local use only');
});

test.use({ viewport: { width: 480, height: 900 } });

test('overview with a battery holding the limit', async ({ page }) => {
  await seedDocsDemoHome(page, LIMIT_BATTERY);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const card = page.locator(`#overview-panel [data-device-id="${LIMIT_BATTERY.id}"]`);
  await expect(card).toContainText(LIMIT_BATTERY.reason);
  await prepDocsPage(page);
  const box = (await card.boundingBox())!;
  await page.screenshot({
    path: `${OUT}/overview-supplying.png`,
    clip: { x: 0, y: 0, width: 480, height: Math.ceil(box.y + box.height) + 6 },
  });
});

test('battery device page', async ({ page }) => {
  await seedDocsDemoHome(page, PRICE_BATTERY);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('.settings-nav-card[data-settings-target="devices"]').click();
  await page.locator(`#devices-panel [data-device-id="${PRICE_BATTERY.id}"] .pels-device-card__detail-button`).click();
  await expect(page.locator('#device-detail-battery-section')).toBeVisible();
  // The guide is about control and priority, so the plan is folded away.
  await page.locator('#device-detail-battery-plan-section summary').click();
  await expect(page.locator('#device-detail-battery-section')).toContainText('Manage API key');
  await prepDocsPage(page);
  await page.locator('#device-detail-panel').screenshot({ path: `${OUT}/device-page.png` });
});

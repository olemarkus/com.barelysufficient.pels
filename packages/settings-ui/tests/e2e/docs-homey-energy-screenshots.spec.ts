/**
 * Captures the power and price source screenshots for docs/homey-energy.md.
 * Skipped in CI - run locally with:
 *   npm run test:e2e:capture -- docs-homey-energy-screenshots.spec.ts
 */
import { expect, renderTest as test, type Page } from './fixtures/test';
import { LIMIT_BATTERY, prepDocsPage, seedDocsDemoHome } from './fixtures/docsDemoHome';

const OUT = '../../docs/public/screenshots/homey-energy';

test.beforeEach(() => {
  test.skip(Boolean(process.env.CI), 'Docs Homey Energy screenshots are for local use only');
});

test.use({ viewport: { width: 480, height: 900 } });

// Prices Homey Energy has for today and tomorrow, in a home paying in euro.
const seedHomeyEnergy = async (page: Page) => {
  await seedDocsDemoHome(page, LIMIT_BATTERY);
  await page.addInitScript(() => {
    const hourlyPrices = [
      0.21, 0.2, 0.19, 0.19, 0.2, 0.23, 0.29, 0.34, 0.33, 0.28, 0.24, 0.21,
      0.19, 0.18, 0.2, 0.24, 0.29, 0.36, 0.38, 0.35, 0.3, 0.26, 0.24, 0.22,
    ];
    const day = (dateKey: string) => ({
      dateKey,
      pricesByHour: Object.fromEntries(hourlyPrices.map((price, hour) => [hour, price])),
      pricesByPeriod: hourlyPrices.map((totalPrice, hour) => ({
        startsAt: new Date(Date.parse(`${dateKey}T00:00:00+02:00`) + hour * 3_600_000).toISOString(),
        durationMinutes: 60,
        totalPrice,
      })),
    });
    Object.assign((window as unknown as {
      __PELS_HOMEY_STUB__: { settings: Record<string, unknown> };
    }).__PELS_HOMEY_STUB__.settings, {
      price_scheme: 'homey',
      homey_prices_currency: '€/kWh',
      homey_prices_today: day('2026-10-06'),
      homey_prices_tomorrow: day('2026-10-07'),
      homey_price_formula_status: { kind: 'applied' },
      homey_energy_meter_device_id: 'dev_han',
    });
  });
};

const openSettingsSection = async (page: Page, target: string) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator(`.settings-nav-card[data-settings-target="${target}"]`).click();
  await expect(page.locator(`#${target}-panel`)).toBeVisible();
};

test('power source', async ({ page }) => {
  await seedHomeyEnergy(page);
  await openSettingsSection(page, 'limits');
  await expect(page.locator('#settings-power-source')).toHaveJSProperty('displayText', 'Power meter');
  await prepDocsPage(page);
  const sources = page.locator('#settings-limits-global');
  await expect(sources.locator('#settings-homey-energy-meter')).toHaveJSProperty('displayText', 'HAN power meter');
  await sources.screenshot({ path: `${OUT}/power-source.png` });
});

test('price source', async ({ page }) => {
  await seedHomeyEnergy(page);
  await openSettingsSection(page, 'electricity-prices');
  await expect(page.locator('#price-source-select')).toHaveJSProperty('value', 'homey');
  const status = page.locator('#electricity-prices-panel .price-config-source-status');
  await expect(status).toContainText('Prices found');
  await prepDocsPage(page);
  const box = (await status.boundingBox())!;
  await page.screenshot({
    path: `${OUT}/price-source.png`,
    clip: { x: 0, y: 0, width: 480, height: Math.ceil(box.y + box.height) + 6 },
  });
});

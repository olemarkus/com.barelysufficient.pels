import type { StubWindow } from './stubWindow';
import { expect, test, type Page } from './fixtures/test';

const openLimitsAndSafety = async (page: Page) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  await expect(page.locator('#limits-panel')).toBeVisible();
};

const setNumericFieldValue = async (page: Page, selector: string, value: string) => {
  await page.locator(selector).evaluate((el, nextValue) => {
    const target = el as HTMLElement & { value: string };
    target.value = nextValue;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
};

test.describe('Limits & safety controls', () => {
  // Material fields keep their input in a shadow root, where an id reference
  // to the visible label does not resolve; each control carries its own name.
  test('every switch and field has an accessible name', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);
    const panel = page.locator('#limits-panel');
    for (const name of ['Main fuse', 'Grid import limit', 'Peak demand target']) {
      await expect(panel.getByRole('switch', { name, exact: true })).toBeVisible();
    }
    await expect(panel.getByRole('textbox', { name: 'Target', exact: true })).toBeVisible();
    await expect(panel.getByRole('textbox', { name: 'Safety margin', exact: true })).toBeVisible();
    await expect(panel.getByRole('combobox', { name: 'Averaging period', exact: true })).toBeVisible();
    await expect(panel.getByRole('combobox', { name: 'Power source', exact: true })).toBeVisible();
  });

  test('tapping a switch row label turns the limit on', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);
    const gridImport = page.getByRole('switch', { name: 'Grid import limit', exact: true });
    await expect(gridImport).not.toBeChecked();
    await page.locator('#settings-grid-import-enabled-label').click();
    await expect(gridImport).toBeChecked();
    await expect(page.locator('#settings-grid-import-field')).toBeVisible();
  });
});

test.describe('Limits & safety inline validation', () => {
  test('shows an inline alert when safety margin meets or exceeds the peak demand target', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const alert = page.locator('#settings-capacity-margin-alert');
    await expect(alert).toBeHidden();

    // Set hard cap to 8 kW, safety margin to 10 kW.
    await page.locator('#settings-capacity-limit').evaluate((el) => {
      (el as HTMLElement & { value: string }).value = '8';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#settings-capacity-margin').evaluate((el) => {
      (el as HTMLElement & { value: string }).value = '10';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Safety margin must be less than the peak demand target');

    // Dial the margin back below the cap; the alert hides again.
    await page.locator('#settings-capacity-margin').evaluate((el) => {
      (el as HTMLElement & { value: string }).value = '0.5';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(alert).toBeHidden();
  });

  test('blocks the persisted save when the margin would equal or exceed the peak demand target', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    // Seed a known-good baseline so we can detect mutation.
    await page.evaluate(() => {
      const stub = (window as unknown as StubWindow).Homey.__stub;
      stub.setSetting('capacity_limit_kw', 8);
      stub.setSetting('capacity_margin_kw', 0.5);
    });

    // Try saving an invalid pair via the change event (auto-save trigger).
    await setNumericFieldValue(page, '#settings-capacity-margin', '10');

    const alert = page.locator('#settings-capacity-margin-alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Safety margin must be less than the peak demand target');

    // The persisted margin must not have moved.
    const persistedMargin = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get('capacity_margin_kw', (error: Error | null, value?: unknown) => {
        if (error) reject(error);
        else resolve(value);
      });
    }));
    expect(persistedMargin).toBe(0.5);
  });

  // A comma-region decimal keypad may offer only a comma: the typed value still
  // saves as a number.
  test('saves a safety margin typed with a decimal comma', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);
    await page.evaluate(() => {
      (window as unknown as StubWindow).Homey.__stub.setSetting('capacity_limit_kw', 8);
    });

    const margin = page.getByRole('textbox', { name: 'Safety margin', exact: true });
    await margin.fill('');
    await margin.pressSequentially('0,25');
    await expect(margin).toHaveValue('0.25');
    await margin.blur();

    await expect.poll(() => page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get('capacity_margin_kw', (error: Error | null, value?: unknown) => {
        if (error) reject(error);
        else resolve(value);
      });
    }))).toBe(0.25);
  });
});

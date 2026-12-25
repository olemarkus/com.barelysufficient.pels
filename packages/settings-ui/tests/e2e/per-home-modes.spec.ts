import { expect, test } from './fixtures/test';
import {
  gotoApp,
  pickHomeScope,
  seedRentalArea,
  seedStubSetting,
} from './fixtures/homes';
import { setMdValue } from './fixtures/materialWeb';

const AREA_ID = 'h_11111111';

test('the Current mode card follows the Modes page home picker without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await gotoApp(page);
  // `gotoApp` establishes the Homey bridge, but the settings-event router can
  // still be finishing boot. Wait for the initial selector before emitting the
  // post-boot homes_config change so this test exercises the production refresh
  // path instead of racing listener registration.
  await expect(page.locator('#active-mode-select')).toHaveCount(1);
  await seedStubSetting(page, `operating_mode:${AREA_ID}`, 'Sleep');
  await seedStubSetting(page, `capacity_priorities:${AREA_ID}`, {
    Sleep: { dev_bedroom: 1 },
    Guests: { dev_bedroom: 1 },
  });
  await seedStubSetting(page, `mode_device_targets:${AREA_ID}`, {
    Sleep: { dev_bedroom: 17 },
    Guests: { dev_bedroom: 20 },
  });
  await seedStubSetting(page, `mode_catalog_initialized:${AREA_ID}`, true);
  await seedStubSetting(page, 'device_home_assignments', { dev_bedroom: AREA_ID });
  await seedRentalArea(page, 'Basement apartment with a very long name');

  await page.getByRole('tab', { name: 'Settings' }).click();
  // Main and the area run different modes: the hub's Modes row has no one answer.
  await expect(page.locator('#settings-nav-chip-modes')).toBeHidden();
  await page.locator('.settings-nav-card[data-settings-target="modes"]').click();
  await expect(page.locator('#modes-panel')).toBeVisible();
  await expect(page.locator('#home-scope-chip')).toContainText('Main home');
  const card = page.locator('#current-modes-root');
  const rows = card.locator('.settings-current-mode__row');
  // The picker names the home, so the card shows its one selector unlabelled.
  await expect(card.locator('#settings-active-mode-summary')).toHaveText('Current mode');
  await expect(card.locator('.settings-current-mode__hint')).toContainText('PELS uses this mode now.');
  await expect(rows).toHaveCount(1);
  await expect(card.locator('.settings-current-mode__home-name')).toHaveCount(0);
  await expect(page.locator('#active-mode-select')).toHaveJSProperty('value', 'Home');

  await pickHomeScope(page, AREA_ID);
  await expect(page.locator('#home-scope-chip')).toContainText('Basement apartment with a very long name');
  await expect(page.locator('#priority-list .device-row')).toHaveCount(1);
  await expect(page.locator('#priority-list .device-row')).toHaveAttribute('data-device-id', 'dev_bedroom');
  await expect(rows).toHaveCount(1);
  await expect(page.locator('#active-mode-select')).toHaveCount(0);
  const areaSelect = rows.locator('md-filled-select');
  await expect(areaSelect).toHaveJSProperty('value', 'Sleep');
  await expect.poll(() => areaSelect.locator('md-select-option')
    .evaluateAll((options) => (
      options.filter((option) => (
        option as HTMLElement & { value?: string }
      ).value === 'Guests').length
    ))).toBe(1);

  await setMdValue(page, '#current-modes-root md-filled-select', 'Guests');
  await expect(areaSelect).toHaveJSProperty('value', 'Guests');

  // Back on Main, the card shows Main's own mode, untouched by the area's change.
  await pickHomeScope(page, 'main');
  await expect(rows).toHaveCount(1);
  await expect(page.locator('#active-mode-select')).toHaveJSProperty('value', 'Home');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('mode catalog initialization refreshes the current and selected-home mode surfaces', async ({ page }) => {
  await gotoApp(page);
  await seedStubSetting(page, `operating_mode:${AREA_ID}`, 'Sleep');
  await seedStubSetting(page, `capacity_priorities:${AREA_ID}`, {
    Sleep: { dev_bedroom: 1 },
    Guests: { dev_bedroom: 1 },
  });
  await seedStubSetting(page, `mode_device_targets:${AREA_ID}`, {
    Sleep: { dev_bedroom: 17 },
    Guests: { dev_bedroom: 20 },
  });
  await seedStubSetting(page, `mode_catalog_initialized:${AREA_ID}`, true);
  await seedStubSetting(page, 'device_home_assignments', { dev_bedroom: AREA_ID });
  await seedRentalArea(page);

  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="modes"]').click();
  await pickHomeScope(page, AREA_ID);
  await expect(page.locator('#mode-select')).toHaveJSProperty('value', 'Sleep');

  await page.evaluate((areaId) => {
    const stub = (window as Window & {
      Homey?: {
        __stub?: {
          emitSettingsSet: (key: string) => void;
        };
      };
    }).Homey?.__stub;
    if (!stub) throw new Error('Homey stub missing');
    const modeSelect = document.querySelector('#mode-select') as HTMLElement & { value: string };
    const currentModeSelect = document.querySelector(
      '#current-modes-root md-filled-select',
    ) as HTMLElement & { value: string };
    modeSelect.value = 'Guests';
    currentModeSelect.value = 'Guests';
    stub.emitSettingsSet(`mode_catalog_initialized:${areaId}`);
  }, AREA_ID);

  await expect(page.locator('#mode-select')).toHaveJSProperty('value', 'Sleep');
  const areaCurrentMode = page.locator('#current-modes-root md-filled-select');
  await expect(areaCurrentMode).toHaveJSProperty('value', 'Sleep');
});

test('keeps two-digit mode temperatures visible at 480px in the light fine-pointer layout', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 900 });
  await gotoApp(page);
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="modes"]').click();

  const target = page.locator('#priority-list .mode-target-input').first();
  await expect(target).toHaveJSProperty('value', '21');
  const rendered = await target.evaluate((element) => {
    const input = element.shadowRoot?.querySelector('input');
    const suffix = element.shadowRoot?.querySelector('.suffix');
    if (!(input instanceof HTMLInputElement) || !(suffix instanceof HTMLElement)) {
      throw new Error('Material mode target internals missing');
    }
    return {
      inputValue: input.value,
      inputWidth: input.getBoundingClientRect().width,
      suffix: suffix.textContent,
    };
  });

  expect(rendered).toMatchObject({ inputValue: '21', suffix: '°C' });
  expect(rendered.inputWidth).toBeGreaterThanOrEqual(40);
});

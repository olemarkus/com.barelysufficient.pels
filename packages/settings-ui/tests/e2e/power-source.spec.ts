import type { StubWindow } from './stubWindow';
import { expect, test, type Page } from './fixtures/test';

const openLimitsAndSafety = async (page: Page) => {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
  await expect(page.locator('#limits-panel')).toBeVisible();
};

const setMaterialSelectValue = async (page: Page, selector: string, value: string) => {
  await page.locator(selector).evaluate((el, nextValue) => {
    const target = el as HTMLElement & { value: string };
    target.value = nextValue;
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
};

const reportFirstReading = (page: Page) => page.evaluate(() => {
  const stub = (window as unknown as StubWindow).Homey.__stub;
  const lastPowerUpdateMs = Date.now();
  stub.setSetting('power_tracker_state', { lastPowerW: 850, lastTimestamp: lastPowerUpdateMs });
  stub.emitHomeyEvent('power_updated', {
    tracker: null,
    readings: { state: 'received', lastPowerUpdateMs },
    status: { state: 'unavailable', reason: 'no_status_recorded' },
  });
});

test.describe('Power source setting', () => {
  test('reads "Not set" when no setting is stored, and choosing Flow card saves it', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_tracker_state: null, pels_status: null },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const select = page.locator('#settings-power-source');
    await expect(select).toBeVisible();
    await expect(select).toHaveJSProperty('value', '__pels_power_source_unset__');
    await expect(select).toHaveJSProperty('displayText', 'Not set');
    const meterNote = page.locator('#limits-meter-setup-note');
    const limits = page.locator('#settings-limits-form');
    await expect(meterNote).toBeInViewport();
    await expect(meterNote).toContainText('after the first reading');
    await expect(limits).toBeHidden();
    await expect(page.getByRole('button', { name: 'Use prices without a meter' })).toBeVisible();

    // Flow card is a real change from the placeholder, so the choice persists.
    await setMaterialSelectValue(page, '#settings-power-source', 'flow');
    await expect(page.locator('#toast')).toContainText('Power source saved');
    await expect(meterNote).toBeVisible();
    await expect(limits).toBeHidden();
    const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'power_source',
        (error: Error | null, value?: unknown) => (error ? reject(error) : resolve(value)),
      );
    }));
    expect(stored).toBe('flow');
    await reportFirstReading(page);
    await expect(meterNote).toBeHidden();
    await expect(limits).toBeVisible();
  });

  test('loads persisted "homey_energy" value on startup', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_source: 'homey_energy' },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    await expect(page.locator('#settings-power-source')).toHaveJSProperty('value', 'homey_energy');
  });

  test('switching to Power meter is a two-step save: pick the meter to finish', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_tracker_state: null, pels_status: null },
      };
    });
    await page.goto('/?page=settings/limits&setup=hardCap');
    const setup = page.locator('#limits-panel .setup-journey');
    await expect(setup.getByText('Connect your meter', { exact: true })).toBeVisible();

    const select = page.locator('#settings-power-source');
    await expect(select).toHaveJSProperty('value', '__pels_power_source_unset__');

    // Step 1: the switch is a DRAFT — nothing persists, the picker is
    // revealed, and the prompt names what finishes the switch.
    await setMaterialSelectValue(page, '#settings-power-source', 'homey_energy');
    await expect(page.locator('#toast')).toContainText('Pick a whole-home meter to finish switching');
    await expect(page.locator('#settings-homey-energy-meter-field')).toBeVisible();
    await expect(page.locator('#settings-limits-form')).toBeHidden();
    const draftStored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'power_source',
        (error: Error | null, value?: unknown) => (error ? reject(error) : resolve(value)),
      );
    }));
    expect(draftStored).not.toBe('homey_energy');

    // Step 2: picking the meter posts the atomic pair and persists both keys.
    await expect(page.locator('#settings-homey-energy-meter md-select-option[value="dev_han"]')).toBeAttached();
    await setMaterialSelectValue(page, '#settings-homey-energy-meter', 'dev_han');
    await expect(page.locator('#toast')).toContainText('Whole-home meter saved');
    // The setup step's header says a reading is missing, so the page's own note stays away.
    await expect(page.locator('#limits-meter-setup-note')).toBeHidden();
    await expect(page.locator('#settings-limits-form')).toBeHidden();
    const stored = await page.evaluate(() => new Promise<unknown[]>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'power_source',
        (sourceError: Error | null, source?: unknown) => {
          if (sourceError) { reject(sourceError); return; }
          (window as unknown as StubWindow).Homey.get(
            'homey_energy_meter_device_id',
            (meterError: Error | null, meter?: unknown) => (
              meterError ? reject(meterError) : resolve([source, meter])
            ),
          );
        },
      );
    }));
    expect(stored).toEqual(['homey_energy', 'dev_han']);
    await reportFirstReading(page);
    await expect(setup.getByText('Confirm your limits', { exact: true })).toBeVisible();
    await expect(page.locator('#settings-limits-form')).toBeVisible();
  });

  test('switching back to "flow" persists correctly', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_source: 'homey_energy' },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const select = page.locator('#settings-power-source');
    await expect(select).toHaveJSProperty('value', 'homey_energy');

    await setMaterialSelectValue(page, '#settings-power-source', 'flow');
    await expect(page.locator('#toast')).toContainText('Power source saved');

    const stored = await page.evaluate(() => {
      return new Promise<unknown>((resolve, reject) => {
        (window as unknown as StubWindow).Homey.get(
          'power_source',
          (error: Error | null, value?: unknown) => {
            if (error) reject(error);
            else resolve(value);
          },
        );
      });
    });
    expect(stored).toBe('flow');
  });

  test('refuses switching to Flow while a meter area runs and rolls the select back', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: {
          power_source: 'homey_energy',
          homey_energy_meter_device_id: 'dev_han',
          homes_config: {
            subHomes: [{
              homeId: 'h_rental',
              name: 'Rental unit',
              rootZoneId: 'z_rental',
              meterDeviceId: 'dev_subpanel',
            }],
          },
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const select = page.locator('#settings-power-source');
    await expect(select).toHaveJSProperty('value', 'homey_energy');
    await setMaterialSelectValue(page, '#settings-power-source', 'flow');

    // The refusal names the remedy and the screen never shows the unsaved choice.
    await expect(page.locator('#toast'))
      .toContainText('Remove your meter areas under Multiple meters first');
    await expect(select).toHaveJSProperty('value', 'homey_energy');
    const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'power_source',
        (error: Error | null, value?: unknown) => (error ? reject(error) : resolve(value)),
      );
    }));
    expect(stored).toBe('homey_energy');
  });

  test('offers a resolved sub-meter (unmarked sensor meter), not just the whole-home-marked one', async ({ page }) => {
    // The "only Automatic" fix: an unmarked but real (sensor-class) sub-meter is
    // resolved by the endpoint alongside the whole-home cumulative meter. Both
    // must be offered and selectable — the old picker dropped the sub-meter.
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_source: 'homey_energy' },
        apiHandlers: {
          'GET /homey_energy_meters': () => [
            { id: 'dev_han', name: 'HAN power meter' },
            { id: 'dev_subpanel', name: 'Garage submeter' },
          ],
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const meterSelect = page.locator('#settings-homey-energy-meter');
    await expect(meterSelect).toBeVisible();
    // The placeholder (nothing chosen in this fixture) + both resolved meters
    // (the sub-meter included).
    await expect(meterSelect.locator('md-select-option')).toHaveCount(3);
    const subpanel = meterSelect.locator('md-select-option[value="dev_subpanel"]');
    await expect(subpanel).toContainText('Garage submeter');

    await setMaterialSelectValue(page, '#settings-homey-energy-meter', 'dev_subpanel');
    await expect(page.locator('#toast')).toContainText('Whole-home meter saved');
    const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'homey_energy_meter_device_id',
        (error: Error | null, value?: unknown) => (error ? reject(error) : resolve(value)),
      );
    }));
    expect(stored).toBe('dev_subpanel');
  });

  test('rejects a Whole-home meter already owned by a meter area and rolls the picker back', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: {
          power_source: 'homey_energy',
          homes_config: {
            subHomes: [{
              homeId: 'h_rental',
              name: 'Rental unit',
              rootZoneId: 'z_rental',
              meterDeviceId: 'dev_subpanel',
            }],
          },
        },
        apiHandlers: {
          'GET /homey_energy_meters': () => [
            { id: 'dev_han', name: 'HAN power meter' },
            { id: 'dev_subpanel', name: 'Rental meter' },
          ],
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const meterSelect = page.locator('#settings-homey-energy-meter');
    await expect(meterSelect).toHaveJSProperty('value', '__pels_no_meter__');
    await setMaterialSelectValue(page, '#settings-homey-energy-meter', 'dev_subpanel');

    await expect(page.locator('#toast')).toContainText('“Rental unit” already uses this meter.');
    await expect(meterSelect).toHaveJSProperty('value', '__pels_no_meter__');
    const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as StubWindow).Homey.get(
        'homey_energy_meter_device_id',
        (error: Error | null, value?: unknown) => (error ? reject(error) : resolve(value)),
      );
    }));
    expect(stored).toBeUndefined();
  });

  test('meter-backed source is labelled "Power meter" and lists the energy report meters', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    await expect(
      page.locator('#settings-power-source md-select-option[value="homey_energy"]'),
    ).toContainText('Power meter');

    await setMaterialSelectValue(page, '#settings-power-source', 'homey_energy');
    const meterSelect = page.locator('#settings-homey-energy-meter');
    await expect(meterSelect).toBeVisible();
    // The placeholder + exactly the meters the Homey Energy report exposes
    // (here the single whole-home HAN) — not a capability/class-filtered
    // device list, and no Automatic.
    await expect(meterSelect.locator('md-select-option')).toHaveCount(2);
    await expect(meterSelect.locator('md-select-option').nth(0)).toContainText('Choose a meter');
    await expect(meterSelect.locator('md-select-option').nth(1)).toContainText('HAN power meter');
  });

  test('a failed meter lookup offers Try again at the start edge, like the other actions in the card', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as StubWindow).__PELS_HOMEY_STUB__ = {
        settings: { power_source: 'homey_energy' },
        apiHandlers: {
          'GET /homey_energy_meters': () => {
            throw new Error('Homey Energy unavailable');
          },
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    const retry = page.locator('#settings-homey-energy-meter-retry');
    await expect(retry).toBeVisible();
    const retryBox = (await retry.boundingBox())!;
    const modeBox = (await page.locator('#main-operating-mode md-text-button').boundingBox())!;
    const fieldBox = (await page.locator('#settings-homey-energy-meter-field').boundingBox())!;
    expect(Math.abs(retryBox.x - modeBox.x)).toBeLessThanOrEqual(1);
    expect(retryBox.width).toBeLessThan(fieldBox.width / 2);
  });

  test('stale data banner adapts hint text to power source', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await openLimitsAndSafety(page);

    // Force stale power data but keep heartbeat fresh so the banner shows
    // the power-specific message rather than the heartbeat-missing message.
    // Production's stale home is "total present, timestamp OLD" — the tracker
    // keeps its latch (so the home stays measured and the status read stays
    // live) while both stamps age past the banner threshold. The banner reads
    // the tracker stamp first, so aging only the blob would leave the default
    // fixture's fresh tracker hiding it.
    await page.evaluate(() => {
      const stub = (window as unknown as StubWindow).Homey.__stub;
      stub.setSetting('power_tracker_state', { lastPowerW: 5200, lastTimestamp: Date.now() - 120_000 });
      stub.setSetting('pels_status', { lastPowerUpdate: Date.now() - 120_000 });
      stub.setSetting('app_heartbeat', Date.now());
      stub.emitHomeyEvent('plan_status_published', { homeId: 'main' });
    });

    const banner = page.locator('#stale-data-banner');

    // Default (flow) should mention Flow
    await expect(banner).toContainText('Flow');

    // Switch to homey_energy
    await setMaterialSelectValue(page, '#settings-power-source', 'homey_energy');

    // Re-trigger stale banner refresh so the hint text updates
    await page.evaluate(() => {
      const stub = (window as unknown as StubWindow).Homey.__stub;
      stub.emitHomeyEvent('plan_status_published', { homeId: 'main' });
    });

    await expect(banner).toContainText('Pick a whole-home meter');

    await setMaterialSelectValue(page, '#settings-homey-energy-meter', 'dev_han');
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect(banner).toContainText('Last new power reading 2 min ago');
    await expect(banner).toContainText('PELS uses the last reading for its power plan');
    await expect(banner).toContainText('HAN power meter');
    await banner.getByRole('button', { name: 'Check meter' }).click();
    await expect(page.locator('#settings-homey-energy-meter')).toBeInViewport();
  });
});

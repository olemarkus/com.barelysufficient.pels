import { expect, renderTest as test, type Page } from './fixtures/test';

// The Alerts page in the Homey settings page: reached from its Settings row,
// Back returns there, and a row leads to its device, home or Smart task run.

const HOUR = 3_600_000;

const stubAlerts = async (page: Page) => {
  await page.addInitScript((hour) => {
    const now = Date.now();
    (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
      settings: {
        alerts_timeline: [
          {
            id: 'contest:dev_bedroom', atMs: now - hour, kind: 'control_contest', deviceId: 'dev_bedroom',
            deviceName: 'Bedroom Thermostat', setting: 'temperature', sinceMs: now - 2 * hour, count: 6,
            commanded: 22, observed: 19,
          },
          {
            id: 'peak:main:1', atMs: now - 2 * hour, kind: 'peak_demand_breach', homeId: 'main',
            homeName: 'Main home', namesHome: false,
          },
          {
            id: 'contest:gone', atMs: now - 3 * hour, kind: 'control_contest', deviceId: 'dev_removed',
            deviceName: 'Old heater', setting: 'on_off', sinceMs: now - 4 * hour, count: 3,
            commanded: false, observed: true,
          },
          {
            id: 'task-missed:run-1', atMs: now - 5 * hour, kind: 'smart_task_missed', deviceId: 'dev_hallway',
            deviceName: 'Hallway', historyId: 'run-1',
          },
        ],
      },
    };
  }, HOUR);
};

const openAlerts = async (page: Page) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Settings' }).click();
  const row = page.locator('#alerts-nav-card');
  await expect(row).toContainText('Latest alert');
  await row.click();
  await expect(page.locator('#alerts-panel')).toBeVisible();
};

test('opens from Settings and Back returns there', async ({ page }) => {
  await stubAlerts(page);
  await openAlerts(page);
  const rows = page.locator('#alerts-panel .alerts-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('Bedroom Thermostat doesn\'t keep PELS\'s changes');
  await page.locator('#alerts-panel').getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('#alerts-panel')).toBeHidden();
  await expect(page.locator('#alerts-nav-card')).toBeVisible();
});

test('a conflict row opens its device, a peak row the Overview, and a removed device leads nowhere', async ({ page }) => {
  await stubAlerts(page);
  await openAlerts(page);
  const rows = page.locator('#alerts-panel .alerts-row');
  await expect(rows.nth(2)).toHaveAttribute('type', 'text');

  await rows.first().click();
  await expect(page.locator('#device-detail-overlay')).toBeVisible();
  await expect(page.locator('#device-detail-overlay')).toContainText('Bedroom Thermostat');
  await page.keyboard.press('Escape');
  await expect(page.locator('#device-detail-overlay')).not.toBeVisible();

  await rows.nth(1).click();
  await expect(page.locator('#overview-panel')).toBeVisible();
  await expect(page.locator('#alerts-panel')).toBeHidden();
});

test('a missed Smart task row opens the run, and its close arrow returns to Alerts', async ({ page }) => {
  await stubAlerts(page);
  await openAlerts(page);
  await page.locator('#alerts-panel .alerts-row').nth(3).click();
  await expect(page.locator('#deadline-plan-panel')).toBeVisible();
  await page.getByRole('button', { name: 'Back to Alerts' }).click();
  await expect(page.locator('#alerts-panel')).toBeVisible();
  await expect(page.locator('#deadline-plan-panel')).toBeHidden();
});

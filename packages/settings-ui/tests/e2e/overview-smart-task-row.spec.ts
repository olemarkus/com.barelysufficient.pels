/**
 * Overview smart-task failure/readiness row (2026-07 coherence train, PR-4):
 * one slim tappable row between the hero and the device cards, exception-first
 * — live cannot-finish → recent-miss rollup → at-risk → paused → steady —
 * routing to the Smart tasks tab. Ladder + copy in
 * `src/ui/overviewSmartTaskRow.ts`.
 */
import { expect } from '@playwright/test';
import type { SmartTaskAssessment } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import { renderTest as test } from './fixtures/test';
import type { StubWindow } from './stubWindow';

const ROW = '#plan-smart-task-row';

test('a scheduled task explains its waiting period and the checks that have not run', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const section = page.locator('#plan-smart-task-status');
  await expect(section).toContainText('Next scheduled period starts at');
  const trigger = section.getByRole('button', { name: 'What is this task waiting for? (Connected 300)' });
  await trigger.press('Enter');
  const dialog = page.locator('md-dialog[open]');
  await expect(dialog).toContainText('Run time scheduled');
  await expect(dialog).toContainText('Not checked yet');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(section.locator('md-icon-button md-focus-ring')).toHaveJSProperty('visible', true);
  await trigger.press('Enter');
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  await expect(close).toBeVisible();
  await close.focus();
  await expect(dialog.locator('md-text-button md-focus-ring')).toHaveJSProperty('visible', true);
  await close.click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.locator(ROW)).toHaveCount(0);
});

test('a charging decision opens without activating its device card', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const card = page.locator('#plan-cards [data-device-id="dev_zaptec"]');
  await expect(card).toBeVisible();
  await page.evaluate(() => {
    const { __stub: stub } = (window as unknown as StubWindow).Homey;
    const plan = stub.getSetting('plan_snapshot') as {
      devices: { id: string; status: Record<string, unknown> }[];
    };
    const devices = plan.devices.map((device) => device.id === 'dev_zaptec'
      ? { ...device, status: { ...device.status, reason: {
        text: 'Waiting for available power',
        chargingStartChecks: [{ label: 'Enough power', state: 'waiting' }],
      } } }
      : device);
    stub.emitHomeyEvent('plan_updated', { ...plan, devices });
  });
  const trigger = card.getByRole('button', { name: /What needs to happen before charging starts/ });
  const detail = page.locator('#device-detail-panel');
  const dialog = page.getByRole('dialog', { name: 'What needs to happen before charging starts?' });
  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('md-dialog[open]')).toContainText('Enough power');
  await expect(detail).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.press('Space');
  await expect(dialog).toBeVisible();
  await expect(detail).toBeHidden();
});

test('cannot-finish replaces the scheduled status with an actionable status', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#plan-smart-task-status')).toContainText('Next scheduled period starts at');
  await page.evaluate(() => {
    const stub = (window as unknown as StubWindow).Homey.__stub;
    // Push the active plans as the runtime does on a save (the Overview
    // applies the `deferred_objective_active_plans_updated` payload directly)
    // with the fixture task flipped to a cannot-finish verdict.
    stub.publishSmartTaskPlans({
      dev_connected300: {
        deviceId: 'dev_connected300',
        objectiveKind: 'temperature',
        targetValue: 65,
        startedAtMs: Date.now(),
        pending: false,
        deviceName: 'Connected 300',
        // The producer always writes the deadline (the row's Due time).
        deadlineAtMs: Date.now() + 6 * 3_600_000,
        report: {
          simulation: stub.getSetting('capacity_dry_run') !== false,
          status: 'cannot_meet', pause: null, cause: null, carChargeLimit: null,
        } satisfies SmartTaskAssessment,
        latest: {
          planStatus: 'cannot_meet',
          hours: [{ startsAtMs: Date.now() + 3_600_000, endsAtMs: (Date.now() + 3_600_000) + 3_600_000, plannedKWh: 2 }],
        },
      },
    });
  });
  const row = page.locator('#plan-smart-task-status [data-task-device-id="dev_connected300"]');
  await expect(row).toHaveAttribute('data-tone', 'alert');
  await expect(row).toContainText('Connected 300');
  await expect(row).toContainText('Cannot finish');
  await expect(row.getByRole('button', { name: 'View task', exact: true })).toBeVisible();
  await expect(row).not.toContainText('Ready by');
  await expect(page.locator(ROW)).toHaveCount(0);
});

// Keep the rollup fixture inside the seven-day window and outside the first
// day, when the recent-miss notice takes the place of this device's rollup.
test('miss-streak rollup renders for the failing-recovering visitor and taps through to Smart tasks', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __PELS_HOMEY_STUB__?: { apiHandlers?: Record<string, () => unknown> };
    };
    const entry = (id: string, outcome: string, finalizedAtMs: number) => ({
      id,
      deviceId: 'dev_waterheater',
      deviceName: 'Water Heater',
      objectiveKind: 'temperature',
      outcome,
      finalizedAtMs,
      deadlineAtMs: finalizedAtMs,
      startedAtMs: finalizedAtMs - 3_600_000,
      targetValue: 65,
    });
    w.__PELS_HOMEY_STUB__ = {
      ...(w.__PELS_HOMEY_STUB__ ?? {}),
      apiHandlers: {
        'GET /ui_deferred_objective_history': () => ({
          version: 1,
          entriesByDeviceId: {
            dev_waterheater: [
              entry('h4', 'missed', Date.now() - 25 * 3_600_000),
              entry('h3', 'missed', Date.now() - 26 * 3_600_000),
              entry('h2', 'missed', Date.now() - 27 * 3_600_000),
              entry('h1', 'met', Date.now() - 28 * 3_600_000),
            ],
          },
        }),
      },
    };
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const row = page.locator(ROW);
  await expect(row).toHaveAttribute('data-variant', 'miss_streak');
  await expect(row).toHaveText(/Water Heater — 3 of last 4 runs missed/);

  // Current failures and recent misses convey different facts; keep both.
  await page.evaluate(() => {
    const stub = (window as unknown as StubWindow).Homey.__stub;
    stub.publishSmartTaskPlans({
      dev_connected300: {
        deviceId: 'dev_connected300',
        objectiveKind: 'temperature',
        targetValue: 65,
        startedAtMs: Date.now(),
        pending: false, deviceName: 'Connected 300', deadlineAtMs: Date.now() + 6 * 3_600_000,
        report: {
          simulation: stub.getSetting('capacity_dry_run') !== false,
          status: 'cannot_meet', pause: null, cause: null, carChargeLimit: null,
        } satisfies SmartTaskAssessment,
        latest: { planStatus: 'cannot_meet', hours: [] },
      },
    });
  });
  await expect(page.locator('#plan-smart-task-status')).toContainText('Cannot finish');
  await expect(row).toHaveAttribute('data-variant', 'miss_streak');

  await row.click();
  await expect(page.locator('#deadlines-panel')).toBeVisible();
});

test('the miss rollup refreshes when new history finalizes (no stale cached read)', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __PELS_HOMEY_STUB__?: { apiHandlers?: Record<string, () => unknown> };
      __historyBroken?: boolean;
    };
    const entry = (id: string, outcome: string, finalizedAtMs: number) => ({
      id,
      deviceId: 'dev_waterheater',
      deviceName: 'Water Heater',
      objectiveKind: 'temperature',
      outcome,
      finalizedAtMs,
      deadlineAtMs: finalizedAtMs,
      startedAtMs: finalizedAtMs - 3_600_000,
      targetValue: 65,
    });
    w.__PELS_HOMEY_STUB__ = {
      ...(w.__PELS_HOMEY_STUB__ ?? {}),
      apiHandlers: {
        // Starts healthy; the test flips `__historyBroken` mid-session to
        // simulate runs finalizing as misses while the Overview stays open.
        'GET /ui_deferred_objective_history': () => ({
          version: 1,
          entriesByDeviceId: w.__historyBroken
            ? {
              dev_waterheater: [
                entry('h4', 'missed', Date.now() - 25 * 3_600_000),
                entry('h3', 'missed', Date.now() - 26 * 3_600_000),
                entry('h2', 'missed', Date.now() - 27 * 3_600_000),
                entry('h1', 'met', Date.now() - 28 * 3_600_000),
              ],
            }
            : {},
        }),
      },
    };
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const row = page.locator('#plan-smart-task-row');
  await expect(page.locator('#plan-smart-task-status')).toContainText('Next scheduled period starts at');

  await page.evaluate(() => {
    (window as unknown as { __historyBroken?: boolean }).__historyBroken = true;
  });
  // A tab round-trip re-runs the Overview refresh (the same path a returning
  // user takes); the row must pick the fresh history up, not a cached read.
  await page.getByRole('tab', { name: 'Budget' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(row).toHaveAttribute('data-variant', 'miss_streak');
  await expect(row).toHaveText(/Water Heater — 3 of last 4 runs missed/);
});

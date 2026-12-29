import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, loadSpaceGrotesk, renderTest as test, type Page } from './fixtures/test';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCREENSHOT_DIR = path.resolve(SCRIPT_DIR, '../../../../docs/screenshots/deadline-plan');

const LANDING_DIR = path.resolve(SCRIPT_DIR, '../../../../docs/public/screenshots');

// An evening before cheaper night hours, the same on every capture.
const CAPTURE_TIME = new Date('2026-11-06T18:52:00Z');

const openDeadlinePlan = async (page: Page) => {
  await page.clock.setFixedTime(CAPTURE_TIME);
  // The docs describe a home PELS controls, not Simulation mode.
  await page.addInitScript(() => {
    (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
      settings: { capacity_dry_run: false },
    };
  });
  await page.goto('/?page=deadline-plan&deviceId=dev_connected300', { waitUntil: 'domcontentloaded' });
  const panel = page.locator('#deadline-plan-panel');
  await expect(panel.locator('.plan-hero__headline')).toBeVisible();
  await expect(panel.locator('.deadline-schedule-chart svg')).toBeVisible();
  await expect(panel.locator('.deadline-trajectory-chart svg')).toBeVisible();
  // The SVG elements mount before ECharts paints the first frame, so poll
  // until both charts carry rendered label text (same idiom as
  // charts-layout.spec.ts) — otherwise the capture can race the paint and
  // commit blank/partial chart PNGs to docs.
  await page.waitForFunction(() => (
    (document.querySelector('.deadline-schedule-chart svg')?.textContent ?? '').length > 0
    && (document.querySelector('.deadline-trajectory-chart svg')?.textContent ?? '').length > 0
  ));
  // The app's font, so a capture does not depend on the machine's fonts.
  await loadSpaceGrotesk(page);
  // The shell-nav lives inside the page-level `.hero`, so hiding `.hero` also
  // removes the shell-nav tabs from the capture. The router now keeps
  // `#shell-nav` visible (so the breadcrumb stays lit while the plan-detail
  // view is open), but for the docs capture we still want a chrome-free
  // screenshot of the plan-detail surface. The global dry-run banner is hidden
  // for the same reason.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.hero')?.style.setProperty('display', 'none');
    document.querySelector<HTMLElement>('#dry-run-banner')?.style.setProperty('display', 'none');
  });
};

test.describe('Deadline plan screenshots', () => {
  test.skip(process.env.PELS_CAPTURE_SCREENSHOTS !== '1', 'Set PELS_CAPTURE_SCREENSHOTS=1 to regenerate.');

  test('captures the temperature variant at 480px', async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 900 });
    await openDeadlinePlan(page);
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '480.png'),
      fullPage: true,
    });
    // The landing page shows the task's status and its price chart, without the actions between them.
    const height = await page.locator('#deadline-plan-panel').evaluate((panel) => {
      const hero = panel.querySelector<HTMLElement>('.plan-hero')!;
      const chart = panel.querySelector<HTMLElement>('.deadline-schedule-chart')!.closest<HTMLElement>('.pels-surface-card')!;
      panel.querySelectorAll<HTMLElement>('button, a, md-filled-tonal-button, md-text-button').forEach((action) => {
        const isAfterHero = hero.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING;
        const isBeforeChart = chart.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_PRECEDING;
        if (isAfterHero && isBeforeChart && !hero.contains(action)) action.style.setProperty('display', 'none');
      });
      window.scrollTo(0, hero.getBoundingClientRect().top + window.scrollY - 6);
      return Math.ceil(chart.getBoundingClientRect().bottom);
    });
    await page.screenshot({
      path: path.join(LANDING_DIR, 'landing-cheap-hours.png'),
      clip: { x: 0, y: 0, width: 480, height: Math.min(900, height) },
    });
  });
});

import type { PreparedSupportReport, SupportReportRequest } from '../../../contracts/src/supportReport';
import { supportReportFixture } from '../../test/helpers/supportReportFixture';
import { expect, test, injectHomeyHostCss, type Page } from './fixtures/test';
import { setMdValue } from './fixtures/materialWeb';

type MessageStubWindow = Window & {
  __PELS_HOMEY_STUB__?: { settings?: Record<string, unknown>; apiHandlers: Record<string, (body: unknown) => unknown> };
  reportRequests: SupportReportRequest[];
  reportSends: unknown[];
};

// A new install (`setup_message_pending`) in the given market.
const installStub = async (page: Page, country: string): Promise<void> => {
  await page.addInitScript(({ templateJson, market }) => {
    const template = JSON.parse(templateJson) as PreparedSupportReport;
    const stub = window as unknown as MessageStubWindow;
    stub.reportRequests = [];
    stub.reportSends = [];
    stub.__PELS_HOMEY_STUB__ = {
      settings: { setup_message_pending: true, ui_hub_market_country: market },
      apiHandlers: {
        'POST /support-report/prepare': (body) => {
          const request = body as SupportReportRequest;
          stub.reportRequests.push(request);
          return { ok: true, report: { ...template, document: { ...template.document, request } } };
        },
        'POST /support-report/report-1/send': (body) => {
          stub.reportSends.push(body);
          return { ok: true, report: { ...template, submission: { state: 'sent', reference: 'homey-receipt-1' } } };
        },
      },
    };
  }, { templateJson: JSON.stringify(supportReportFixture()), market: country });
};

const readSetting = (page: Page, key: string) => page.evaluate(
  (name) => new Promise((resolve) => {
    (window as unknown as { Homey: { get: (k: string, cb: (e: unknown, v: unknown) => void) => void } })
      .Homey.get(name, (_error, value) => resolve(value));
  }),
  key,
);

test('a new install outside Norway answers the message before anything else, and Skip lets it go', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await injectHomeyHostCss(page);
  await installStub(page, 'NL');
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const dialog = page.locator('.setup-message-dialog');
  await expect(dialog.getByText('What do you want PELS to do?')).toBeVisible();
  // The capture waits out the dialog's opening animation.
  await dialog.evaluate((el) => Promise.all(
    [...(el.shadowRoot?.querySelectorAll('*') ?? [])]
      .flatMap((node) => node.getAnimations())
      .map((animation) => animation.finished),
  ));
  await page.screenshot({ path: test.info().outputPath('setup-message-320.png') });

  // Escape does not dismiss it; the page behind stays out of reach.
  await page.keyboard.press('Escape');
  await expect(dialog.getByText('What do you want PELS to do?')).toBeVisible();
  await expect(dialog.locator('[data-setup-message-action="send"]')).toHaveAttribute('disabled');

  await dialog.locator('[data-setup-message-action="skip"]').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => readSetting(page, 'setup_message_pending')).toBe(false);
});

test('Send delivers the line as an app report', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await installStub(page, 'SE');
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const dialog = page.locator('.setup-message-dialog');
  await expect(dialog.getByText('What do you want PELS to do?')).toBeVisible();
  await setMdValue(page, '[data-setup-message-field="text"]', 'Run the water heater on cheap hours');
  await dialog.locator('[data-setup-message-action="send"]').click();

  await expect(dialog).toHaveCount(0);
  const requests = await page.evaluate(() => (window as unknown as MessageStubWindow).reportRequests);
  expect(requests).toEqual([expect.objectContaining({
    subject: { kind: 'app', homeId: 'main' }, problem: 'Setup message: Run the water heater on cheap hours',
  })]);
  expect(await page.evaluate(() => (window as unknown as MessageStubWindow).reportSends)).toEqual([{ consent: true }]);
  await expect.poll(() => readSetting(page, 'setup_message_pending')).toBe(false);
});

test('a new install in Norway is not asked', async ({ page }) => {
  await installStub(page, 'NO');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // The market lands with the setup path's recommendation reads; wait for its Norway copy first.
  await expect(page.locator('#overview-panel')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.readyState)).toBe('complete');
  await expect(page.locator('.setup-message-dialog')).toHaveCount(0);
});

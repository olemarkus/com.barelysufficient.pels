import { expect, renderTest as test, type Page } from './fixtures/test';
import type { StubWindow } from './stubWindow';

// A charger PELS holds off at the car's own charge limit, as `buildDeviceStatus`
// serves it. Its reason line is the longest a charger card carries, and the
// second sentence is what the owner can do, so it has to wrap, never truncate.
const REASON = 'At the car’s own charge limit (80%). Raise it in the car to charge more.';

const showChargerAtCarLimit = (page: Page) => page.evaluate((reason) => {
  const { __stub: stub } = (window as unknown as StubWindow).Homey;
  const plan = stub.getSetting('plan_snapshot') as { devices: { id: string; status: Record<string, unknown> }[] };
  stub.emitHomeyEvent('plan_updated', { ...plan, devices: plan.devices.map((device) => (device.id === 'dev_zaptec' ? {
    ...device,
    status: {
      ...device.status, cardKind: 'stepped', kind: 'idle', tone: 'idle', label: 'Idle', powerText: '0.0 kW',
      factText: 'Not charging · 80 %', reading: { kind: 'battery', percent: 80 }, reason: { text: reason },
      rail: { labels: ['Off', '6 A', '10 A', '16 A'], activeIndex: 0 }, limited: false, canEaseOff: false,
    },
  } : device)) });
}, REASON);

for (const width of [320, 360]) {
  test(`the card shows the whole car-limit line at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const card = page.locator('#plan-cards [data-device-id="dev_zaptec"]');
    await expect(card).toBeVisible();
    await showChargerAtCarLimit(page);
    await expect(card.locator('.plan-card__state-label')).toHaveText('Idle');
    await expect(card).toContainText('Not charging · 80 %');
    const line = card.getByText(REASON);
    await expect(line).toBeVisible();
    expect(await line.evaluate((element) => ({
      clippedX: element.scrollWidth > element.clientWidth, clippedY: element.scrollHeight > element.clientHeight + 1,
      ellipsis: getComputedStyle(element).textOverflow === 'ellipsis' && getComputedStyle(element).whiteSpace === 'nowrap',
    }))).toEqual({ clippedX: false, clippedY: false, ellipsis: false });
  });
}

import { expect, renderTest as test } from './fixtures/test';

const OFF_REASON = 'Off as a last resort: limiting other devices wasn’t enough';

test('places last-resort devices below the main list in priority order', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __PELS_HOMEY_STUB__: { settings: { capacity_dry_run: false } } });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const cards = page.locator('#plan-cards [data-device-id]');
  const group = page.getByRole('region', { name: 'Last-resort devices' });
  const waterHeater = cards.and(page.locator('[data-device-id="dev_waterheater"]'));
  await expect(waterHeater).toBeVisible();
  await expect(group).toHaveCount(0);
  const initialOrder = await cards.evaluateAll((elements) => elements.map((card) => card.getAttribute('data-device-id')));

  await page.evaluate((offReason) => {
    type Plan = { devices: { id: string; status: Record<string, unknown> }[] };
    const { __stub: stub } = (window as unknown as {
      Homey: { __stub: { getSetting: (key: string) => unknown; emitHomeyEvent: (event: string, value: unknown) => void } };
    }).Homey;
    const plan = stub.getSetting('plan_snapshot') as Plan;
    const devices = plan.devices.map((device) => {
      if (device.id === 'dev_waterheater') {
        return { ...device, status: { ...device.status, lastResort: true, kind: 'held', tone: 'held',
          label: 'Limited · Off', powerText: null, reason: { text: offReason }, canEaseOff: false } };
      }
      if (device.id === 'dev_poolpump') {
        return { ...device, status: { ...device.status, lastResort: true, kind: 'active', tone: 'active',
          label: 'Running', powerText: null, reason: null, limited: false } };
      }
      return device;
    });
    stub.emitHomeyEvent('plan_updated', { ...plan, devices });
  }, OFF_REASON);

  await expect(group).toBeVisible();
  const lastResortIds = ['dev_waterheater', 'dev_poolpump'];
  const expectedOrder = [
    ...initialOrder.filter((id) => !lastResortIds.includes(id ?? '')),
    ...initialOrder.filter((id) => lastResortIds.includes(id ?? '')),
  ];
  await expect.poll(() => cards.evaluateAll((elements) => elements.map((card) => card.getAttribute('data-device-id'))))
    .toEqual(expectedOrder);
  await expect(group.locator('[data-last-resort-chip]')).toHaveCount(2);
  await expect(waterHeater).toContainText(OFF_REASON);
  await waterHeater.click();
  await expect(page.locator('#device-detail-panel')).toBeVisible();
});

import { expect, type Page, renderTest as test } from './fixtures/test';

const SETTINGS_PAGES = ['devices', 'modes', 'schedules', 'limits', 'electricity-prices', 'price-aware-devices',
  'recommendations'];

// Every heading, card title and device name with a text class, in shown and hidden panels alike, whose size
// or weight is not what that class gives on its own.
const overriddenHeadings = (page: Page) => page.evaluate(() => {
  const typeOf = (element: Element) => {
    const { fontSize, fontWeight } = getComputedStyle(element);
    return `${fontSize}/${fontWeight}`;
  };
  return [...document.querySelectorAll(
    ':is(h1, h2, h3, h4)[class*="pels-text-"], .pels-text-card-title, .entity-name',
  )].flatMap((element) => {
    const role = [...element.classList].find((name) => name === 'entity-name' || name.startsWith('pels-text-')) ?? '';
    const probe = document.createElement(element.tagName);
    probe.className = role;
    document.body.append(probe);
    const expected = typeOf(probe);
    probe.remove();
    return typeOf(element) === expected ? [] : [`${element.textContent} (${role}): ${typeOf(element)}, not ${expected}`];
  });
});

// A container or page rule that outranks a text class makes the same kind of
// heading look different from page to page.
test('headings keep the type of their text class on every page', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __PELS_HOMEY_STUB__: { settings: { capacity_dry_run: false } } });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#plan-cards [data-device-id]').first()).toBeVisible();
  await page.evaluate(() => {
    type Plan = { devices: { status: Record<string, unknown> }[] };
    const { __stub: stub } = (window as unknown as {
      Homey: { __stub: { getSetting: (key: string) => unknown; emitHomeyEvent: (event: string, value: unknown) => void } };
    }).Homey;
    const plan = stub.getSetting('plan_snapshot') as Plan;
    const devices = plan.devices.map((device) => ({ ...device, status: { ...device.status, lastResort: true } }));
    stub.emitHomeyEvent('plan_updated', { ...plan, devices });
  });
  await expect(page.getByRole('heading', { name: 'Last-resort devices' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Smart task status' })).toBeVisible();
  expect(await overriddenHeadings(page)).toEqual([]);

  for (const tab of ['Budget', 'Usage', 'Smart tasks']) {
    await page.getByRole('tab', { name: tab }).click();
    await expect(page.locator('.panel:not(.hidden) .pels-hero').first()).toBeVisible();
    expect.soft(await overriddenHeadings(page), tab).toEqual([]);
  }

  for (const target of SETTINGS_PAGES) {
    await page.locator(`.settings-nav-card[data-settings-target="${target}"]`).dispatchEvent('click');
    await expect(page.locator(`#${target}-panel`)).toBeVisible();
    expect.soft(await overriddenHeadings(page), target).toEqual([]);
  }
});

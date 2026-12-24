import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MeterPicker, METER_FAILED, needsMeterStep, PENDING_METER, saveMeter } from '../../drivers/pels_insights/meter';
import {
  HOMES_CONFIG, HOMEY_ENERGY_METER_DEVICE_ID, MAIN_POWER_CONTROL_MODE, POWER_SOURCE,
} from '../../lib/utils/settingsKeys';
import { getHomeyEnergyMetersFromApp } from '../../setup/appDebugHelpers';
import { createHubMarketRead } from '../../setup/appInit/hubMarketRead';
import { hubMarketIn, unknownHubMarket } from '../helpers/homeyWebApiStub';
import { loadPelsInsightsDeviceClass, type PelsInsightsDeviceUnderTest } from '../helpers/pelsInsightsDeviceHarness';
import { MockSettings } from '../mocks/homey';

vi.mock('../../setup/appDebugHelpers', () => ({ getHomeyEnergyMetersFromApp: vi.fn() }));
vi.mock('../../setup/appInit/hubMarketRead', () => ({ createHubMarketRead: vi.fn() }));

const main = { id: 'meter-main', name: 'Main meter' };
const other = { id: 'meter-other', name: 'Other meter' };
const inventory = vi.mocked(getHomeyEnergyMetersFromApp);
const areaUsing = (meterDeviceId: string) => ({
  subHomes: [{ homeId: 'h_a', name: 'Annex', rootZoneId: 'zone-a', meterDeviceId }],
});

async function fixture() {
  const Device = await loadPelsInsightsDeviceClass();
  const device = new Device();
  const settings = new MockSettings();
  // Pairing and the newly added device use the same SDK settings and app.
  Object.assign(device.homey, { settings, app: {} });
  const homey = device.homey as unknown as Parameters<MeterPicker['read']>[0];
  return { homey, device, settings, picker: new MeterPicker() };
}

async function startAndSettle(device: PelsInsightsDeviceUnderTest) {
  await device.onInit();
  await vi.waitFor(() => expect(device.store.has(PENDING_METER)).toBe(false));
}

describe('Insights meter selection for Main', () => {
  beforeEach(() => {
    inventory.mockReset().mockResolvedValue([main, other]);
    vi.mocked(createHubMarketRead).mockReturnValue(unknownHubMarket);
  });

  it('only commits a pending choice on addition, setting the meter before the source', async () => {
    const { picker, settings, homey, device } = await fixture();
    const writes = vi.spyOn(settings, 'set');
    expect(await picker.read(homey)).toMatchObject({ meters: [main, other], current: null, fluvius: false });
    expect(() => picker.choice('unlisted')).toThrow();
    device.store.set(PENDING_METER, picker.choice(main.id));
    expect(writes).not.toHaveBeenCalled();

    await startAndSettle(device);
    expect(writes.mock.calls).toEqual([[HOMEY_ENERGY_METER_DEVICE_ID, main.id], [POWER_SOURCE, 'homey_energy']]);
    expect(device.store.get(METER_FAILED)).not.toBe(true);
    await device.onUninit();
  });

  it('saves the chosen meter after a restart interrupts the save', async () => {
    const { picker, homey, device, settings } = await fixture();
    await picker.read(homey);
    device.store.set(PENDING_METER, picker.choice(main.id));
    // The app stops while Homey is still answering, so the save never finishes.
    inventory.mockReturnValueOnce(new Promise(() => undefined));
    await device.onInit();
    await device.onUninit();
    expect(settings.get(POWER_SOURCE)).toBeNull();

    const Device = await loadPelsInsightsDeviceClass();
    const restarted = new Device();
    restarted.store = device.store;
    Object.assign(restarted.homey, { settings, app: {} });
    await startAndSettle(restarted);
    expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBe(main.id);
    expect(settings.get(POWER_SOURCE)).toBe('homey_energy');
    await restarted.onUninit();
  });

  it('repairs the meter without changing readings or replacing the device', async () => {
    const { device, homey, settings } = await fixture();
    const { InsightsSession } = await import('../../drivers/pels_insights/session.js');
    device.store.set(METER_FAILED, true);
    const handlers = new Map<string, (input?: unknown) => unknown>();
    const repair = new InsightsSession({ homey } as ConstructorParameters<typeof InsightsSession>[0],
      device as unknown as ConstructorParameters<typeof InsightsSession>[1]);
    repair.connect({
      setHandler: (event: string, handler: (input?: unknown) => unknown) => handlers.set(event, handler),
    } as unknown as Parameters<typeof repair.connect>[0]);
    const remove = vi.spyOn(device, 'removeCapability');
    await handlers.get('meters')?.();
    await handlers.get('meter')?.({ meterId: other.id });
    expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBe(other.id);
    expect(device.store.has(METER_FAILED)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it('excludes area meters, shows Belgian help and rechecks area ownership on save', async () => {
    const { picker, homey, settings } = await fixture();
    vi.mocked(createHubMarketRead).mockReturnValue(hubMarketIn('BE'));
    settings.set(HOMES_CONFIG, areaUsing(other.id));
    expect(await picker.read(homey)).toMatchObject({ meters: [main], fluvius: true });
    expect(() => picker.choice(other.id)).toThrow();
    const chosen = picker.choice(main.id);
    settings.set(HOMES_CONFIG, areaUsing(main.id));
    await expect(saveMeter(homey, chosen)).rejects.toThrow();
    expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBeNull();
    expect(settings.get(POWER_SOURCE)).toBeNull();
  });

  it('invalidates an old list and offers price-only setup after the last meter disappears', async () => {
    const { picker, homey, settings } = await fixture();
    await picker.read(homey);
    const chosen = picker.choice(main.id);
    inventory.mockResolvedValue([]);
    expect(await picker.read(homey)).toMatchObject({ meters: [], help: expect.stringContaining('price-only') });
    expect(() => picker.choice(main.id)).toThrow();
    await expect(saveMeter(homey, chosen)).rejects.toThrow();
    expect(settings.getKeys()).toEqual([]);
  });

  it.each([
    [POWER_SOURCE, 'flow', 'Flow'],
    [MAIN_POWER_CONTROL_MODE, { mode: 'price_only', generation: 1 }, 'price-only'],
  ] as const)('protects an explicit %s choice at both preview and save', async (key, value, help) => {
    const { picker, settings, homey } = await fixture();
    await picker.read(homey);
    const chosen = picker.choice(main.id);
    settings.set(key, value);
    inventory.mockClear();
    expect(await picker.read(homey)).toMatchObject({ meters: [], help: expect.stringContaining(help) });
    expect(inventory).not.toHaveBeenCalled();
    expect(() => picker.choice(main.id)).toThrow();
    await expect(saveMeter(homey, chosen)).rejects.toThrow();
    expect(settings.get(key)).toEqual(value);
    expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBeNull();
  });

  it('offers the meter step in pairing only while the home has no power source', async () => {
    const { homey, settings } = await fixture();
    expect(needsMeterStep(homey)).toBe(true);
    settings.set(POWER_SOURCE, 'homey_energy');
    expect(needsMeterStep(homey)).toBe(true);
    settings.set(HOMEY_ENERGY_METER_DEVICE_ID, main.id);
    expect(needsMeterStep(homey)).toBe(false);
    settings.set(POWER_SOURCE, 'flow');
    expect(needsMeterStep(homey)).toBe(false);
    settings.set(POWER_SOURCE, null);
    expect(needsMeterStep(homey)).toBe(true);
    settings.set(MAIN_POWER_CONTROL_MODE, { mode: 'price_only', generation: 2 });
    expect(needsMeterStep(homey)).toBe(false);
  });

  it('rejects a stale generation even after a return to metered control', async () => {
    const { picker, homey, settings } = await fixture();
    await picker.read(homey);
    const saving = saveMeter(homey, picker.choice(main.id));
    settings.set(MAIN_POWER_CONTROL_MODE, { mode: 'metered', generation: 2 });
    await expect(saving).rejects.toThrow();
    expect(settings.get(POWER_SOURCE)).toBeNull();
  });

  it.each([POWER_SOURCE, HOMEY_ENERGY_METER_DEVICE_ID, HOMES_CONFIG])(
    'does not treat a listed but unreadable %s as unconfigured', async (key) => {
      const { picker, settings, homey } = await fixture();
      settings.set(key, null);
      await expect(picker.read(homey)).rejects.toThrow();
      expect(() => picker.choice(main.id)).toThrow();
    },
  );

  it('accepts a pending choice if automatic adoption picked that same meter first', async () => {
    const { picker, device, homey, settings } = await fixture();
    inventory.mockResolvedValue([main]);
    await picker.read(homey);
    device.store.set(PENDING_METER, picker.choice(main.id));
    settings.set(HOMEY_ENERGY_METER_DEVICE_ID, main.id);
    settings.set(POWER_SOURCE, 'homey_energy');
    await startAndSettle(device);
    expect(device.store.get(METER_FAILED)).not.toBe(true);
    expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBe(main.id);
    await device.onUninit();
  });

  it('keeps a newer selection and lets Repair retry with a fresh preview', async () => {
    const { picker, device, homey, settings } = await fixture();
    await picker.read(homey);
    device.store.set(PENDING_METER, picker.choice(main.id));
    settings.set(HOMEY_ENERGY_METER_DEVICE_ID, other.id);
    settings.set(POWER_SOURCE, 'homey_energy');
    device.homey.app = { readInsightsSetup: () => 'ready', readInsightsConfiguration: vi.fn() };
    await startAndSettle(device);
    try {
      expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBe(other.id);
      expect(device.store.get(METER_FAILED)).toBe(true);
      await vi.waitFor(() => expect(device.warning).toContain('Repair'));
      const repair = new MeterPicker();
      expect(await repair.read(homey)).toMatchObject({ current: other.id });
      await saveMeter(homey, repair.choice(main.id));
      await device.meterSaved();
      expect(settings.get(HOMEY_ENERGY_METER_DEVICE_ID)).toBe(main.id);
      expect(device.store.get(METER_FAILED)).not.toBe(true);
      expect(device.warning).toBeNull();
    } finally {
      await device.onUninit();
    }
  });
});

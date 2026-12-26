import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { InsightsConfiguration, InsightsGroup } from '../../lib/app/insightsConfiguration';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceLevel } from '../../lib/price/priceLevels';
import { groupIds, readingGroups, SELECTION, selectedReadings, SUGGESTIONS } from '../../drivers/pels_insights/readings';
import { loadPelsInsightsDeviceClass, type PelsInsightsDeviceUnderTest } from '../helpers/pelsInsightsDeviceHarness';
import { CAPACITY_DRY_RUN, CAPACITY_ENABLED, CAPACITY_TARIFF } from '../../lib/utils/settingsKeys';
import { pelsHostDouble } from '../helpers/pelsHostDouble';
import { MockSettings } from '../mocks/homey';
import { partialDouble } from '../helpers/partialDouble';

type Result = { capabilities: string[]; store: Record<string, unknown>; data: { id: string } };
type Session = { setHandler: (event: string, handler: (data?: unknown) => unknown) => void };
type Driver = {
  onPair(session: Session): void;
  onRepair(session: Session, device: PelsInsightsDeviceUnderTest): void;
};

const selected = { state: 'selected' } as const;
const hidden = { state: 'hidden', reason: 'Different tariff' } as const;
const optional = { state: 'optional', reason: 'Off' } as const;

async function session(device?: PelsInsightsDeviceUnderTest, host: object = {}) {
  const handlers = new Map<string, (data?: unknown) => unknown>();
  const channel = { setHandler: (event: string, handler: (data?: unknown) => unknown) => handlers.set(event, handler) };
  const readInsightsConfiguration = async (): Promise<InsightsConfiguration> => ({
    setup: 'no_meter_reading',
    groups: { modeDevices: selected, limits: selected, prices: selected, power: selected,
      monthlyCapacity: hidden, monthPeak: hidden, peakHours: hidden, dailyBudget: optional, solar: optional },
  });
  const module = await import('../../drivers/pels_insights/driver.js');
  const DriverClass = module.default as unknown as new () => Driver;
  const driver = new DriverClass();
  Object.assign(driver, { homey: {
    settings: new MockSettings(),
    app: Object.assign(host, { readInsightsConfiguration, readInsightsSetup: () => 'no_meter_reading' }),
    __: () => 'PELS Insights', manifest: { capabilities: { pels_controlled_power: { title: { en: 'Managed device usage' } } } },
  } });
  if (device) driver.onRepair(channel, device);
  else driver.onPair(channel);
  return async (event: string, data?: unknown) => {
    const handler = handlers.get(event);
    if (!handler) throw new Error('Missing handler');
    return handler(data);
  };
}

async function start(groups?: InsightsGroup[]) {
  const Device = await loadPelsInsightsDeviceClass();
  const device = new Device();
  device.installed = new Set(groups ? selectedReadings(groups) : []);
  if (groups) device.store.set(SELECTION, groups);
  const planStatuses = createPlanStatusRegistry();
  const currentPriceLevels = new CurrentPriceLevels();
  device.homey.app = { planStatuses, currentPriceLevels };
  await device.onInit();
  onTestFinished(() => device.onUninit());
  return { device, planStatuses, currentPriceLevels };
}

describe('Insights pairing and Repair', () => {
  it('pairs from the Homey device list with the driver readings and no stored selection', async () => {
    const pair = await session();
    expect(await pair('list_devices')).toEqual([
      { name: 'PELS Insights', data: { id: expect.stringMatching(/^pels-insights-/) } },
    ]);
  });

  it('lets an unconfigured home pair twice with independent selections in display order', async () => {
    const send = await session();
    const model = await send('read');
    // A meter is optional: no notice about one the home never chose.
    expect(model).toMatchObject({ repair: false, meterStep: true, setup: '' });
    const groups = ['dailyBudget', 'modeDevices'];
    const first = await send('pair', { groups, meterId: null }) as Result;
    expect(first.capabilities).toEqual([...readingGroups.modeDevices, ...readingGroups.dailyBudget]);
    expect(first.store[SELECTION]).toEqual(['modeDevices', 'dailyBudget']);
    expect(first.store[SUGGESTIONS]).toEqual(['modeDevices', 'power', 'limits', 'prices']);
    const second = await send('pair', { groups: ['modeDevices'], meterId: null }) as Result;
    expect(second.data.id).not.toBe(first.data.id);
    expect(second.capabilities).toEqual(readingGroups.modeDevices);
    await expect(send('pair', { groups: ['prices'], meterId: null })).rejects.toThrow('Review');
    await expect(send('pair', { groups: groupIds, meterId: null })).rejects.toThrow('Review');
    await expect(send('pair', { groups, meterId: 'invented' })).rejects.toThrow('listed');
  });

  it.each([[true, true, true], [false, true, false], [true, false, false]])(
    'mentions Simulation mode only once it is known to be on (setting %s, read %s)', async (dryRun, accepted, shown) => {
      const send = await session(undefined, pelsHostDouble({
        getCapacityScalars: () => ({ dryRun }), capacitySettingsStore: { hasAcceptedScalars: () => accepted },
      }));
      expect(await send('read')).toMatchObject({ simulation: shown });
    },
  );

  it('preserves the original 13 readings on upgrade, including through an abandoned Repair', async () => {
    const { device } = await start();
    expect(device.installed?.size).toBe(13);
    expect(device.hasCapability('pels_price_now')).toBe(false);
    const send = await session(device);
    await send('read');
    await send('readings', { groups: ['modeDevices'] });
    expect(device.installed?.size).toBe(13);
    expect(device.getStoreValue(SELECTION)).toBeUndefined();
    await expect(send('meter', { meterId: 'invented' })).rejects.toThrow('listed');
  });

  it('adds new readings to retained legacy groups only when Repair is saved', async () => {
    const { device } = await start();
    const send = await session(device);
    await send('read');
    const groups = ['modeDevices', 'power', 'limits', 'prices', 'dailyBudget'];
    expect(await send('readings', { groups })).toEqual({ removed: [] });
    expect(device.installed?.size).toBe(16);
    expect(device.hasCapability('pels_price_now')).toBe(true);
    expect(device.hasCapability('pels_peak_demand_target')).toBe(true);
  });

  it('follows the Simulation mode setting, and shows nothing until PELS has read it', async () => {
    const { device } = await start(['modeDevices']);
    let accepted = false;
    let dryRun = true;
    device.homey.app = pelsHostDouble({
      getCapacityScalars: () => ({ dryRun }), capacitySettingsStore: { hasAcceptedScalars: () => accepted },
    });
    const change = async () => {
      device.homey.settings.set(CAPACITY_DRY_RUN, dryRun);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      return device.capabilityValues.get('pels_simulation_mode');
    };
    expect(await change()).toBeUndefined();
    accepted = true;
    expect(await change()).toBe(true);
    dryRun = false;
    expect(await change()).toBe(false);
  });

  it('refreshes tariffs after the host starts and stops listening on deletion', async () => {
    const { device } = await start(['modeDevices', 'peakHours']);
    const readPeakHours = vi.fn(() => ({ active: true, nextChangeMs: null }));
    device.homey.app = pelsHostDouble({
      getCapacityScalars: () => ({ periodMinutes: 60, capacityEnabled: true }),
      capacitySettingsStore: { hasAcceptedScalars: () => true, readPeakHours },
    });
    device.homey.settings.set(CAPACITY_TARIFF, {});
    device.homey.settings.set(CAPACITY_ENABLED, true);
    await vi.waitFor(() => expect(device.capabilityValues.get('pels_peak_hours')).toBe(true));
    await device.onDeleted();
    device.homey.settings.set(CAPACITY_TARIFF, {});
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(readPeakHours).toHaveBeenCalledTimes(1);
  });

  it('lists installed hidden groups and binds the removal warning to the exact choice', async () => {
    const { device } = await start(['modeDevices', 'power', 'monthPeak']);
    const send = await session(device);
    expect(await send('read')).toMatchObject({ repair: true, groups: expect.arrayContaining([
      expect.objectContaining({ id: 'monthPeak', selected: true, reason: hidden.reason }),
    ]) });
    const groups = ['modeDevices', 'prices'];
    const preview = await send('readings', { groups, confirmRemoval: true });
    expect(preview).toMatchObject({ removed: expect.arrayContaining(['Managed device usage']) });
    const revised = { groups: [...groups, 'monthPeak'], confirmRemoval: true };
    expect(await send('readings', revised)).not.toEqual({ removed: [] });
    expect(device.hasCapability('pels_controlled_power')).toBe(true);
    expect(await send('readings', revised)).toEqual({ removed: [] });
    expect(device.getCapabilities()).toEqual([
      ...readingGroups.modeDevices, ...readingGroups.monthPeak, ...readingGroups.prices,
    ]);
    const restarted = await start(device.getStoreValue(SELECTION) as InsightsGroup[]);
    expect(restarted.device.hasCapability('pels_controlled_power')).toBe(false);
    expect(restarted.device.hasCapability('pels_price_now')).toBe(true);
  });

  it('queues publications during removal and replays the latest status to added readings', async () => {
    const { device, planStatuses } = await start(['modeDevices', 'power']);
    const send = await session(device);
    await send('read');
    const groups = ['modeDevices', 'limits'];
    await send('readings', { groups });
    const write = vi.spyOn(device, 'setCapabilityValue');
    vi.spyOn(device, 'removeCapability').mockImplementationOnce(async (id) => {
      planStatuses.publish('main', partialDouble<PelsStatus>({ hourlyUsageKwh: 3, powerLimitKw: 5, devicesOn: 2 }));
      await Promise.resolve();
      device.installed?.delete(id);
    });
    await send('readings', { groups, confirmRemoval: true });
    await vi.waitFor(() => expect(device.capabilityValues.get('pels_hourly_limit_kw')).toBe(5));
    expect(write).not.toHaveBeenCalledWith('pels_hourly_usage', expect.anything());
  });

  it('never shows an older price or status after a newer one when several arrive during Repair', async () => {
    const { device, planStatuses, currentPriceLevels } = await start(['modeDevices', 'power', 'prices']);
    const send = await session(device);
    await send('read');
    const groups = ['modeDevices', 'prices'];
    await send('readings', { groups });
    const write = vi.spyOn(device, 'setCapabilityValue');
    vi.spyOn(device, 'removeCapability').mockImplementationOnce(async (id) => {
      for (const step of [1, 2]) {
        currentPriceLevels.publish({
          level: PriceLevel.NORMAL, prices: { importPrice: step, exportPrice: null, unit: 'kr/kWh' },
        });
        planStatuses.publish('main', partialDouble<PelsStatus>({ devicesOn: step }));
      }
      device.installed?.delete(id);
    });
    await send('readings', { groups, confirmRemoval: true });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(device.capabilityValues.get('pels_price_now')).toBe(2);
    expect(device.capabilityValues.get('pels_devices_on')).toBe(2);
    expect(write).not.toHaveBeenCalledWith('pels_price_now', 1);
    expect(write).not.toHaveBeenCalledWith('pels_devices_on', 1);
  });

  it('leaves removals for a new confirmation after a failed addition and keeps accepting plans', async () => {
    const { device, planStatuses } = await start(['modeDevices', 'power']);
    const send = await session(device);
    await send('read');
    const groups = ['modeDevices', 'prices'];
    await send('readings', { groups });
    vi.spyOn(device, 'addCapability').mockRejectedValueOnce(new Error('interrupted'));
    await expect(send('readings', { groups, confirmRemoval: true })).rejects.toThrow('interrupted');
    planStatuses.publish('main', partialDouble<PelsStatus>({ devicesOn: 3 }));
    await vi.waitFor(() => expect(device.capabilityValues.get('pels_devices_on')).toBe(3));
    const Device = await loadPelsInsightsDeviceClass();
    const next = new Device();
    next.installed = device.installed;
    next.store = device.store;
    await next.onInit();
    expect(next.hasCapability('pels_price_now')).toBe(true);
    expect(next.hasCapability('pels_controlled_power')).toBe(true);
    await next.onUninit();
  });
});

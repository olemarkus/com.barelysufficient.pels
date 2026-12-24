import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METER_FAILED } from '../../drivers/pels_insights/meter';
import { readingGroups, SUGGESTIONS } from '../../drivers/pels_insights/readings';
import { InsightsSetupWarning } from '../../drivers/pels_insights/setupWarning';
import type {
  InsightsApplicability, InsightsGroup, InsightsHost, InsightsSetup,
} from '../../lib/app/insightsConfiguration';
import { DAILY_BUDGET_ENABLED, HOMEY_ENERGY_METER_DEVICE_ID, POWER_SOURCE } from '../../lib/utils/settingsKeys';
import { FakeInsightsDeviceBase } from '../helpers/pelsInsightsDeviceHarness';

const selected = { state: 'selected' } as const;
const disabled: InsightsApplicability = { state: 'optional', reason: 'Off' };

function fixture() {
  const device = new FakeInsightsDeviceBase();
  device.installed = new Set(readingGroups.modeDevices);
  device.store.set(SUGGESTIONS, ['modeDevices', 'prices']);
  const groups: Record<InsightsGroup, InsightsApplicability> = {
    modeDevices: selected, prices: selected, dailyBudget: disabled, power: disabled, limits: disabled,
    monthlyCapacity: disabled, monthPeak: disabled, peakHours: disabled, solar: disabled,
  };
  const readInsightsSetup = vi.fn<() => InsightsSetup>().mockReturnValue('ready');
  const readInsightsConfiguration = vi.fn<InsightsHost['readInsightsConfiguration']>()
    .mockImplementation(async () => ({ groups, setup: readInsightsSetup() }));
  device.homey.app = { readInsightsSetup, readInsightsConfiguration };
  const warning = new InsightsSetupWarning(device);
  return { device, groups, warning, readInsightsSetup, readInsightsConfiguration };
}

describe('Insights Repair suggestions', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('suggests a newly relevant group and remembers a deliberate skip across restarts', async () => {
    const { device, groups, warning, readInsightsConfiguration } = fixture();
    await warning.start();
    expect(device.warning).toBeNull();
    groups.dailyBudget = selected;
    warning.settingChanged(DAILY_BUDGET_ENABLED);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.warning).toContain('Daily budget is on. Repair');
    expect(readInsightsConfiguration).toHaveBeenLastCalledWith('suggestions');
    const reads = readInsightsConfiguration.mock.calls.length;
    await warning.refresh();
    await warning.refresh();
    expect(device.warning).toContain('Daily budget');
    expect(readInsightsConfiguration).toHaveBeenCalledTimes(reads);
    device.store.set(SUGGESTIONS, ['modeDevices', 'prices', 'dailyBudget']);
    await warning.recheck();
    expect(device.warning).toBeNull();
    warning.stop();
    const restarted = new InsightsSetupWarning(device);
    await restarted.start();
    expect(device.warning).toBeNull();
    restarted.stop();
  });

  it('keeps setup ahead of suggestions and replaces the meter failure after a successful save', async () => {
    const { device, groups, warning, readInsightsSetup } = fixture();
    groups.power = selected;
    device.homey.settings.set(POWER_SOURCE, 'flow');
    readInsightsSetup.mockReturnValue('no_price_source');
    await warning.start();
    expect(device.warning).toContain('Choose a price source');
    readInsightsSetup.mockReturnValue('no_meter_reading');
    device.store.set(METER_FAILED, true);
    await warning.recheck();
    expect(device.warning).toContain('could not save');
    device.store.delete(METER_FAILED);
    await warning.recheck();
    expect(device.warning).toContain('first power reading');
    readInsightsSetup.mockReturnValue('ready');
    await warning.refresh();
    expect(device.warning).toContain('Repair this device to add Power');
    warning.stop();
  });

  it.each([POWER_SOURCE, HOMEY_ENERGY_METER_DEVICE_ID])(
    'clears a failed meter change when the user corrects %s in PELS settings', async (key) => {
      const { device, warning } = fixture();
      device.store.set(METER_FAILED, true);
      await warning.start();
      expect(device.warning).toContain('could not save');
      device.homey.settings.set(HOMEY_ENERGY_METER_DEVICE_ID, 'meter');
      device.homey.settings.set(POWER_SOURCE, 'homey_energy');
      warning.settingChanged(key);
      await vi.advanceTimersByTimeAsync(0);
      expect(device.store.has(METER_FAILED)).toBe(false);
      expect(device.warning).toBeNull();
      warning.stop();
    },
  );

  it('keeps the failure after a late meter ID event from an incomplete source change', async () => {
    const { device, warning } = fixture();
    device.homey.settings.set(HOMEY_ENERGY_METER_DEVICE_ID, 'meter');
    device.store.set(METER_FAILED, true);
    await warning.start();
    warning.settingChanged(HOMEY_ENERGY_METER_DEVICE_ID);
    warning.settingChanged(DAILY_BUDGET_ENABLED);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.store.get(METER_FAILED)).toBe(true);
    expect(device.warning).toContain('could not save');
    warning.stop();
  });

  it('honours installed groups even with older readings, and updates without a plan', async () => {
    const { device, groups, warning } = fixture();
    device.installed?.add('pels_headroom');
    groups.limits = selected;
    await warning.start();
    expect(device.warning).toBeNull();
    groups.solar = selected;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toContain('Solar');
    groups.solar = { state: 'unknown', reason: 'Check again.' };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toContain('Solar');
    groups.solar = disabled;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toBeNull();
    warning.stop();
  });

  it('does not guess recommendations for legacy or malformed store values', async () => {
    const { device, groups, warning, readInsightsConfiguration } = fixture();
    groups.solar = selected;
    device.store.delete(SUGGESTIONS);
    await warning.start();
    expect(device.warning).toBeNull();
    device.store.set(SUGGESTIONS, ['modeDevices', 42]);
    await warning.recheck();
    expect(readInsightsConfiguration).not.toHaveBeenCalled();
    expect(device.warning).toBeNull();
    warning.stop();
  });

  it('retries a failed read on the timer without polling on each plan', async () => {
    const { device, groups, warning, readInsightsConfiguration } = fixture();
    groups.solar = selected;
    readInsightsConfiguration.mockRejectedValueOnce(new Error('Configuration not ready'));
    await warning.start();
    await warning.refresh();
    await warning.refresh();
    expect(readInsightsConfiguration).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toContain('Solar');
    await warning.start();
    warning.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not write after shutdown during a configuration read', async () => {
    const { device, groups, warning, readInsightsConfiguration } = fixture();
    groups.power = selected;
    readInsightsConfiguration.mockImplementationOnce(async () => {
      warning.stop();
      return { groups, setup: 'ready' };
    });
    const setWarning = vi.spyOn(device, 'setWarning');
    await warning.start();
    expect(readInsightsConfiguration).toHaveBeenCalledOnce();
    expect(setWarning).not.toHaveBeenCalled();
  });
});

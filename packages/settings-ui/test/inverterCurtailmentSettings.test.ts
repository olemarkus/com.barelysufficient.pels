import { beforeEach, describe, expect, it, vi } from 'vitest';

const homey = vi.hoisted(() => ({
  callApi: vi.fn(), getApiReadModel: vi.fn(), getSetting: vi.fn(), getSettingFresh: vi.fn(),
  invalidateApiCache: vi.fn(), invalidateSettingCache: vi.fn(), setSetting: vi.fn(),
}));
vi.mock('../src/ui/homey.ts', () => homey);
import { h, render } from 'preact';
import { InverterCurtailmentSettings } from '../src/ui/views/InverterCurtailmentSettings.tsx';
import { InverterCurtailmentSettingsController } from '../src/ui/inverterCurtailmentSettings.ts';

const KEY = 'inverter_curtailment_devices';

describe('native inverter settings through existing channels', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    homey.getApiReadModel.mockResolvedValue({ inverterDevices: [{ id: 'pv', name: 'Roof inverter', usesHomeyApiKey: false, setupNeed: 'none' }] });
    homey.getSetting.mockResolvedValue({ pv: false, other: true });
    homey.setSetting.mockResolvedValue(undefined);
  });

  async function loaded() {
    const controller = new InverterCurtailmentSettingsController(vi.fn());
    controller.ensureLoaded();
    await vi.waitFor(() => expect(controller.props().read).not.toBeNull());
    return controller;
  }

  it('uses ui_devices for controls and Homey.get for the opt-in map', async () => {
    const controller = await loaded();
    expect(homey.getApiReadModel).toHaveBeenCalledWith('/ui_devices');
    expect(homey.getSetting).toHaveBeenCalledWith(KEY);
    expect(controller.props().read?.selected).toEqual({ pv: false, other: true });
    expect(homey.callApi).not.toHaveBeenCalled();
  });

  it('merges only into the fresh complete map, preserving runtime opt-outs and invisible entries', async () => {
    const controller = await loaded();
    homey.getSettingFresh.mockResolvedValue({ other: false, invisible: true });
    controller.props().onEnabledChange('pv', true);
    await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith(KEY, {
      pv: true, other: false, invisible: true,
    }));
  });

  it.each([null, undefined])('requires a fresh owner-resolved bootstrap for a missing fresh read (%s)', async (missing) => {
    const controller = await loaded();
    homey.getSettingFresh.mockResolvedValue(missing);
    homey.callApi.mockResolvedValue({ settings: { [KEY]: {} } });
    controller.props().onEnabledChange('pv', true);
    await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith(KEY, { pv: true }));
    expect(homey.callApi).toHaveBeenCalledWith('GET', '/ui_bootstrap');
  });

  it.each([null, { pv: 'yes' }, undefined])('refuses a write when owner confirmation is unavailable or malformed (%s)', async (raw) => {
    const controller = await loaded();
    homey.getSettingFresh.mockResolvedValue(null);
    homey.callApi.mockResolvedValue({ settings: { [KEY]: raw } });
    controller.props().onEnabledChange('pv', true);
    await vi.waitFor(() => expect(controller.props().error).toContain('not saved'));
    expect(homey.setSetting).not.toHaveBeenCalled();
    expect(controller.props().read?.selected).toEqual({ pv: false, other: true });
  });

  it('keeps the last visible read and reports a refused scoped roster', async () => {
    const controller = await loaded();
    homey.getApiReadModel.mockResolvedValue({ inverterDevices: [], continuousBatteryPlans: {}, homeScope: { state: 'unavailable' } });
    controller.props().onRetry();
    await vi.waitFor(() => expect(controller.props().error).toContain('could not be loaded'));
    expect(controller.props().read?.devices).toEqual([{ id: 'pv', name: 'Roof inverter', usesHomeyApiKey: false, setupNeed: 'none' }]);
    expect(homey.setSetting).not.toHaveBeenCalled();
  });

  it('invalidates malformed cached settings before retrying the read', async () => {
    homey.getSetting.mockResolvedValue({ pv: 'invalid' });
    const controller = new InverterCurtailmentSettingsController(vi.fn());
    controller.ensureLoaded();
    await vi.waitFor(() => expect(controller.props().error).toContain('could not be loaded'));
    homey.invalidateSettingCache.mockImplementation(() => {
      homey.getSetting.mockResolvedValue({ pv: true });
    });
    controller.props().onRetry();
    await vi.waitFor(() => expect(controller.props().read?.selected).toEqual({ pv: true }));
    expect(homey.invalidateSettingCache).toHaveBeenCalledWith(KEY);
    expect(controller.props().error).toBe('');
  });

  describe('an inverter that runs on the Homey API key', () => {
    const solax = { id: 'pv', name: 'Roof inverter', usesHomeyApiKey: true, setupNeed: 'homey_api_key' };

    it('says what the inverter needs and offers the shared key once', async () => {
      homey.getApiReadModel.mockResolvedValue({ inverterDevices: [solax, { ...solax, id: 'pv2', name: 'Garage' }] });
      homey.callApi.mockResolvedValue({ configured: false, state: 'not_configured' });
      const container = document.createElement('div');
      const controller: InverterCurtailmentSettingsController = new InverterCurtailmentSettingsController(() => {
        render(h(InverterCurtailmentSettings, controller.props()), container);
      });
      controller.ensureLoaded();
      await vi.waitFor(() => expect(container.querySelector('md-filled-text-field')).not.toBeNull());
      expect(homey.callApi).toHaveBeenCalledWith('GET', '/ui_charging_access');
      expect(container.textContent?.match(/Add a Homey API key with Flow permission to let PELS control this inverter\./g))
        .toHaveLength(2);
      expect(container.querySelectorAll('a[href*="API-Keys"]')).toHaveLength(1);
    });

    it('reads the inverters again after the key changed', async () => {
      homey.getApiReadModel.mockResolvedValue({ inverterDevices: [solax] });
      homey.callApi.mockResolvedValue({ configured: true, state: 'ready' });
      const controller = await loaded();
      homey.getApiReadModel.mockResolvedValue({ inverterDevices: [{ ...solax, setupNeed: 'none' }] });
      controller.apiKeyChanged();
      await vi.waitFor(() => expect(controller.props().read?.devices[0]?.setupNeed).toBe('none'));
      expect(homey.invalidateApiCache).toHaveBeenCalledWith('/ui_devices');
    });

    it('loads no key for inverters PELS limits in watts, and refuses an unknown need', async () => {
      const controller = await loaded();
      expect(homey.callApi).not.toHaveBeenCalled();
      homey.getApiReadModel.mockResolvedValue({ inverterDevices: [{ ...solax, setupNeed: 'later' }] });
      controller.props().onRetry();
      await vi.waitFor(() => expect(controller.props().error).toContain('could not be loaded'));
    });
  });
});

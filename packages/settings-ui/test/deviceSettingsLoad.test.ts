import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installHomeyMock, type MockHomeyClient } from './helpers/homeyApiMock.ts';
import {
  CAPACITY_PRIORITIES, DEVICE_CONTROL_PROFILES, DEVICE_PHASE_CONNECTIONS, EV_BOOST_SETTINGS, MANAGED_DEVICES,
  MODE_DEVICE_TARGETS, PRICE_OPTIMIZATION_SETTINGS, RESPECT_EXTERNAL_OFF_DEVICES, TEMPERATURE_BOOST_SETTINGS,
} from '../../shared-domain/src/settings/settingsKeys.ts';

vi.mock('../src/ui/deferredObjectiveSettings.ts', async (original) => ({
  ...await original<object>(), loadDeferredObjectiveSettings: vi.fn(async () => {}),
}));

const PRICE = {
  enabled: true, cheapDelta: 5, expensiveDelta: -5, priceConfigured: true,
  surplusWilling: false, surplusDelta: 2, gridWhenPanelsStop: false,
};
const PROFILE = { model: 'stepped_load', steps: [{ id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 1250 }] };

const settingsFor = (...ids: string[]) => {
  const map = (value: unknown) => Object.fromEntries(ids.map((id) => [id, value]));
  return {
    [MANAGED_DEVICES]: map(true),
    [RESPECT_EXTERNAL_OFF_DEVICES]: map(true),
    [DEVICE_PHASE_CONNECTIONS]: map('L1'),
    [DEVICE_CONTROL_PROFILES]: map(PROFILE),
    [TEMPERATURE_BOOST_SETTINGS]: map({ enabled: true, boostBelowC: 40 }),
    [EV_BOOST_SETTINGS]: map({ enabled: true, boostBelowPercent: 40 }),
    [PRICE_OPTIMIZATION_SETTINGS]: map(PRICE),
    [CAPACITY_PRIORITIES]: { Home: Object.fromEntries(ids.map((id, index) => [id, index + 1])) },
    [MODE_DEVICE_TARGETS]: { Home: map(21) },
  };
};

describe('the page after the runtime cleared a device', () => {
  let homey: MockHomeyClient;
  beforeEach(() => {
    vi.resetModules();
    homey = installHomeyMock({ settings: settingsFor('gone', 'kept') });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('holds nothing of the device in any copy it could save from', async () => {
    const { setHomeyClient } = await import('../src/ui/homey.ts');
    setHomeyClient(homey as never);
    const { state } = await import('../src/ui/state.ts');
    const { reloadAfterDeviceDataClear } = await import('../src/ui/deviceSettingsLoad.ts');
    const copies = () => Object.fromEntries(Object.entries({
      managed: state.managedMap, externalOff: state.respectExternalOffMap, phases: state.devicePhaseConnectionMap,
      profiles: state.deviceControlProfiles, temperatureBoost: state.temperatureBoostSettings,
      evBoost: state.evBoostSettings, price: state.priceOptimizationSettings,
      priorities: state.capacityPriorities.Home, targets: state.modeTargets.Home,
    }).map(([copy, map]) => [copy, Object.keys(map ?? {}).sort()]));
    const every = (...ids: string[]) => Object.fromEntries(Object.keys(copies()).map((copy) => [copy, ids]));
    await reloadAfterDeviceDataClear();
    expect(copies()).toEqual(every('gone', 'kept'));

    Object.assign(homey.__settingsStore, settingsFor('kept'));
    await reloadAfterDeviceDataClear();
    expect(copies()).toEqual(every('kept'));
  });
});

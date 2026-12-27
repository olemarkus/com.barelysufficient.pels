import { vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DAILY_BUDGET_ENABLED,
  DEVICE_TARGET_POWER_CONFIGS, EV_CHARGE_TARGET_SETTINGS, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, mockHomeyInstance } from '../mocks/homey';

export function seedEverydayHome(ids: string[], capacityKw: number, stepped = false): void {
  const { settings } = mockHomeyInstance;
  const enabled = Object.fromEntries(ids.map((id) => [id, true]));
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_LIMIT_KW, capacityKw);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, enabled);
  settings.set(CONTROLLABLE_DEVICES, enabled);
  settings.set(NATIVE_EV_WIRING_DEVICES, enabled);
  if (stepped) settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [ids[0]!]: { enabled: true, preset: 'ev_charger_1_phase', max: 3680 },
  });
  settings.set(EV_CHARGE_TARGET_SETTINGS, Object.fromEntries(ids.map((id) => [
    id, { targetPercent: 50, chargeBeforeLevelKnown: true },
  ])));
}

export const everydayChargingProfile = (percent = 40) => ({
  updatedAtMs: Date.now(),
  lastSample: { observedAtMs: Date.now(), value: percent },
  kwhPerUnit: {
    sampleCount: 8, mean: 0.25, m2: 0, min: 0.25, max: 0.25,
    confidence: 'high' as const, lastUpdatedMs: Date.now(),
  },
  acceptedSamples: 8,
  rejectedSamples: 0,
});

const reportDraw = async (charger: MockDevice, watts: number): Promise<void> => {
  await charger.setCapabilityValue('evcharger_charging', watts > 0);
  await charger.setCapabilityValue('evcharger_charging_state', watts > 0 ? 'plugged_in_charging' : 'plugged_in_paused');
  await charger.setCapabilityValue('measure_power', watts);
};

export const createEverydayCharger = async (id: string, stepped = false, percent = 40): Promise<MockDevice> => {
  const charger = new MockDevice(id, id, [
    'measure_battery', 'measure_power', 'evcharger_charging', 'evcharger_charging_state',
    ...(stepped ? ['onoff', 'target_charger_current'] : []),
  ], 'evcharger');
  if (stepped) {
    charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
    charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 16, step: 1, setable: true });
    await charger.setCapabilityValue('onoff', true);
    await charger.setCapabilityValue('target_charger_current', 0);
  } else {
    charger.setSettings({ load: 3680 });
  }
  await charger.setCapabilityValue('measure_battery', percent);
  await reportDraw(charger, 0);
  return charger;
};

/** Echo switch and current writes into observed charging state, recording every command in watts. */
export function observeChargingCommands(chargers: MockDevice[]): Map<string, number[]> {
  const writes = new Map<string, number[]>(chargers.map(({ idValue }) => [idValue, []]));
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    for (const charger of chargers) {
      const prefix = `manager/devices/device/${charger.idValue}/capability/`;
      if (path !== `${prefix}evcharger_charging` && path !== `${prefix}target_charger_current`) continue;
      const { value } = body as { value: number | boolean };
      const amps = typeof value === 'boolean' ? Number(value) * 16 : value;
      const watts = amps >= 6 ? amps * 230 : 0;
      writes.get(charger.idValue)!.push(watts);
      await reportDraw(charger, watts);
    }
  });
  return writes;
}

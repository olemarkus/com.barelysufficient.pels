import { describe, expect, it } from 'vitest';
import { getCapabilityAdapter, getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { wallboxAdapter } from '../../lib/device/wallbox';
import { wallboxEvAdapter } from '../../lib/device/wallboxEv';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

/** A Wallbox EV app charger. */
const wallboxEv = ['locked', 'evcharger_charging_state', 'evcharger_charging', 'measure_power', 'measure_current',
  'max_charging_current', 'meter_power.charged', 'meter_power.total', 'target_power', 'target_power_mode', 'status',
  'status_code', 'car_connected', 'eco_smart', 'last_updated', 'alarm_connectivity'];
/** A community Wallbox app charger from 2.0.0. */
const wallboxCharger = ['locked', 'evcharger_charging_state', 'evcharger_charging', 'meter_power.charged',
  'measure_current', 'measure_power', 'target_power', 'target_power_mode', 'status'];

const device = (driverId: string, capabilities: readonly string[]): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS, id: 'charger', name: 'Charger', class: 'evcharger', driverId, capabilities: [...capabilities],
});

describe('Wallbox EV adapter', () => {
  it('resolves each Wallbox app\'s chargers to their own adapter by capabilities', () => {
    expect(getCapabilityAdapter(wallboxEv)).toBe(wallboxEvAdapter);
    expect(getCapabilityAdapter(wallboxCharger)).toBe(wallboxAdapter);
  });

  it('resolves each Wallbox app\'s chargers to their own adapter by driver', () => {
    expect(getDeviceAdapter(device('homey:app:nl.luukschakenraad.wallbox:wallbox', wallboxEv))).toBe(wallboxEvAdapter);
    expect(getDeviceAdapter(device('nl.luukschakenraad.wallbox:wallbox', wallboxEv))).toBe(wallboxEvAdapter);
    expect(getDeviceAdapter(device('homey:app:nl.xseth.wallbox:wallbox', wallboxCharger))).toBe(wallboxAdapter);
  });
});

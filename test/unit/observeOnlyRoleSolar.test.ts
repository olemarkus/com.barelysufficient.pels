import { describe, expect, it } from 'vitest';
import { resolveDeviceClassKey } from '../../lib/device/transport/managerHelpers';
import { shouldDropAfterControlState, type ManagedFilterDecision } from '../../lib/device/transport/managerManagedFilter';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

// A solar device is MANAGED OBSERVE-ONLY, exactly like a battery: PELS never controls
// it. These lock the four shared parse seams for the solar role.
const managedDecision: ManagedFilterDecision = { filterActive: true, isManaged: true };

describe('resolveDeviceClassKey — solar normalization (detection == survival)', () => {
  it('normalizes a class:solarpanel device to the "solarpanel" class-key', () => {
    const dev: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 's1', name: 'Solar', class: 'solarpanel', capabilities: ['measure_power', 'meter_power'],
    };
    expect(resolveDeviceClassKey(dev)).toBe('solarpanel');
  });

  it('does NOT normalize a non-solar grid meter (export cap, class:sensor) to "solarpanel"', () => {
    const grid: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'grid', name: 'Grid meter', class: 'sensor',
      energy: { meterPowerExportedCapability: 'meter_power.exported' },
      capabilities: ['measure_power'],
    };
    // FIX 1: the export property is NOT the solar identity gate. A class:'sensor' meter
    // is not in the supported set and is not solar, so it resolves to null (dropped),
    // never to 'solarpanel'.
    expect(resolveDeviceClassKey(grid)).toBeNull();
  });

  it('leaves a non-solar supported class unchanged', () => {
    expect(resolveDeviceClassKey({ ...HOMEY_DEVICE_FIELDS, id: 'h', name: 'Heater', class: 'heater' })).toBe('heater');
  });
});

describe('shouldDropAfterControlState — solar device', () => {
  it('KEEPS a solar device on the runtime path despite undefined currentOn', () => {
    expect(shouldDropAfterControlState('runtime', managedDecision, undefined, 'solarpanel')).toBe(false);
  });

  it('DROPS a solar device from the ui_picker (its "manage" toggle is a no-op)', () => {
    expect(shouldDropAfterControlState('ui_picker', managedDecision, undefined, 'solarpanel')).toBe(true);
  });

  it('still drops a NON-observe-only device with undefined currentOn on the runtime path (unchanged)', () => {
    expect(shouldDropAfterControlState('runtime', managedDecision, undefined, 'heater')).toBe(true);
  });
});

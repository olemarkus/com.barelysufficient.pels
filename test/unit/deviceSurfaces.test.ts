import { describe, expect, it } from 'vitest';
import { projectDeviceSurfaces } from '../../lib/device/deviceSurfaces';
import { joinObservedDeviceDescriptors } from '../../lib/device/deviceReadSources';
import type {
  DeviceDescriptorRead,
  ProjectedObservedDeviceState,
} from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';

// What this module owns is the JOIN and the untracked-device projection. Reading
// devices out of the transport belongs to `deviceReads`, and is specced there.

const descriptor = (id: string, name = id): DeviceDescriptorRead => ({
  id,
  name,
  deviceClass: 'heater',
  deviceType: 'onoff',
  isEvCharger: false,
  isBatteryOrSolar: false,
  binaryControllable: true,
  powerCapable: false,
  controllable: true,
  managed: true,
  budgetExempt: false,
  capabilities: ['onoff'],
  expectedPowerKw: 2,
  expectedPowerSource: 'manual',
});

const observed = (id: string): ProjectedObservedDeviceState => ({
  id,
  name: `${id} (observed)`,
  targets: [],
  binaryControl: { on: true },
  available: true,
  measuredPowerKw: 1.5,
});

describe('joinObservedDeviceDescriptors', () => {
  it('carries both surfaces, identity from the descriptor', () => {
    const joined = joinObservedDeviceDescriptors(
      [descriptor('a', 'Heater')],
      () => observed('a'),
    )[0];
    expect(joined).toEqual({
      id: 'a',
      // Identity is the transport's: a rename arrives as a device.update with no
      // observed change, which the projection is not told about. (The fixture
      // names differ only to make the order visible.)
      name: 'Heater',
      deviceClass: 'heater',
      deviceType: 'onoff',
      isEvCharger: false,
      isBatteryOrSolar: false,
      binaryControllable: true,
      powerCapable: false,
      controllable: true,
      managed: true,
      budgetExempt: false,
      capabilities: ['onoff'],
      expectedPowerKw: 2,
      expectedPowerSource: 'manual',
      targets: [],
      binaryControl: { on: true },
      available: true,
      measuredPowerKw: 1.5,
    });
  });
});

describe('projectDeviceSurfaces', () => {
  it('bounds an untracked (picker) device to the two declared surfaces', () => {
    const parsed = {
      ...descriptor('p'),
      ...observed('p'),
      binaryCapabilityId: 'onoff',
      flowBackedCapabilityIds: ['onoff'],
    } as unknown as TransportDeviceSnapshot;
    const [surfaces] = projectDeviceSurfaces([parsed]);
    expect(Object.keys(surfaces!).sort()).toEqual([
      'available', 'binaryControl', 'binaryControllable', 'budgetExempt', 'capabilities', 'controllable',
      'deviceClass', 'deviceType', 'expectedPowerKw', 'expectedPowerSource', 'id', 'isBatteryOrSolar',
      'isEvCharger', 'managed', 'measuredPowerIsDirectMeasurement', 'measuredPowerKw', 'name', 'powerCapable',
      'targets',
    ]);
    expect(surfaces).not.toBe(parsed);
    expect(projectDeviceSurfaces([])).toEqual([]);
  });
});

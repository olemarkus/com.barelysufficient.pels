import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevicePowerSetupEntry, DevicePowerSetupRead } from '../../contracts/src/settingsUi/devices.ts';
import { DEVICE_POWER_SOURCES } from '../../shared-domain/src/settings/settingsKeys.ts';
import { createHomeyMock } from './helpers/homeyApiMock.ts';

vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn(), showToastError: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn() }));

const entry = (id: string, overrides: Partial<DevicePowerSetupEntry> = {}): DevicePowerSetupEntry => ({
  id, name: id, homeId: 'main', configured: false, sourceId: null, sourceReady: false,
  usedBy: null, acceptsMeteringSocket: true, ...overrides,
});

const setup = (devices: DevicePowerSetupEntry[], usedBy: string | null): DevicePowerSetupRead => ({
  devices, waitingForValue: [], temperatureSensorsByHome: {},
  meteringSockets: [{ id: 'plug', name: 'Plug', homeId: 'main', usedBy, state: 'selectable', measuredPowerW: 0 }],
});

const DRAFT = { source: 'plug', switchId: '', lastResort: false, maximum: '' };

describe('saving a metering socket', () => {
  beforeEach(() => { vi.resetModules(); });

  const load = async (stored: Record<string, string | null>) => {
    const homey = createHomeyMock({ settings: { [DEVICE_POWER_SOURCES]: stored } });
    const { setHomeyClient } = await import('../src/ui/homey.ts');
    setHomeyClient(homey);
    const { persistDeviceSetup } = await import('../src/ui/devicePowerSetupWrites.ts');
    return { homey, persistDeviceSetup };
  };

  it('takes over the socket of a device Homey no longer has', async () => {
    const { homey, persistDeviceSetup } = await load({ gone: 'plug', other: null });
    const heater = entry('heater');
    expect(await persistDeviceSetup(setup([heater, entry('other', { configured: true })], null), heater, DRAFT)).toBe(true);
    expect(homey.__settingsStore[DEVICE_POWER_SOURCES]).toEqual({ other: null, heater: 'plug' });
  });

  it('leaves the socket with a device Homey lists', async () => {
    const { homey, persistDeviceSetup } = await load({ other: 'plug' });
    const heater = entry('heater');
    const other = entry('other', { configured: true, sourceId: 'plug' });
    expect(await persistDeviceSetup(setup([heater, other], 'other'), heater, DRAFT)).toBe(false);
    expect(homey.__settingsStore[DEVICE_POWER_SOURCES]).toEqual({ other: 'plug' });
  });
});

describe('turning on Managed for a metering socket', () => {
  beforeEach(() => { vi.resetModules(); });

  const manage = async (
    read: DevicePowerSetupRead, stored: Record<string, string | null>, turnOffAgain = false,
  ) => {
    const homey = createHomeyMock({ settings: { [DEVICE_POWER_SOURCES]: stored } });
    const { setHomeyClient } = await import('../src/ui/homey.ts');
    setHomeyClient(homey);
    const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetupSockets.ts');
    acceptDevicePowerSetup(read);
    const [{ applyManagedOptIn }, { beginManagedControlIntent }] = await Promise.all([
      import('../src/ui/deviceDetail/managedOptIn.ts'), import('../src/ui/managedControlIntent.ts'),
    ]);
    const refresh = vi.fn();
    const applied = applyManagedOptIn('plug', beginManagedControlIntent('plug'), {}, refresh, refresh);
    if (turnOffAgain) beginManagedControlIntent('plug');
    await applied;
    return homey;
  };

  it('takes the socket over from a device Homey no longer has', async () => {
    const homey = await manage(setup([entry('other', { configured: true })], null), { gone: 'plug', other: null });
    expect(homey.__settingsStore[DEVICE_POWER_SOURCES]).toEqual({ other: null });
  });

  it('leaves the assignment of a device Homey lists', async () => {
    const other = entry('other', { configured: true, sourceId: 'plug' });
    const homey = await manage(setup([other], 'other'), { other: 'plug' });
    expect(homey.__settingsStore[DEVICE_POWER_SOURCES]).toEqual({ other: 'plug' });
  });

  it('leaves the assignment when Managed is turned off again before it is written', async () => {
    const homey = await manage(setup([], null), { gone: 'plug' }, true);
    expect(homey.__settingsStore[DEVICE_POWER_SOURCES]).toEqual({ gone: 'plug' });
    expect(homey.set).not.toHaveBeenCalled();
  });

  it('writes nothing for a socket no assignment names', async () => {
    const homey = await manage(setup([], null), { other: 'another-plug' });
    expect(homey.set).not.toHaveBeenCalledWith(DEVICE_POWER_SOURCES, expect.anything(), expect.anything());
  });
});

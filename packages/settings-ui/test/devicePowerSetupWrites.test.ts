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

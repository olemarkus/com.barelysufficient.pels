import type Homey from 'homey';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import type { FlowBackedDeviceState } from '../../lib/device/flowBackedDeviceState';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import { createFlowBackedDeviceState } from '../../setup/flowBackedCardAccess';
import { SettingsRepository } from '../../setup/settingsRepository';
import { DEVICE_EXPECTED_POWER_OVERRIDES, LAST_RESORT_DEVICES } from '../../lib/utils/settingsKeys';
import {
  createImportingLearnedPowerPeakStore,
  createLearnedPowerPeakRepository,
} from '../../lib/device/learnedPowerPeakStore';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import type { DeviceExpectedPowerOverrides } from '../../packages/contracts/src/types';
import type { DevicePowerSetupEntry } from '../../packages/contracts/src/settingsUi/devices';
import { readLastResortDevices } from '../../packages/shared-domain/src/settings/lastResortDevices';
import { testLogger } from '../utils/testLogger';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

const relay = (id: string, overrides: Partial<DevicePowerSetupEntry> = {}): DevicePowerSetupEntry => ({
  id, name: id, homeId: 'main', configured: false, sourceId: null, usedBy: null, sourceReady: false, acceptsMeteringSocket: true,
  lastResortAvailable: true, defaultBinarySwitchAvailable: true, ...overrides,
});

/**
 * A figure typed in "Power when running" on an unmetered relay PELS limits
 * becomes the relay's last-resort maximum, once per boot. Only the Homey
 * settings store and the device setup read are faked.
 */
describe('typed power figure conversion', () => {
  let overrides: DeviceExpectedPowerOverrides;
  let setupEntries: DevicePowerSetupEntry[];
  let managed: Record<string, boolean>;
  let controllable: Record<string, boolean>;
  let failGrant: boolean;
  let grantWrites: number;

  const buildFlowBacked = (): FlowBackedDeviceState => {
    const homey = mockHomeyInstance as unknown as Homey.App['homey'];
    return createFlowBackedDeviceState(homey, {
      devicePowerSources: {},
      hasSavedPowerSource: () => false,
      get managedDevices() { return managed; },
      get controllableDevices() { return controllable; },
      get lastResortDevices() { return readLastResortDevices(homey.settings.get(LAST_RESORT_DEVICES)) ?? {}; },
      grantLastResortDevices: (grants) => {
        grantWrites += 1;
        if (failGrant) return false;
        const current = readLastResortDevices(homey.settings.get(LAST_RESORT_DEVICES)) ?? {};
        homey.settings.set(LAST_RESORT_DEVICES, { ...current, ...grants });
        return true;
      },
    }, {
      persistence: new SettingsRepository(homey),
      getStructuredLogger: () => testLogger,
      getFlowReportedCapabilities: () => ({}),
      setFlowReportedCapabilities: () => {},
      getDeviceManager: () => ({ readDevicePowerSetup: () => ({ devices: setupEntries }) }) as unknown as DeviceTransport,
      getDeviceConfiguration: () => [],
      resolveManagedState: () => true,
      getSteppedLoadProfile: () => undefined,
      getExpectedPowerKwOverrides: () => overrides,
      getLearnedPowerPeaks: () => ({}),
      getLearnedPowerPeakStore: () => createImportingLearnedPowerPeakStore(
        homey.settings, createLearnedPowerPeakRepository(openUserdataDatabase(IN_MEMORY_DATABASE)),
      ),
      getUserdataDatabase: () => openUserdataDatabase(IN_MEMORY_DATABASE),
      timers: new TimerRegistry(),
      syncHeadroomUsageObservation: () => {},
      refreshSnapshotAfterLearnedPeak: async () => {},
    });
  };

  const boot = (stored: DeviceExpectedPowerOverrides): FlowBackedDeviceState => {
    mockHomeyInstance.settings.set(DEVICE_EXPECTED_POWER_OVERRIDES, stored);
    const flowBacked = buildFlowBacked();
    flowBacked.loadPersistedState();
    return flowBacked;
  };

  beforeEach(() => {
    resetMockHomey();
    mockHomeyInstance.settings.set('unrelated_key', true);
    overrides = {};
    setupEntries = [relay('heater')];
    managed = { heater: true };
    controllable = { heater: true };
    failGrant = false;
    grantWrites = 0;
  });

  it('turns a typed figure on an unmetered relay PELS limits into its last-resort maximum', () => {
    const flowBacked = boot({ heater: { kw: 6, ts: NOW, origin: 'settings' } });

    flowBacked.convertTypedPowerFigures();

    expect(mockHomeyInstance.settings.get(LAST_RESORT_DEVICES)).toEqual({ heater: 6000 });
    expect(mockHomeyInstance.settings.get(DEVICE_EXPECTED_POWER_OVERRIDES)).toEqual({});
  });

  it('leaves a relay with power limiting off, a metered device and a Flow figure as they are', () => {
    setupEntries = [
      relay('heater'),
      relay('meter', { lastResortAvailable: false, ownPowerW: 1500 }),
      relay('flowed'),
    ];
    managed = { heater: true, meter: true, flowed: true };
    controllable = { heater: false, meter: true, flowed: true };
    const stored: DeviceExpectedPowerOverrides = {
      heater: { kw: 2, ts: NOW, origin: 'settings' },
      meter: { kw: 1.5, ts: NOW, origin: 'settings' },
      flowed: { kw: 3, ts: NOW, origin: 'flow' },
    };
    const flowBacked = boot(stored);

    flowBacked.convertTypedPowerFigures();

    expect(grantWrites).toBe(0);
    expect(mockHomeyInstance.settings.get(LAST_RESORT_DEVICES)).toBeNull();
    expect(mockHomeyInstance.settings.get(DEVICE_EXPECTED_POWER_OVERRIDES)).toEqual(stored);
  });

  it('writes nothing when no figure was typed', () => {
    const flowBacked = boot({});
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');

    flowBacked.convertTypedPowerFigures();

    expect(setSpy).not.toHaveBeenCalled();
    expect(grantWrites).toBe(0);
  });

  it('looks once per boot', () => {
    const flowBacked = boot({ heater: { kw: 6, ts: NOW, origin: 'settings' } });
    controllable = { heater: false };

    flowBacked.convertTypedPowerFigures();
    controllable = { heater: true };
    flowBacked.convertTypedPowerFigures();

    expect(grantWrites).toBe(0);
    expect(mockHomeyInstance.settings.get(LAST_RESORT_DEVICES)).toBeNull();
  });

  it('keeps the typed figure for the next boot when the grant cannot be written', () => {
    failGrant = true;
    const stored: DeviceExpectedPowerOverrides = { heater: { kw: 6, ts: NOW, origin: 'settings' } };
    boot(stored).convertTypedPowerFigures();

    expect(mockHomeyInstance.settings.get(DEVICE_EXPECTED_POWER_OVERRIDES)).toEqual(stored);

    failGrant = false;
    overrides = {};
    boot(stored).convertTypedPowerFigures();

    expect(mockHomeyInstance.settings.get(LAST_RESORT_DEVICES)).toEqual({ heater: 6000 });
    expect(mockHomeyInstance.settings.get(DEVICE_EXPECTED_POWER_OVERRIDES)).toEqual({});
  });

  it('keeps an existing last-resort maximum and only removes the typed figure', () => {
    mockHomeyInstance.settings.set(LAST_RESORT_DEVICES, { heater: 4000 });
    const flowBacked = boot({ heater: { kw: 6, ts: NOW, origin: 'settings' } });

    flowBacked.convertTypedPowerFigures();

    expect(mockHomeyInstance.settings.get(LAST_RESORT_DEVICES)).toEqual({ heater: 4000 });
    expect(mockHomeyInstance.settings.get(DEVICE_EXPECTED_POWER_OVERRIDES)).toEqual({});
  });
});

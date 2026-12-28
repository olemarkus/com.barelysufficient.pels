import { describe, expect, it } from 'vitest';
import type { DevicePowerSetupEntry, DevicePowerSetupSocket } from '../../contracts/src/settingsUi/devices.ts';
import { acceptDevicePowerSetup } from '../src/ui/devicePowerSetup.ts';
import { resolvePowerSourceText } from '../src/ui/deviceDetail/powerSource.ts';
import { homeScopeMembership } from '../src/ui/homeScopeMembership.ts';
import { acceptOperatingMode } from '../src/ui/operatingMode.ts';
import { state, type SettingsUiDeviceView } from '../src/ui/state.ts';

const entry = (overrides: Partial<DevicePowerSetupEntry> = {}): DevicePowerSetupEntry => ({
  id: 'heater', name: 'Heater', homeId: 'main', configured: true, sourceId: null, sourceReady: false,
  usedBy: null, acceptsMeteringSocket: true, lastResortAvailable: true, defaultBinarySwitchAvailable: true, ...overrides,
});

const device = (overrides: Partial<SettingsUiDeviceView> = {}): SettingsUiDeviceView => ({
  id: 'heater', name: 'Heater', powerCapable: false, binaryControllable: true, capabilities: ['onoff'],
  expectedPowerKw: 1, expectedPowerSource: 'default', ...overrides,
} as SettingsUiDeviceView);

const text = (
  deviceOverrides: Partial<SettingsUiDeviceView>, setup: DevicePowerSetupEntry | undefined,
  meteringSockets: DevicePowerSetupSocket[] = [],
) => {
  if (setup) acceptDevicePowerSetup({ temperatureSensorsByHome: {}, devices: [setup], waitingForValue: [], meteringSockets });
  return resolvePowerSourceText(device(deviceOverrides), setup);
};

describe('device power source', () => {
  it('names the meter and its reading, and says when PELS is still learning the running power', () => {
    expect(text({ powerCapable: true }, entry({ ownPowerW: 1500, lastResortAvailable: false }))).toEqual({
      line: `Measured by this device, now ${(1500).toLocaleString()} W`,
      hint: 'PELS is learning this device’s running power.',
      homeyLink: null,
    });
    const socket = { id: 'plug', name: 'Plug', homeId: 'main', usedBy: 'heater', state: 'selectable' as const, measuredPowerW: 900 };
    expect(text({ expectedPowerSource: 'measured-peak' }, entry({ sourceId: 'plug', sourceReady: true }), [socket]))
      .toEqual({ line: 'Measured by Plug, now 900 W', hint: null, homeyLink: null });
  });

  it('names the reading of a device with no setup entry, such as a charger, by where it comes from', () => {
    const charger = { powerCapable: true, measuredPowerKw: 7.2, expectedPowerSource: 'measured-peak' as const };
    expect(text({ ...charger, capabilities: ['measure_power', 'evcharger_charging'] }, undefined).line)
      .toBe(`Measured by this device, now ${(7200).toLocaleString()} W`);
    expect(text({ ...charger, capabilities: ['evcharger_charging'] }, undefined).line)
      .toBe(`From Homey Energy, now ${(7200).toLocaleString()} W`);
  });

  it('names Homey Energy and a Flow figure as theirs', () => {
    expect(text({ expectedPowerSource: 'homey-energy' }, entry({ homeyEnergyW: 2000 }))).toEqual({
      line: `From Homey Energy: ${(2000).toLocaleString()} W when on`, hint: null, homeyLink: 'Change in Homey',
    });
    expect(text({ expectedPowerSource: 'manual', expectedPowerKw: 2 }, entry())).toEqual({
      line: 'No power reading', hint: `A Flow sets its expected power to ${(2000).toLocaleString()} W.`, homeyLink: null,
    });
  });

  it('offers the ways to a power reading for an unmetered relay, and none once it is a last-resort relay', () => {
    const socket = { id: 'plug', name: 'Plug', homeId: 'main', usedBy: null, state: 'selectable' as const };
    state.managedMap = { heater: true };
    state.controllableMap = {};
    expect(text({}, entry(), [socket])).toEqual({
      line: 'No power reading',
      hint: 'Choose a metering socket, set “Energy used when on” in Homey, or limit it as a last resort with a '
        + 'Maximum power.',
      homeyLink: null,
    });
    expect(text({}, entry({ lastResortMaximumW: 2000 })))
      .toEqual({ line: 'No power reading', hint: null, homeyLink: null });
  });

  it('asks for Homey Energy only while Power-limit control is on and last resort is not offered', () => {
    state.managedMap = { heater: true };
    state.controllableMap = { heater: true };
    // Awaiting its Maximum power: the switch below says so.
    expect(text({}, entry())).toEqual({ line: 'No power reading', hint: null, homeyLink: null });
    expect(text({}, entry({ lastResortAvailable: false }))).toEqual({
      line: 'No power reading', hint: 'Set “Energy used when on” in Homey.', homeyLink: 'Set up power use in Homey',
    });
  });

  it('asks a home without a meter for Homey Energy, never for a last resort', () => {
    state.managedMap = { heater: true };
    homeScopeMembership.state = 'resolved';
    acceptOperatingMode({ mode: 'price_only', generation: 1 });
    try {
      for (const powerLimitControl of [true, false]) {
        state.controllableMap = { heater: powerLimitControl };
        expect(text({}, entry())).toEqual({
          line: 'No power reading', hint: 'Set “Energy used when on” in Homey.', homeyLink: 'Set up power use in Homey',
        });
      }
    } finally {
      acceptOperatingMode({ mode: 'metered', generation: 0 });
      homeScopeMembership.state = 'loading';
    }
  });
});

import type { SettingsUiDeviceListItem } from '../src/ui/deviceUtils.ts';
import { isBuiltInControlChosen, isGrayStateDevice, requiresNativeWiringForActivation } from '../src/ui/deviceUtils.ts';

describe('isGrayStateDevice', () => {
  it('flags unavailable and unknown-state devices as gray', () => {
    expect(isGrayStateDevice({ available: false })).toBe(true);
    // An older PELS behind the standalone web app can still send the word.
    expect(isGrayStateDevice({ currentState: 'unknown' })).toBe(true);
    expect(isGrayStateDevice({ currentState: '  UNKNOWN ' })).toBe(true);
  });

  it('keeps active devices out of the gray state', () => {
    expect(isGrayStateDevice({ available: true, currentState: 'on' })).toBe(false);
    expect(isGrayStateDevice({ available: true, currentState: 'off' })).toBe(false);
  });

  it('returns false for null / undefined', () => {
    expect(isGrayStateDevice(null)).toBe(false);
    expect(isGrayStateDevice(undefined)).toBe(false);
  });
});

describe('requiresNativeWiringForActivation', () => {
  it('requires native wiring only when Zaptec-style support exists without an effective EV control capability', () => {
    expect(requiresNativeWiringForActivation({
      controlAdapter: { kind: 'capability_adapter', activationRequired: true, activationEnabled: false },
      binaryControllable: false,
    } as SettingsUiDeviceListItem)).toBe(true);
    expect(requiresNativeWiringForActivation({
      controlAdapter: { kind: 'capability_adapter', activationRequired: true, activationEnabled: true },
      binaryControllable: false,
    } as SettingsUiDeviceListItem)).toBe(false);
    expect(requiresNativeWiringForActivation({
      controlAdapter: { kind: 'capability_adapter', activationRequired: true, activationEnabled: false },
      binaryControllable: true,
      isEvCharger: true,
    } as SettingsUiDeviceListItem)).toBe(false);
  });
});

describe('isBuiltInControlChosen', () => {
  it('reads the device page switch only, never built-in charging-current control', () => {
    const charger = {
      id: 'charger',
      controlAdapter: { kind: 'capability_adapter', activationEnabled: false, currentControl: 'built_in' },
    } as unknown as SettingsUiDeviceListItem;
    expect(isBuiltInControlChosen(charger, {})).toBe(false);
    expect(isBuiltInControlChosen(charger, { charger: true })).toBe(true);
  });
});

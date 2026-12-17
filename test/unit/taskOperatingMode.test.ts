import { coversTaskDeliveryInterval, taskHasStandingControl } from '../../lib/objectives/deferredObjectives/taskOperatingMode';

const metered = { mode: 'metered' as const, generation: 1 };
const prices = { mode: 'price_only' as const, generation: 2 };
const sinceMs = 10_000;
const deviceId = 'heater';

describe('smart-task operating mode', () => {
  it('leaves standing authority undecided and drops delivery coverage when the mode is unreadable', () => {
    const permission = vi.fn(() => true);
    const observer = { getDeviceDrawCoveredSince: vi.fn(() => 0) };
    expect(taskHasStandingControl(null, deviceId, permission, permission)).toBeUndefined();
    expect(permission).not.toHaveBeenCalled();
    expect(coversTaskDeliveryInterval(null, observer, deviceId, sinceMs)).toBe(false);
    expect(observer.getDeviceDrawCoveredSince).not.toHaveBeenCalled();
  });

  it('uses price enrollment in price control and capacity enrollment in metered control', () => {
    const priceEnabled = vi.fn(() => true);
    const capacityEnabled = vi.fn(() => false);
    expect(taskHasStandingControl(prices, deviceId, priceEnabled, capacityEnabled)).toBe(true);
    expect(taskHasStandingControl(metered, deviceId, priceEnabled, capacityEnabled)).toBe(false);
    expect(priceEnabled).toHaveBeenCalledExactlyOnceWith(deviceId);
    expect(capacityEnabled).toHaveBeenCalledExactlyOnceWith(deviceId);
  });

  it.each([metered, prices])('requires direct device coverage throughout a %s interval', operating => {
    for (const [coverage, expected] of [[undefined, false], [sinceMs + 1, false], [sinceMs, true]] as const) {
      const observer = { getDeviceDrawCoveredSince: vi.fn(() => coverage) };
      expect(coversTaskDeliveryInterval(operating, observer, deviceId, sinceMs)).toBe(expected);
      expect(observer.getDeviceDrawCoveredSince).toHaveBeenCalledExactlyOnceWith(deviceId);
    }
  });
});

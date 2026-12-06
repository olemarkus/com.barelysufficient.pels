import { coversTaskDeliveryInterval, taskHasStandingControl } from '../../lib/objectives/deferredObjectives/taskOperatingMode';

const metered = { mode: 'metered' as const, generation: 1 };
const prices = { mode: 'price_only' as const, generation: 2 };
const sinceMs = 10_000;
const deviceId = 'heater';

describe('smart-task operating mode', () => {
  it('leaves standing authority undecided and rejects both delivery records when the mode is unreadable', () => {
    const permission = vi.fn(() => true);
    const observer = { isLiveMeasuredDraw: vi.fn(() => true), getDeviceDrawCoveredSince: vi.fn(() => 0) };
    expect(taskHasStandingControl(null, deviceId, permission, permission)).toBeUndefined();
    expect(permission).not.toHaveBeenCalled();
    for (const purpose of ['history', 'energy'] as const) {
      expect(coversTaskDeliveryInterval(null, observer, deviceId, sinceMs, purpose)).toBe(false);
    }
    expect(observer.isLiveMeasuredDraw).not.toHaveBeenCalled();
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

  it.each([false, true])('records metered history and counts energy only with a live draw (%s)', live => {
    const observer = { isLiveMeasuredDraw: vi.fn(() => live), getDeviceDrawCoveredSince: vi.fn() };
    expect(coversTaskDeliveryInterval(metered, observer, deviceId, sinceMs, 'history')).toBe(true);
    expect(coversTaskDeliveryInterval(metered, observer, deviceId, sinceMs, 'energy')).toBe(live);
    expect(observer.isLiveMeasuredDraw).toHaveBeenCalledExactlyOnceWith(deviceId);
    expect(observer.getDeviceDrawCoveredSince).not.toHaveBeenCalled();
  });

  it.each([['history'], ['energy']] as const)('requires complete device coverage for price-only %s', purpose => {
    for (const [coverage, expected] of [[undefined, false], [sinceMs + 1, false], [sinceMs, true]] as const) {
      const observer = { isLiveMeasuredDraw: vi.fn(() => true), getDeviceDrawCoveredSince: vi.fn(() => coverage) };
      expect(coversTaskDeliveryInterval(prices, observer, deviceId, sinceMs, purpose)).toBe(expected);
      expect(observer.getDeviceDrawCoveredSince).toHaveBeenCalledExactlyOnceWith(deviceId);
      expect(observer.isLiveMeasuredDraw).not.toHaveBeenCalled();
    }
  });
});

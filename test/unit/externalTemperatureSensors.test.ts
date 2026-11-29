import { describe, expect, it } from 'vitest';
import { resolveRelaySwitch } from '../../lib/device/transport/externalTemperatureSensors';
import { readDeviceTemperatureSources } from '../../packages/shared-domain/src/settings/deviceTemperatureSources';

describe('resolveRelaySwitch', () => {
  const on = { on: true, targetC: 21 };

  it('heats below the band, stops at the target and holds in between', () => {
    expect(resolveRelaySwitch(on, 20.4, false)).toBe(true);
    expect(resolveRelaySwitch(on, 20.5, false)).toBe(false);
    expect(resolveRelaySwitch(on, 20.7, true)).toBe(true);
    expect(resolveRelaySwitch(on, 21, true)).toBe(false);
  });

  it('keeps the relay off while the thermostat is off or the room reading is missing', () => {
    expect(resolveRelaySwitch({ on: false, targetC: 21 }, 15, true)).toBe(false);
    expect(resolveRelaySwitch(on, undefined, true)).toBe(false);
  });
});

describe('readDeviceTemperatureSources', () => {
  it('lets one sensor serve several devices', () => {
    expect(readDeviceTemperatureSources({ a: 's', b: 's' })).toEqual({ a: 's', b: 's' });
  });

  it('rejects a device that is its own sensor, a chained sensor and a non-string entry', () => {
    expect(readDeviceTemperatureSources({ a: 'a' })).toBeUndefined();
    expect(readDeviceTemperatureSources({ a: 'b', b: 's' })).toBeUndefined();
    expect(readDeviceTemperatureSources({ a: null })).toBeUndefined();
    expect(readDeviceTemperatureSources([])).toBeUndefined();
  });
});

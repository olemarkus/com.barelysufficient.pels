import { describe, expect, it } from 'vitest';
import { isTemperatureControlDevice } from '../../packages/shared-domain/src/temperatureDeviceKind';

describe('isTemperatureControlDevice', () => {
  it('is true only for the temperature deviceType modality', () => {
    expect(isTemperatureControlDevice({ deviceType: 'temperature' })).toBe(true);
    expect(isTemperatureControlDevice({ deviceType: 'onoff' })).toBe(false);
    expect(isTemperatureControlDevice({})).toBe(false);
    expect(isTemperatureControlDevice(undefined)).toBe(false);
  });
});

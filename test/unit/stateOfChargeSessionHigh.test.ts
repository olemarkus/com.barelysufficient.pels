import { describe, expect, it } from 'vitest';
import { StateOfChargeSessionHighs, type SessionHighSource } from '../../lib/device/transport/stateOfChargeSessionHigh';
import type { DeviceStateOfChargeSnapshot } from '../../packages/contracts/src/types';

const known = (percent: number, sessionStartedAtMs?: number): SessionHighSource => ({
  evChargingState: 'plugged_in_paused',
  stateOfCharge: {
    level: { kind: 'known', percent, observedAtMs: 1, carId: 'car' },
    report: { percent, observedAtMs: 1 },
    capabilityId: 'measure_battery',
    source: { kind: 'car', carId: 'car', chargeLimitPercent: null },
    ...(sessionStartedAtMs ? { sessionStartedAtMs } : {}),
  } as DeviceStateOfChargeSnapshot,
});

describe('StateOfChargeSessionHighs', () => {
  it('keeps the highest known level of the plug session', () => {
    const highs = new StateOfChargeSessionHighs();
    expect(highs.read('c', known(78, 10))).toBe(78);
    expect(highs.read('c', known(80, 10))).toBe(80);
    expect(highs.read('c', known(79, 10))).toBe(80);
  });

  it('starts again with a new session', () => {
    const highs = new StateOfChargeSessionHighs();
    highs.read('c', known(80, 10));
    expect(highs.read('c', known(60, 20))).toBe(60);
  });

  it('forgets it at plug-out and when there is no session', () => {
    const highs = new StateOfChargeSessionHighs();
    highs.read('c', known(80, 10));
    expect(highs.read('c', { ...known(80, 10), evChargingState: 'plugged_out' })).toBeUndefined();
    expect(highs.read('c', known(70, 10))).toBe(70);
    const noSession = known(70, 10);
    noSession.stateOfCharge = { ...noSession.stateOfCharge!, level: { kind: 'unavailable', reasonCode: 'not_connected' } };
    expect(highs.read('c', noSession)).toBeUndefined();
    expect(highs.read('c', undefined)).toBeUndefined();
  });
});

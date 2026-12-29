import { describe, expect, it } from 'vitest';
import { StateOfChargeSessionHighs, type SessionHighSource } from '../../lib/device/transport/stateOfChargeSessionHigh';
import type { DeviceStateOfChargeSnapshot, EvChargingState } from '../../packages/contracts/src/types';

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
    expect(highs.read('c', known(78, 10))?.highPercent).toBe(78);
    expect(highs.read('c', known(80, 10))?.highPercent).toBe(80);
    expect(highs.read('c', known(79, 10))?.highPercent).toBe(80);
  });

  it('starts again with a new session', () => {
    const highs = new StateOfChargeSessionHighs();
    highs.read('c', known(80, 10));
    expect(highs.read('c', known(60, 20))?.highPercent).toBe(60);
  });

  it('forgets it at plug-out and when there is no session', () => {
    const highs = new StateOfChargeSessionHighs();
    highs.read('c', known(80, 10));
    expect(highs.read('c', { ...known(80, 10), evChargingState: 'plugged_out' })?.highPercent).toBeUndefined();
    expect(highs.read('c', known(70, 10))?.highPercent).toBe(70);
    const noSession = known(70, 10);
    noSession.stateOfCharge = { ...noSession.stateOfCharge!, level: { kind: 'unavailable', reasonCode: 'not_connected' } };
    expect(highs.read('c', noSession)?.highPercent).toBeUndefined();
    expect(highs.read('c', undefined)?.highPercent).toBeUndefined();
  });

  describe('a car that stops itself just short of the limit it reports', () => {
    const at = (percent: number, limit: number | undefined, evChargingState: EvChargingState): SessionHighSource => {
      const source = known(percent, 10);
      const level = { ...source.stateOfCharge!.level, ...(limit === undefined ? {} : { carChargeLimitPercent: limit }) };
      return { evChargingState, stateOfCharge: { ...source.stateOfCharge!, level } as DeviceStateOfChargeSnapshot };
    };

    it.each(['plugged_in_finished', 'plugged_in_car_stopped'] as const)('has reached it when the charger reads %s', (state) => {
      const highs = new StateOfChargeSessionHighs();
      expect(highs.read('c', at(79, 80, state))?.carStoppedAtLimitPercent).toBe(80);
      // PELS holding the charger off changes what it reports, not where the car stopped.
      expect(highs.read('c', at(79, 80, 'plugged_in_paused'))?.carStoppedAtLimitPercent).toBe(80);
      expect(highs.read('c', known(79, 20))?.carStoppedAtLimitPercent).toBeUndefined();
    });

    it('has not while it charges, is paused, stops well short of it, or reports no limit', () => {
      for (const source of [
        at(79, 80, 'plugged_in_charging'), at(79, 80, 'plugged_in_paused'),
        at(76, 80, 'plugged_in_finished'), at(79, undefined, 'plugged_in_finished'),
      ]) expect(new StateOfChargeSessionHighs().read('c', source)?.carStoppedAtLimitPercent).toBeUndefined();
    });

    it('does not carry one stop over to a raised limit, and takes the next stop at it', () => {
      const highs = new StateOfChargeSessionHighs();
      highs.read('c', at(79, 80, 'plugged_in_finished'));
      expect(highs.read('c', at(79, 82, 'plugged_in_finished'))?.carStoppedAtLimitPercent).toBe(80);
      highs.read('c', at(79, 82, 'plugged_in_charging'));
      expect(highs.read('c', at(81, 82, 'plugged_in_finished'))?.carStoppedAtLimitPercent).toBe(82);
    });
  });
});

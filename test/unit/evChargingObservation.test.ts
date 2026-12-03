import { describe, expect, it } from 'vitest';
import type { EvChargingState } from '../../packages/contracts/src/types';
import { isObservedEvCharging } from '../../lib/observer/evChargingObservation';

const directDraw = {
  isEvCharger: true,
  available: true,
  measuredPowerKw: 0.5,
  measuredPowerIsDirectMeasurement: true,
  measuredPowerObservedAtMs: 10,
};

describe('isObservedEvCharging', () => {
  it('requires an available, identified charger drawing at least 500 W directly', () => {
    expect(isObservedEvCharging(directDraw)).toBe(true);
    expect(isObservedEvCharging({ ...directDraw, measuredPowerKw: 0.499 })).toBe(false);
    expect(isObservedEvCharging({ ...directDraw, measuredPowerKw: undefined })).toBe(false);
    expect(isObservedEvCharging({ ...directDraw, measuredPowerIsDirectMeasurement: false })).toBe(false);
    expect(isObservedEvCharging({ ...directDraw, available: false })).toBe(false);
    expect(isObservedEvCharging({ ...directDraw, isEvCharger: false })).toBe(false);
  });

  const nonChargingStates: EvChargingState[] = [
    'plugged_in',
    'plugged_in_awaiting_start',
    'plugged_in_waiting_for_charger',
    'plugged_in_finished',
    'plugged_in_car_stopped',
    'plugged_in_paused',
    'plugged_in_discharging',
    'plugged_out',
  ];

  it.each(nonChargingStates)('respects %s only when at least as new as the power reading', (evChargingState) => {
    const device = { ...directDraw, measuredPowerKw: 1.5, evChargingState };
    expect(isObservedEvCharging({ ...device, evChargingStateObservedAtMs: 9 })).toBe(true);
    expect(isObservedEvCharging({ ...device, evChargingStateObservedAtMs: 10 })).toBe(false);
    expect(isObservedEvCharging({ ...device, evChargingStateObservedAtMs: 11 })).toBe(false);
  });

  it('requires comparable timestamps before a contradictory state can override direct draw', () => {
    const device = { ...directDraw, evChargingState: 'plugged_out' as const };
    expect(isObservedEvCharging(device)).toBe(true);
    expect(isObservedEvCharging({
      ...device, measuredPowerObservedAtMs: undefined, evChargingStateObservedAtMs: 11,
    })).toBe(true);
  });

  it('requires direct draw even when the session reports charging', () => {
    const device = {
      ...directDraw,
      evChargingState: 'plugged_in_charging' as const,
      evChargingStateObservedAtMs: 11,
    };
    expect(isObservedEvCharging(device)).toBe(true);
    expect(isObservedEvCharging({ ...device, measuredPowerKw: 0 })).toBe(false);
  });
});

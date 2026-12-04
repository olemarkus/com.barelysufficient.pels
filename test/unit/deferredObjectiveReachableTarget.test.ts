import { describe, expect, it } from 'vitest';
import {
  resolveObjectiveProgress,
  resolveReachableTargetValue,
} from '../../lib/objectives/deferredObjectives/diagnosticProgress';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveDeviceInput, ObjectiveStateOfCharge } from '../../lib/objectives/types';
import { partialDouble } from '../helpers/partialDouble';
import { resolveProgressEnergy } from '../../lib/objectives/deferredObjectives/diagnosticFields';
import type { PowerTrackerState } from '../../lib/power/tracker';

const evTask = partialDouble<DeferredObjectiveSettingsEntry>({ kind: 'ev_soc', targetPercent: 80, enforcement: 'soft' });
const heaterTask = partialDouble<DeferredObjectiveSettingsEntry>({ kind: 'temperature', targetTemperatureC: 65 });
const coolingTask = partialDouble<DeferredObjectiveSettingsEntry>({ kind: 'temperature', targetTemperatureC: 22 });

const charger = (level: ObjectiveStateOfCharge['level']): ObjectiveDeviceInput => partialDouble<ObjectiveDeviceInput>({
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  thermalDirection: 'heating',
  stateOfCharge: { level },
});

const thermostat = (
  currentTemperature: number,
  thermalDirection: 'heating' | 'cooling',
): ObjectiveDeviceInput => partialDouble<ObjectiveDeviceInput>({
  id: 'thermostat',
  name: 'Thermostat',
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  expectedPowerKw: 1,
  currentDrawKw: 1,
  currentTemperature,
  thermalDirection,
});

describe('resolveReachableTargetValue', () => {
  it('reports a lower car ceiling separately from the requested task target', () => {
    expect(resolveReachableTargetValue(evTask, charger({ kind: 'known', percent: 60, carId: 'car', carChargeLimitPercent: 70 })))
      .toBe(70);
  });

  it('keeps the owner\'s target when the car stops above it, or no limit is known', () => {
    expect(resolveReachableTargetValue(evTask, charger({ kind: 'known', percent: 60, carId: 'car', carChargeLimitPercent: 90 })))
      .toBe(80);
    expect(resolveReachableTargetValue(evTask, charger({ kind: 'known', percent: 60, carId: null }))).toBe(80);
    expect(resolveReachableTargetValue(evTask, charger({ kind: 'unavailable', reasonCode: 'not_connected' })))
      .toBe(80);
    expect(resolveReachableTargetValue(evTask, undefined)).toBe(80);
  });

  it('leaves a temperature task at its target', () => {
    expect(resolveReachableTargetValue(heaterTask, undefined)).toBe(65);
  });
});

describe('resolveObjectiveProgress under a car limit', () => {
  it('plans to the car\'s lower limit and names it', () => {
    const progress = resolveObjectiveProgress(evTask, charger({ kind: 'known', percent: 53, carId: 'car', carChargeLimitPercent: 70 }), () => 0);
    expect(progress).toMatchObject({ remainingUnits: 17, currentValue: 53, carLimitPercent: 70, reasonCode: null });
  });

  it('sizes energy to the 70% car limit, not the 80% requested target', () => {
    const device = charger({ kind: 'known', percent: 0, carId: 'car', carChargeLimitPercent: 70 });
    const progress = resolveObjectiveProgress(evTask, device, () => 0);
    expect(progress.reasonCode).toBeNull();
    if (progress.reasonCode !== null) throw new Error('Expected trusted EV progress');
    const energy = resolveProgressEnergy(
      partialDouble<PowerTrackerState>({ objectiveProfiles: {} }),
      { ...device, id: 'ev' },
      evTask,
      progress.remainingUnits,
      progress,
    );
    expect(progress.remainingUnits).toBe(70);
    expect(energy.energyNeededKWh).toBe(70);
    expect(energy.energyExpectedKWh).toBe(70);
  });

  it('has nothing left once the car sits at its lower limit', () => {
    const progress = resolveObjectiveProgress(evTask, charger({ kind: 'known', percent: 70, carId: 'car', carChargeLimitPercent: 70 }), () => 0);
    expect(progress).toMatchObject({ remainingUnits: 0, carLimitPercent: 70, reasonCode: null });
  });

  it('names no limit at or above the target', () => {
    const progress = resolveObjectiveProgress(evTask, charger({ kind: 'known', percent: 53, carId: 'car', carChargeLimitPercent: 90 }), () => 0);
    expect(progress).toMatchObject({ remainingUnits: 27, reasonCode: null });
    expect(progress).not.toHaveProperty('carLimitPercent');
  });
});

describe('resolveObjectiveProgress for temperature tasks', () => {
  it('measures cooling shortfall above the target', () => {
    expect(resolveObjectiveProgress(coolingTask, thermostat(26, 'cooling'), () => 0)).toMatchObject({ remainingUnits: 4, currentValue: 26, reasonCode: null });
  });

  it('treats cooling below the target as complete', () => {
    expect(resolveObjectiveProgress(coolingTask, thermostat(19, 'cooling'), () => 0)).toMatchObject({ remainingUnits: 0, currentValue: 19, reasonCode: null });
  });

  it('keeps heating shortfall below the target', () => {
    expect(resolveObjectiveProgress(coolingTask, thermostat(18, 'heating'), () => 0)).toMatchObject({ remainingUnits: 4, currentValue: 18, reasonCode: null });
  });
});

import { describe, expect, it } from 'vitest';
import { SmartTaskEvChargeEnergy } from '../../lib/objectives/deferredObjectives/evChargeEnergy';
import type { ObjectiveProfiles } from '../../lib/objectives/profileLadder';
import type { DeviceObjectiveProfile } from '../../lib/objectives/types';
import type { EvSmartTaskSettings } from '../../packages/shared-domain/src/settings/evSmartTaskSettings';
import { BOOTSTRAP_EV_SOC_KWH_PER_PERCENT } from '../../packages/shared-domain/src/objectiveProfileBootstrap';
import { partialDouble } from '../helpers/partialDouble';

const charge = { carId: 'car-1', associatedCarId: 'car-1', levelPercent: 40, stopPercent: 80 };

const sizing = (
  profiles: ObjectiveProfiles, capacities: Record<string, number> = {},
): SmartTaskEvChargeEnergy => new SmartTaskEvChargeEnergy(
  () => profiles,
  (deviceId): EvSmartTaskSettings | undefined => (
    capacities[deviceId] === undefined ? undefined : partialDouble<EvSmartTaskSettings>({ usableBatteryKWh: capacities[deviceId] })
  ),
);

describe('EV charge energy sized as a Smart task sizes it', () => {
  it('takes the bootstrap rate when nothing is configured or learned', () => {
    expect(sizing({}).energyKWh('charger', charge)).toBe(40 * BOOTSTRAP_EV_SOC_KWH_PER_PERCENT);
  });

  it('takes the configured capacity of the car linked to the charger, else of the charger', () => {
    // 72 kWh usable, charged at 90 % efficiency: 0.8 kWh per percent.
    expect(sizing({}, { 'car-1': 72, charger: 36 }).energyKWh('charger', charge)).toBeCloseTo(32, 12);
    expect(sizing({}, { charger: 36 }).energyKWh('charger', charge)).toBeCloseTo(16, 12);
    // A level that arrived on the charger still charges the linked car.
    expect(sizing({}, { 'car-1': 72, charger: 36 }).energyKWh('charger', { ...charge, carId: null })).toBeCloseTo(32, 12);
    expect(sizing({}, { 'car-1': 72, charger: 36 }).energyKWh('charger', { ...charge, associatedCarId: null }))
      .toBeCloseTo(16, 12);
  });

  it('takes the charger\'s learned rate', () => {
    const profile = partialDouble<DeviceObjectiveProfile>({
      updatedAtMs: 0, acceptedSamples: 12,
      kwhPerUnit: { mean: 0.6, m2: 0, sampleCount: 12, min: 0.6, max: 0.6, lastUpdatedMs: 0, confidence: 'high' },
    });
    expect(sizing({ objectiveProfiles: { charger: profile } }).energyKWh('charger', charge)).toBeCloseTo(24, 12);
  });

  it('takes nothing for a car at or above its stop level', () => {
    expect(sizing({}).energyKWh('charger', { ...charge, levelPercent: 80 })).toBe(0);
    expect(sizing({}).energyKWh('charger', { ...charge, levelPercent: 85 })).toBe(0);
  });
});

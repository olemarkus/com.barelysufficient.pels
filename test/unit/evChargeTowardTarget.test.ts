import { describe, expect, it } from 'vitest';
import {
  resolveObjectiveProgress,
  resolveReachableTargetValue,
} from '../../lib/objectives/deferredObjectives/diagnosticProgress';
import { resolveProgressEnergy } from '../../lib/objectives/deferredObjectives/diagnosticFields';
import { resolveEvChargeTowardTarget } from '../../lib/objectives/deferredObjectives/evChargeTowardTarget';
import type {
  DeviceObjectiveProfile,
  ObjectiveDeviceInput,
  ObjectiveProfileStat,
  ObjectiveStateOfCharge,
} from '../../lib/objectives/types';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { partialDouble } from '../helpers/partialDouble';

const CHARGER = 'charger';
const CAR = 'car';

type Level = ObjectiveStateOfCharge['level'];
const known = (percent: number, carChargeLimitPercent?: number): Level => ({
  kind: 'known', percent, carId: CAR, ...(carChargeLimitPercent === undefined ? {} : { carChargeLimitPercent }),
});

const stat = (mean: number, sampleCount: number, sigma: number): ObjectiveProfileStat => ({
  sampleCount, mean, m2: sigma * sigma * (sampleCount - 1), min: mean, max: mean, confidence: 'low', lastUpdatedMs: 0,
});
const learnedProfile = (mean: number): DeviceObjectiveProfile => ({
  updatedAtMs: 0,
  lastSample: { observedAtMs: 0, value: 50 },
  acceptedSamples: 20,
  rejectedSamples: 0,
  kwhPerUnit: stat(mean, 4, 0.2),
});

/** Each rung of the EV rate ladder: configured capacity, a learned rate, the bootstrap rate. */
const RUNGS: { name: string; profiles: PowerTrackerState; usableEvBatteryKWh?: number }[] = [
  { name: 'configured capacity', profiles: {}, usableEvBatteryKWh: 64 },
  { name: 'learned on this charger', profiles: { objectiveProfiles: { [CHARGER]: learnedProfile(0.7) } } },
  { name: 'learned for the car', profiles: { carObjectiveProfiles: { [CAR]: { [CHARGER]: learnedProfile(0.6) } } } },
  { name: 'bootstrap rate', profiles: {} },
];

const chargerInput = (level: Level, usableEvBatteryKWh?: number): ObjectiveDeviceInput => partialDouble<ObjectiveDeviceInput>({
  id: CHARGER,
  objectiveSessionInactive: false,
  waitingForCarAssociation: false,
  thermalDirection: 'heating',
  stateOfCharge: { level },
  ...(usableEvBatteryKWh === undefined ? {} : { usableEvBatteryKWh }),
});

describe('resolveEvChargeTowardTarget', () => {
  // A Smart task asks the same question in two steps: its progress, then its
  // energy. The whole answer must equal those steps for every rung and stop.
  const cases = RUNGS.flatMap((rung) => [undefined, 70, 90].flatMap((limit) => (['soft', 'hard'] as const)
    .map((enforcement) => ({ rung, limit, enforcement }))));

  it.each(cases)('equals a Smart task\'s progress and energy ($rung.name, car limit $limit, $enforcement)', ({
    rung, limit, enforcement,
  }) => {
    const task = partialDouble<DeferredObjectiveSettingsEntry>({ kind: 'ev_soc', targetPercent: 80, enforcement });
    const device = chargerInput(known(45, limit), rung.usableEvBatteryKWh);
    const progress = resolveObjectiveProgress(task, device, () => 0);
    if (progress.reasonCode !== null) throw new Error('Expected EV progress');

    expect(resolveEvChargeTowardTarget(rung.profiles, device, 80, enforcement)).toEqual({
      reasonCode: null,
      levelPercent: progress.currentValue,
      stop: { percent: resolveReachableTargetValue(task, device), atCarLimit: limit !== undefined && limit <= 80 },
      remainingPercent: progress.remainingUnits,
      energy: resolveProgressEnergy(rung.profiles, device, task, progress.remainingUnits, progress),
    });
  });

  it('gives the Smart task\'s reason when the level plans nothing', () => {
    const task = partialDouble<DeferredObjectiveSettingsEntry>({ kind: 'ev_soc', targetPercent: 80, enforcement: 'soft' });
    for (const device of [
      { ...chargerInput(known(45)), objectiveSessionInactive: true },
      { ...chargerInput(known(45)), waitingForCarAssociation: true },
      chargerInput({ kind: 'unavailable', reasonCode: 'not_connected' }),
    ]) {
      const { reasonCode } = resolveObjectiveProgress(task, device, () => 0);
      expect(resolveEvChargeTowardTarget({}, device, 80, 'soft')).toMatchObject({ reasonCode });
    }
  });
});

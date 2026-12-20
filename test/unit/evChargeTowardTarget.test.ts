import { describe, expect, it } from 'vitest';
import {
  resolveObjectiveProgress,
  resolveReachableTargetValue,
} from '../../lib/objectives/deferredObjectives/diagnosticProgress';
import { resolveProgressEnergy } from '../../lib/objectives/deferredObjectives/diagnosticFields';
import { resolveEvChargeTowardTarget } from '../../lib/objectives/deferredObjectives/evChargeTowardTarget';
import { ChargerTargetEvCharge } from '../../lib/objectives/deferredObjectives/chargerTargetEvCharge';
import type {
  DeviceObjectiveProfile,
  ObjectiveDeviceInput,
  ObjectiveDeviceSource,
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
const RUNGS: {
  name: string;
  profiles: PowerTrackerState;
  usableEvBatteryKWh?: number;
  sizedBy: { kwhPerUnitSource: string; evRateRung: string | null };
}[] = [
  {
    name: 'configured capacity', profiles: {}, usableEvBatteryKWh: 64,
    sizedBy: { kwhPerUnitSource: 'configured', evRateRung: null },
  },
  {
    name: 'learned on this charger', profiles: { objectiveProfiles: { [CHARGER]: learnedProfile(0.7) } },
    sizedBy: { kwhPerUnitSource: 'learned', evRateRung: 'charger' },
  },
  {
    name: 'learned for the car', profiles: { carObjectiveProfiles: { [CAR]: { [CHARGER]: learnedProfile(0.6) } } },
    sizedBy: { kwhPerUnitSource: 'learned', evRateRung: 'car_on_charger' },
  },
  { name: 'bootstrap rate', profiles: {}, sizedBy: { kwhPerUnitSource: 'bootstrap', evRateRung: 'bootstrap' } },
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

    const charge = resolveEvChargeTowardTarget(rung.profiles, device, 80, enforcement);
    if (charge.reasonCode !== null) throw new Error('Expected an EV charge');
    expect(charge.energy).toMatchObject(rung.sizedBy);
    expect(charge).toEqual({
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

describe('ChargerTargetEvCharge', () => {
  const chargerSource = (level: Level): ObjectiveDeviceSource & Pick<ObjectiveDeviceInput, 'currentDrawKw'> => ({
    id: CHARGER,
    name: 'Charger',
    isEvCharger: true,
    deviceType: 'onoff',
    currentDrawKw: 0,
    expectedPowerKw: 7,
    expectedPowerSource: 'manual',
    control: { managed: true, commandAuthority: true },
    objectiveSessionInactive: false,
    waitingForCarAssociation: false,
    stateOfCharge: { level },
    associatedCar: { carId: CAR },
  });
  // 64 kWh usable over 90 % AC efficiency: 64 / 90 kWh per percent.
  const PER_PERCENT = 64 / 90;
  const evCharge = new ChargerTargetEvCharge({
    getPowerTracker: () => ({}),
    getThermalDirection: () => 'heating',
    evSmartTaskSettings: (id) => (id === CAR ? { usableBatteryKWh: 64 } : undefined),
    getChargingPhaseControl: () => ({ kind: 'unsupported' }),
  });
  const read = (level: Level, chargerTargetPercent: number | undefined) => (
    evCharge.towardChargerTarget(chargerSource(level), chargerTargetPercent).read()
  );
  const towardStop = (percent: number) => ({ kind: 'toward_stop', energyKWh: expect.closeTo(percent * PER_PERCENT, 9) });

  it('stops at the lower of the charger\'s target and the car\'s limit, sized by the linked car', () => {
    expect(read(known(40, 70), 80)).toEqual(towardStop(30));
    expect(read(known(40, 90), 80)).toEqual(towardStop(40));
    expect(read(known(40), 80)).toEqual(towardStop(40));
  });

  it('stops at the car\'s own limit when the charger sets no stop', () => {
    expect(read(known(40, 70), undefined)).toEqual(towardStop(30));
    expect(read(known(40, 100), undefined)).toEqual(towardStop(60));
  });

  it('knows no stop when neither the charger nor the car sets one, or with no usable level', () => {
    expect(read(known(40), undefined)).toEqual({ kind: 'no_stop' });
    expect(read({ kind: 'unavailable', reasonCode: 'not_connected' }, 80)).toEqual({ kind: 'no_stop' });
  });

  it('has nothing left to take once the car is at its stop', () => {
    expect(read(known(75, 70), 80)).toEqual({ kind: 'toward_stop', energyKWh: 0 });
  });
});

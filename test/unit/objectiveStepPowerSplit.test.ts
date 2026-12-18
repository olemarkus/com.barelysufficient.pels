import { describe, expect, it } from 'vitest';
import { resolveObjectiveSteps } from '../../lib/objectives/deferredObjectives/objectiveSteps';
import { isMaterialHeatingPowerChange } from '../../lib/objectives/deferredObjectives/objectiveStepPower';
import { resolvePlanningSpeedKw } from '../../lib/objectives/deferredObjectives/planningSpeed';
import {
  prepareAllocation,
  allocationPolicy,
  normalizeHorizonBuckets,
} from '../../lib/objectives/deferredObjectives/bucketAllocation';
import {
  getActiveObjectiveSteps,
  normalizeObjectiveSteps,
} from '../../lib/objectives/deferredObjectives/stepSelection';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';

// A smart task asks two questions of a rung and they get two answers. How fast
// does energy land? The learned step power. How much room must the rung have?
// Its nameplate, the same price the planner's restore admission puts on it.
//
// The device is "Elbillader" as of 2026-10-01: its `6a` rung had learned
// 0.7878 kW against a 1.38 kW nameplate; the other rungs have no learned figure.
const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 1, 18, 0, 0);

const elbillader: ObjectiveDeviceInput = {
  id: 'elbillader',
  name: 'Elbillader',
  isEvCharger: true,
  energyIdleCapable: false,
  deviceType: 'onoff',
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: '6a', planningPowerW: 1380 },
      { id: '10a', planningPowerW: 2300 },
      { id: '16a', planningPowerW: 3680 },
    ],
  },
  currentDrawKw: 0,
  expectedPowerKw: 1.38,
  control: { managed: true, commandAuthority: true },
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  thermalDirection: 'heating',
  stepPowerCalibration: { '6a': 0.7878 },
};

describe('smart-task step power: learned for energy, nameplate for room', () => {
  it('plans future phase permission separately from the observed one-phase ladder', () => {
    const observedProfile = elbillader.steppedLoadProfile;
    const device: ObjectiveDeviceInput = {
      ...elbillader,
      permittedChargingEnvelopes: [
        { phases: 1, footprint: { kind: 'single', phase: 'L1' }, profile: { steps: [
          { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
          { id: '16a', planningPowerW: 3680, planningCurrentA: 16 },
        ] } },
        { phases: 3, footprint: { kind: 'all_three' }, profile: { steps: [
          { id: '6a', planningPowerW: 4140, planningCurrentA: 6 },
          { id: '16a', planningPowerW: 11040, planningCurrentA: 16 },
        ] } },
      ],
    };
    expect(resolveObjectiveSteps(device)).toEqual([
      { id: '1p:6a', usefulPowerKw: 1.38, admissionPowerKw: 1.38 },
      { id: '1p:16a', usefulPowerKw: 3.68, admissionPowerKw: 3.68 },
      { id: '3p:6a', usefulPowerKw: 4.14, admissionPowerKw: 4.14 },
      { id: '3p:16a', usefulPowerKw: 11.04, admissionPowerKw: 11.04 },
    ]);
    expect(device.steppedLoadProfile).toBe(observedProfile);
    // A current 6a sample must never be reused as another phase envelope's delivery rate.
    expect(device.stepPowerCalibration).toEqual({ '6a': 0.7878 });
  });

  it.each([
    { hourCount: 6, shortfallKWh: 0 },
    { hourCount: 2, shortfallKWh: 5.52 },
  ])('books at the learned rate under fixed three-phase permission with $hourCount hours', ({
    hourCount, shortfallKWh,
  }) => {
    const threePhaseProfile = { steps: [{ id: '6a', planningPowerW: 4140, planningCurrentA: 6 }] };
    const enabled: ObjectiveDeviceInput = {
      ...elbillader,
      steppedLoadProfile: threePhaseProfile,
      stepPowerCalibration: { '6a': 1.38 },
      permittedChargingEnvelopes: [
        { phases: 3, footprint: { kind: 'all_three' }, profile: threePhaseProfile },
      ],
    };
    const [step] = resolveObjectiveSteps(enabled);
    expect(step).toEqual({ id: '3p:6a', usefulPowerKw: 1.38, admissionPowerKw: 4.14 });
    expect(resolvePlanningSpeedKw(enabled)).toBe(1.38);
    if (!step) throw new Error('Expected the fixed charging envelope to offer a step.');

    const buckets = normalizeHorizonBuckets(NOW, NOW + hourCount * HOUR_MS, 0,
      Array.from({ length: hourCount }, (_, index) => ({
        id: `hour-${index}`, sourceBucketId: `hour-${index}`,
        startMs: NOW + index * HOUR_MS, endMs: NOW + (index + 1) * HOUR_MS,
        price: hourCount - index, room: { kind: 'forecast', kw: 4.14 },
      })));
    const allocated = prepareAllocation(buckets, { kind: 'uncommitted' }, allocationPolicy({}), 8.28)(() => step);
    const planned = allocated.plannedBuckets.filter((bucket) => bucket.plannedUsefulEnergyKWh > 0);
    expect(planned).toHaveLength(hourCount);
    expect(planned.every((bucket) => bucket.plannedAdmissionPowerKw === 4.14)).toBe(true);
    expect(allocated.unplannedUsefulEnergyKWh).toBeCloseTo(shortfallKWh);
  });

  it('uses the new phase envelope nameplate until the matching ladder is observed', () => {
    const [step] = resolveObjectiveSteps({
      ...elbillader,
      permittedChargingEnvelopes: [{
        phases: 3, footprint: { kind: 'all_three' },
        profile: { steps: [{ id: '6a', planningPowerW: 4140, planningCurrentA: 6 }] },
      }],
    });
    expect(step).toEqual({ id: '3p:6a', usefulPowerKw: 4.14, admissionPowerKw: 4.14 });
  });

  it.each<[string, Partial<ObjectiveDeviceInput>, number | null]>([
    ['EV planning rate', { steppedLoadProfile: undefined, planningPowerKw: 2.3 }, 2.3],
    ['EV expected rate', { steppedLoadProfile: undefined }, 1.38],
    ['active relay draw', { steppedLoadProfile: undefined, isEvCharger: false, currentDrawKw: 3 }, 3],
    ['idle relay expected rate', { steppedLoadProfile: undefined, isEvCharger: false, currentDrawKw: 0.003 }, 1.38],
    ['missing ladder', { steppedLoadProfile: undefined, steppedLadderMissing: true as const }, null],
    ['empty configured ladder', { steppedLoadProfile: { steps: [] }, planningPowerKw: 3 }, null],
  ])('uses the allocator rungs for %s diagnostics', (_label, override, expected) => {
    const device: ObjectiveDeviceInput = { ...elbillader, stepPowerCalibration: {}, ...override };
    expect(resolvePlanningSpeedKw(device)).toBe(expected);
    if (expected === null) expect(resolveObjectiveSteps(device)).toEqual([]);
    else expect(resolveObjectiveSteps(device).some((step) => step.usefulPowerKw === expected)).toBe(true);
  });

  it.each([
    { currentDrawKw: 2, planningPowerKw: undefined, baselineKw: 2, material: true },
    { currentDrawKw: 0, planningPowerKw: undefined, baselineKw: 0.5, material: false },
    { currentDrawKw: 2, planningPowerKw: 0.5, baselineKw: 0.5, material: false },
  ])('checks a heating-rate change against the $baselineKw kW allocation basis', ({
    currentDrawKw, planningPowerKw, baselineKw, material,
  }) => {
    const device: ObjectiveDeviceInput = {
      ...elbillader, deviceType: 'temperature', isEvCharger: false, stepPowerCalibration: undefined,
      steppedLoadProfile: undefined, expectedPowerKw: 0.5, currentDrawKw, planningPowerKw,
    };
    expect(resolveObjectiveSteps(device, 1)[0]).toMatchObject({
      admissionPowerKw: baselineKw, usefulPowerKw: Math.min(1, baselineKw),
    });
    expect(isMaterialHeatingPowerChange(device, 1.5, 1)).toBe(material);
  });

  it('resolves useful power from the learned figure and admission power from the nameplate', () => {
    expect(resolveObjectiveSteps(elbillader)).toEqual([
      { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
      { id: '6a', usefulPowerKw: 0.7878, admissionPowerKw: 1.38 },
      { id: '10a', usefulPowerKw: 2.3, admissionPowerKw: 2.3 },
      { id: '16a', usefulPowerKw: 3.68, admissionPowerKw: 3.68 },
    ]);
  });

  it('plans delivery speed at the learned figure', () => {
    expect(resolvePlanningSpeedKw(elbillader)).toBe(0.7878);
  });

  it('books an hour\'s useful energy at the learned rate but fits and reserves the rung at nameplate', () => {
    const [floorStep] = getActiveObjectiveSteps(normalizeObjectiveSteps(resolveObjectiveSteps(elbillader)));
    expect(floorStep?.id).toBe('6a');
    if (!floorStep) return;

    const buckets = normalizeHorizonBuckets(
      NOW,
      NOW + 3 * HOUR_MS,
      0,
      [
        { room: { kind: 'unbounded' }, id: 'open', sourceBucketId: 'open', startMs: NOW, endMs: NOW + HOUR_MS, price: 1 },
        // A higher-priority task draws here at the same time and leaves 1.0 kW of
        // room: enough for the learned 0.79 kW, not for a rung that may draw 1.38.
        {
          id: 'contended',
          sourceBucketId: 'contended',
          startMs: NOW + HOUR_MS,
          endMs: NOW + 2 * HOUR_MS,
          price: 1,
          room: { kind: 'forecast', kw: 1.0 },
          higherPriorityAdmissionPowerKw: 1.6,
        },
      ],
    );
    const result = prepareAllocation(buckets, { kind: 'uncommitted' }, allocationPolicy({}), 5)(() => floorStep);
    const byId = new Map(result.plannedBuckets.map((bucket) => [bucket.id, bucket]));

    // Energy at the rate the rung really delivers; the claim on the hour at
    // what it may draw, which is what the tasks behind this one must leave free.
    expect(byId.get('open')).toMatchObject({
      usefulEnergyCapacityKWh: expect.closeTo(0.7878, 6),
      plannedUsefulEnergyKWh: expect.closeTo(0.7878, 6),
      plannedAdmissionPowerKw: 1.38,
    });
    expect(byId.get('contended')).toMatchObject({
      usefulEnergyCapacityKWh: 0,
      plannedUsefulEnergyKWh: 0,
      plannedAdmissionPowerKw: 0,
    });
  });
});

import { describe, expect, it } from 'vitest';
import { applySmartPreparationTemperatureHolds } from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { resolveModePreparationLeadMs } from '../../lib/objectives/deferredObjectives/modePreparationLead';
import {
  bindModePreparationGoalCandidates, bindPreparationTemperatureHold,
} from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import type { ModePreparationPlanDevice } from '../../packages/contracts/src/schedules';
import type {
  MeteredPlanInputKind, PlanInputDevice, TemperaturePlanInputKind,
} from '../../packages/planner-types/src/planInputDevice';
import { partialDouble } from '../helpers/partialDouble';
import { resolveFixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import { PriceLevel } from '../../lib/price/priceLevels';

const HOUR_MS = 3_600_000;
const occurrence = { scheduleId: 'morning', mode: 'Home', at: '08:00', atMs: 8 * HOUR_MS };
const targets = {
  Night: { slow: 17, fast: 17, cooler: 24, lower: 21 },
  Home: { slow: 21, fast: 21, cooler: 20, lower: 17 },
};
type MeteredHeater = PlanInputDevice & TemperaturePlanInputKind & MeteredPlanInputKind;
const heater = (id: string, currentTemperature: number) => partialDouble<MeteredHeater>({
  id, name: id, deviceType: 'temperature', currentTemperature, currentTarget: 17,
  control: { managed: true, commandAuthority: true },
  currentDrawKw: 0, expectedPowerKw: 1, planningPowerKw: 1,
  targets: [{ id: 'target_temperature', value: 17, unit: '°C', min: 5, max: 35, step: 0.5 }],
});
const tracker = {
  objectiveProfiles: {
    slow: {
      updatedAtMs: 0, lastSample: { observedAtMs: 0, value: 17 },
      acceptedSamples: 8, rejectedSamples: 0,
      kwhPerUnit: { sampleCount: 8, mean: 0.75, m2: 0, min: 0.75, max: 0.75,
        confidence: 'high' as const, lastUpdatedMs: 0 },
    },
  },
};

describe('scheduled mode preparation', () => {
  it('allows a longer fixed lead for a metered heater with a learned duty cycle', () => {
    const slow = heater('slow', 17);
    const nowMs = 2 * HOUR_MS;
    const profiled = {
      objectiveProfiles: {
        slow: {
          ...tracker.objectiveProfiles.slow,
          sustainableHeatingPowerSamples: Array.from({ length: 4 }, (_, index) => ({
            endedAtMs: (index + 1) * HOUR_MS / 2,
            averagePowerKw: 0.55,
          })),
        },
      },
    };
    expect(resolveModePreparationLeadMs(tracker, slow, 17, 19, nowMs)).toBeCloseTo(2 * HOUR_MS);
    expect(resolveModePreparationLeadMs(profiled, slow, 17, 19, nowMs)).toBeCloseTo((1.5 / 0.55 + 0.5) * HOUR_MS);
  });

  it('starts each fixed-start heater on its own lead and leaves externally controlled temperatures alone', () => {
    const link = { ...occurrence, occurrenceKey: '1970-01-01|08:00', prepare: true };
    const project = bindModePreparationGoalCandidates({
      getOperatingMode: () => ({ mode: 'metered', generation: 1 }),
      getPowerTracker: () => tracker,
      getPriceOptimizationEnabled: () => false,
      getThermalDirection: () => 'heating',
      resolveDeviceExclusion: () => null,
    }, {
      readDevices: () => [heater('slow', 17), heater('fast', 17), heater('lower', 21)],
      currentMode: () => 'Night', modeTargets: () => ({ Night: { ...targets.Night, lower: 17 }, Home: { ...targets.Home, lower: 21 } }),
      getPriceSettings: () => ({ enabled: true }), allowsLimiting: (id) => id !== 'lower',
    });
    const candidates = project([link], HOUR_MS);
    if (candidates === 'unavailable') throw new Error('Expected preparation candidates');
    expect(candidates.map(({ deviceId, strategy, startsAtMs }) => ({ deviceId, strategy, startsAtMs }))).toEqual([
      { deviceId: 'slow', strategy: 'fixed_start', startsAtMs: 4.5 * HOUR_MS },
      { deviceId: 'fast', strategy: 'fixed_start', startsAtMs: 6 * HOUR_MS },
    ]);
  });

  it.each(['override', 'manual_temperature_hold'] as const)(
    'shows a live %s ahead of booked and pending Smart preparation until the hold clears',
    (state) => {
      const overrides = new Set<string>();
      const manualHolds = new Set<string>();
      const readHold = bindPreparationTemperatureHold({
        temporaryTemperatureC: (id) => overrides.has(id) ? 19 : null,
        hasManualTemperatureHold: (id) => manualHolds.has(id),
      });
      const row = { name: 'Heater', fromC: 17, targetC: 21 };
      const rows: ModePreparationPlanDevice[] = [
        { ...row, deviceId: 'booked', state: 'estimated', startAtMs: 7 * HOUR_MS, atRisk: true },
        { ...row, deviceId: 'running', state: 'preparing' },
        { ...row, deviceId: 'queued', state: 'awaiting_booking' },
      ];
      for (const { deviceId } of rows) {
        manualHolds.add(deviceId);
        if (state === 'override') overrides.add(deviceId);
      }

      expect(applySmartPreparationTemperatureHolds(rows, readHold)).toEqual([
        { ...row, deviceId: 'booked', state },
        { ...row, deviceId: 'running', state },
        { ...row, deviceId: 'queued', state },
      ]);
      manualHolds.clear();
      overrides.clear();
      expect(applySmartPreparationTemperatureHolds(rows, readHold)).toEqual(rows);
    },
  );

  it('raises only the claimed setpoint, with ordinary price behavior and manual holds outside that claim', () => {
    const target = { ...occurrence, targetC: 21 };
    const base = heater('slow', 17);
    const claimed: MeteredHeater = {
      ...base, modePreparationTemperature: { kind: 'claimed', target },
      goalTemperatureIntent: { source: 'mode_preparation', authority: 'standing', targetC: target.targetC },
    };
    const atRisk: MeteredHeater = {
      ...base, modePreparationTemperature: { kind: 'unclaimed_at_risk', target: { ...target, atRisk: true } },
    };
    const reads = {
      getOperatingMode: () => 'Night',
      getModeDeviceTargets: () => targets,
      getPriceOptimizationEnabled: () => true,
      getCurrentHourPriceLevel: () => PriceLevel.EXPENSIVE,
      getPriceOptimizationSettings: () => ({
        slow: { enabled: true, cheapDelta: 0, expensiveDelta: -1, surplusWilling: false, surplusDelta: 0 },
      }),
    };
    const setpoints = (devices: readonly PlanInputDevice[]) => resolveFixtureTemperatureSetpoints(devices, reads);
    expect(setpoints([claimed]).get('slow')).toMatchObject({ keepC: 21, modePreparation: target });
    expect(setpoints([atRisk]).get('slow')).toMatchObject({ keepC: 16, modePreparation: { atRisk: true } });
    const manual = resolveFixtureTemperatureSetpoints([claimed], {
      ...reads,
      beginManualTemperaturePlan: () => () => ({
        targetC: 19, releasesOnPriceLevelChange: true,
      }),
    }).get('slow');
    expect(manual).toMatchObject({ keepC: 19 });
    expect(manual?.modePreparation).toBeUndefined();
  });

  it('protects fixed preparation from its own price shifts and keeps a stronger ordinary target', () => {
    const unit = heater('slow', 17);
    const prepared = new Map([['slow', { ...occurrence, targetC: 21 }]]);
    const withPrice = (level: PriceLevel, cheapDelta: number) => resolveFixtureTemperatureSetpoints([unit], {
      getOperatingMode: () => 'Night',
      getModeDeviceTargets: () => ({ Night: { slow: 17 } }),
      getPreparedModeTargets: () => prepared,
      getPriceOptimizationEnabled: () => true,
      getCurrentHourPriceLevel: () => level,
      getPriceOptimizationSettings: () => ({
        slow: { enabled: true, cheapDelta, expensiveDelta: -2, surplusWilling: true, surplusDelta: 1 },
      }),
    }).get('slow');
    expect(withPrice(PriceLevel.EXPENSIVE, 2)).toMatchObject({
      intendedC: 21, keepC: 21, surplusC: 21, keepPriceShift: { kind: 'none' },
    });
    expect(withPrice(PriceLevel.CHEAP, 2)).toMatchObject({ keepC: 21, surplusC: 21 });
    expect(withPrice(PriceLevel.CHEAP, 6)).toMatchObject({ keepC: 23, surplusC: 23 });
  });
});

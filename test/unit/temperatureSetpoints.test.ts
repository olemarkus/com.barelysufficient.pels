import { describe, expect, it, vi } from 'vitest';
import { PriceLevel } from '../../lib/price/priceLevels';
import { resolveFixtureTemperatureSetpoints, fixtureModeRead } from '../helpers/temperatureSetpointsFixture';
import type { TemperatureIntentReads } from '../../lib/thermostat/temperatureSetpoints';
import type { PlanInputDevice, TemperaturePlanInputKind } from '../../packages/planner-types/src/planInputDevice';
import { partialDouble } from '../helpers/partialDouble';

// Only the fields the resolver reads: identity, the temperature facet, the
// capability metadata, and a smart task's deadline floor.
const device = (overrides: {
  currentTarget: number;
  currentTemperature: number;
  goalTemperatureIntent?: PlanInputDevice['goalTemperatureIntent'];
  step?: number;
}): PlanInputDevice => partialDouble<PlanInputDevice & TemperaturePlanInputKind>({
  id: 'unit',
  deviceType: 'temperature',
  currentTarget: overrides.currentTarget,
  currentTemperature: overrides.currentTemperature,
  targets: [{ id: 'target_temperature', value: overrides.currentTarget, unit: '°C', min: 5, max: 35, step: overrides.step ?? 0.5 }],
  goalTemperatureIntent: overrides.goalTemperatureIntent,
});

const resolve = (dev: PlanInputDevice, reads: Partial<TemperatureIntentReads>) => {
  const entry = resolveFixtureTemperatureSetpoints([dev], reads).get('unit');
  if (!entry) throw new Error('expected an entry for a temperature device');
  return entry;
};

const priced = (level: PriceLevel, cheapDelta: number, expensiveDelta: number): Partial<TemperatureIntentReads> => ({
  getPriceOptimizationEnabled: () => true,
  getPriceOptimizationSettings: () => ({
    unit: { enabled: true, cheapDelta, expensiveDelta, surplusWilling: false, surplusDelta: 0 },
  }),
  getCurrentHourPriceLevel: () => level,
});

const modeTarget = (targetC: number): Partial<TemperatureIntentReads> => ({
  modes: fixtureModeRead({ Home: { unit: targetC } }),
});

describe('temperature setpoints, resolved before the planner', () => {
  it('shifts the price response the way that makes the device work harder, per direction', () => {
    const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), {
      ...modeTarget(21), ...priced(PriceLevel.CHEAP, 2, -2),
    });
    const cooler = resolve(device({ currentTarget: 22, currentTemperature: 25 }), {
      ...modeTarget(22), ...priced(PriceLevel.CHEAP, 2, -2), getThermalDirection: () => 'cooling',
    });
    expect([heater.desiredC, heater.keepC]).toEqual([23, 23]);
    expect([cooler.desiredC, cooler.keepC]).toEqual([20, 20]);
  });

  it('says how the price shift moved the kept setpoint, on the setpoint\'s own number', () => {
    const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), {
      ...modeTarget(21), ...priced(PriceLevel.CHEAP, 2, -2),
    });
    const cooler = resolve(device({ currentTarget: 22, currentTemperature: 25 }), {
      ...modeTarget(22), ...priced(PriceLevel.EXPENSIVE, 2, -2), getThermalDirection: () => 'cooling',
    });
    expect(heater.keepPriceShift).toEqual({ kind: 'shifted', direction: 'raised', priceLevel: 'cheap' });
    expect(cooler.keepPriceShift).toEqual({ kind: 'shifted', direction: 'raised', priceLevel: 'expensive' });
    // A normal hour shifts nothing.
    expect(resolve(device({ currentTarget: 21, currentTemperature: 20 }), {
      ...modeTarget(21), ...priced(PriceLevel.NORMAL, 2, -2),
    }).keepPriceShift).toEqual({ kind: 'none' });
  });

  it('reports no price shift when the smart-task floor already puts the setpoint there', () => {
    // The floor at 24 °C holds the kept setpoint above both the shifted 23 and the unshifted 21.
    expect(resolve(device({ currentTarget: 21, currentTemperature: 20, goalTemperatureIntent: { source: 'user_goal', authority: 'standing', targetC: 24 } }), {
      ...modeTarget(21), ...priced(PriceLevel.CHEAP, 2, -2),
    }).keepPriceShift).toEqual({ kind: 'none' });
  });

  it('holds the deadline floor on the demand side of the kept setpoint, per direction', () => {
    // A heater is kept at least as warm as the floor, a cooling unit at least as cold.
    expect(resolve(device({ currentTarget: 20, currentTemperature: 19, goalTemperatureIntent: { source: 'user_goal', authority: 'standing', targetC: 23 } }), modeTarget(20)).keepC)
      .toBe(23);
    expect(resolve(device({ currentTarget: 25, currentTemperature: 26, goalTemperatureIntent: { source: 'user_goal', authority: 'standing', targetC: 22 } }), {
      ...modeTarget(25), getThermalDirection: () => 'cooling',
    }).keepC).toBe(22);
    // A floor the kept setpoint already passes changes nothing.
    expect(resolve(device({ currentTarget: 20, currentTemperature: 26, goalTemperatureIntent: { source: 'user_goal', authority: 'standing', targetC: 24 } }), {
      ...modeTarget(20), getThermalDirection: () => 'cooling',
    }).keepC).toBe(20);
  });

  it.each([
    { direction: 'heating', capC: 22.3, permittedC: 22, standingC: 22.5, strongerModeC: 24 },
    { direction: 'cooling', capC: 21.7, permittedC: 22, standingC: 21.5, strongerModeC: 20 },
  ] as const)('uses the right side of the capability step for $direction', (scenario) => {
    const { direction, capC, permittedC, standingC, strongerModeC } = scenario;
    const goal = { source: 'user_goal', targetC: capC } as const;
    const current = { currentTarget: 22, currentTemperature: 22 };
    const reads = {
      getThermalDirection: () => direction,
      ...priced(PriceLevel.CHEAP, 2, -2),
      ...modeTarget(strongerModeC),
      getPriceOptimizationSettings: () => ({
        unit: { enabled: true, cheapDelta: 2, expensiveDelta: -2, surplusWilling: true, surplusDelta: 3 },
      }),
      getShedBehavior: () => ({ action: 'set_temperature' as const, temperature: strongerModeC }),
    };
    const borrowed = resolve(device({ ...current, goalTemperatureIntent: { ...goal, authority: 'borrowed' } }), reads);
    expect(borrowed).toMatchObject({
      intendedC: permittedC, desiredC: permittedC, keepC: permittedC, surplusC: permittedC,
      keepPriceShift: { kind: 'none' }, shed: { limitC: permittedC },
    });
    const ordinary = resolve(device({ ...current, goalTemperatureIntent: { ...goal, authority: 'standing' } }), {
      getThermalDirection: () => direction, ...modeTarget(22),
    });
    expect(ordinary.keepC).toBe(standingC);
  });

  it('waits for ordinary authority before moving beyond the privileged witness', () => {
    const preparation = { scheduleId: 'schedule', mode: 'Morning', at: '08:00', atMs: 480_000, targetC: 24 };
    const current = { currentTarget: 21, currentTemperature: 20 };
    const reads = {
      ...modeTarget(21), ...priced(PriceLevel.CHEAP, 2, -2),
      getPreparedModeTargets: () => new Map([['unit', preparation]]),
    };
    const borrowed = resolve(device({
      ...current, goalTemperatureIntent: { source: 'user_goal', authority: 'borrowed', targetC: 22 },
    }), reads);
    expect(borrowed.keepC).toBe(22);
    expect(borrowed.modePreparation).toBeUndefined();
    const standing = resolve(device(current), reads);
    expect(standing).toMatchObject({ keepC: 24, modePreparation: { ...preparation, standing: true } });
  });

  it('disables the target command when no supported step is within the witness bound', () => {
    const entry = resolve(device({
      currentTarget: 22, currentTemperature: 22,
      goalTemperatureIntent: { source: 'user_goal', authority: 'borrowed', targetC: 4.9 },
    }), modeTarget(25));
    expect(entry).toMatchObject({ keepC: 22, targetCommandUnavailable: true });
  });

  it('lifts for surplus off the bare mode target, towards more work, and wins over an expensive hour', () => {
    const surplus = {
      getPriceOptimizationEnabled: () => true,
      getPriceOptimizationSettings: () => ({
        unit: { enabled: true, cheapDelta: 0, expensiveDelta: -3, surplusWilling: true, surplusDelta: 2 },
      }),
      getCurrentHourPriceLevel: () => PriceLevel.EXPENSIVE,
    };
    const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), { ...modeTarget(21), ...surplus });
    const cooler = resolve(device({ currentTarget: 22, currentTemperature: 25 }), {
      ...modeTarget(22), ...surplus, getThermalDirection: () => 'cooling',
    });
    expect([heater.keepC, heater.surplusC]).toEqual([18, 23]);
    expect([cooler.keepC, cooler.surplusC]).toEqual([25, 20]);
  });

  it('carries the configured limit normalized, and says whether it releases demand from the target held now', () => {
    const limitAt = (temperature: number): Partial<TemperatureIntentReads> => ({
      getShedBehavior: () => ({ action: 'set_temperature', temperature }),
    });
    const releases = (dev: PlanInputDevice, reads: Partial<TemperatureIntentReads>) => {
      const { shed } = resolve(dev, reads);
      return shed.action === 'set_temperature' ? shed.releasesDemand : shed.action;
    };
    expect(resolve(device({ currentTarget: 21, currentTemperature: 20 }), limitAt(16.3)).shed)
      .toEqual({ action: 'set_temperature', limitC: 16.5, releasesDemand: true, asksLessThanIntended: true });
    expect(releases(device({ currentTarget: 16, currentTemperature: 20 }), limitAt(16))).toBe(false);
    expect(releases(device({ currentTarget: 14, currentTemperature: 20 }), limitAt(16))).toBe(false);
    const cooling = { getThermalDirection: () => 'cooling' as const };
    expect(releases(device({ currentTarget: 22, currentTemperature: 25 }), { ...limitAt(28), ...cooling })).toBe(true);
    expect(releases(device({ currentTarget: 22, currentTemperature: 25 }), { ...limitAt(20), ...cooling })).toBe(false);
    expect(releases(device({ currentTarget: 22, currentTemperature: 25 }), {})).toBe('turn_off');
  });

  it('says whether the kept and surplus setpoints add demand over the target held now, per direction', () => {
    // A heater parked at a 16 °C limit with a 21 °C mode target resumes by going up.
    const heaterAtLimit = resolve(device({ currentTarget: 16, currentTemperature: 17 }), modeTarget(21));
    expect([heaterAtLimit.keepAddsDemand, heaterAtLimit.surplusAddsDemand]).toEqual([true, true]);
    // A cooling unit parked at a 28 °C limit resumes by going DOWN to its 22 °C target.
    const coolerAtLimit = resolve(device({ currentTarget: 28, currentTemperature: 27 }), {
      ...modeTarget(22), getThermalDirection: () => 'cooling',
    });
    expect(coolerAtLimit.keepAddsDemand).toBe(true);
    // A cooling unit at its limit whose mode target sits above that limit asks
    // for less by leaving it: not a resume.
    const coolerAboveLimit = resolve(device({ currentTarget: 28, currentTemperature: 27 }), {
      ...modeTarget(30), getThermalDirection: () => 'cooling',
    });
    expect(coolerAboveLimit.keepAddsDemand).toBe(false);
    // A heater at its limit in an expensive hour shifted below it: not a resume either.
    const heaterShiftedBelow = resolve(device({ currentTarget: 16, currentTemperature: 17 }), {
      ...modeTarget(17), ...priced(PriceLevel.EXPENSIVE, 0, -2),
    });
    expect(heaterShiftedBelow.keepAddsDemand).toBe(false);
  });

  it('judges "held back" and "short" on the device\'s own axis', () => {
    // A cooling unit coasting at 24 against an intended 22 is held back; the room
    // at 25 is short of 22; its target at 24 is short of the desired 22.
    const cooler = resolve(device({ currentTarget: 24, currentTemperature: 25 }), {
      ...modeTarget(22), ...priced(PriceLevel.EXPENSIVE, 0, -2), getThermalDirection: () => 'cooling',
    });
    expect(cooler.keepC).toBe(24);
    expect(cooler.keepAsksLessThanIntended).toBe(true);
    expect(cooler.roomShortOfIntended).toBe(true);
    expect(resolve(device({ currentTarget: 24, currentTemperature: 25 }), {
      ...modeTarget(22), getThermalDirection: () => 'cooling',
    }).targetShortOfDesired).toBe(true);
    // The same numbers on a heater are the comfortable side.
    const heater = resolve(device({ currentTarget: 24, currentTemperature: 25 }), modeTarget(22));
    expect([heater.keepAsksLessThanIntended, heater.roomShortOfIntended, heater.targetShortOfDesired]).toEqual([false, false, false]);
  });

  it('asks for the price level once per build, and only when a device can spend it', () => {
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const devices = ['a', 'b', 'c'].map((id) => partialDouble<PlanInputDevice & TemperaturePlanInputKind>({
      id, deviceType: 'temperature', currentTarget: 20, currentTemperature: 19, targets: [],
    }));
    resolveFixtureTemperatureSetpoints(devices, {
      getPriceOptimizationEnabled: () => true,
      getPriceOptimizationSettings: () => ({
        b: {
          enabled: true, cheapDelta: 1, expensiveDelta: -1, surplusWilling: false, surplusDelta: 0,
        },
      }),
      getCurrentHourPriceLevel,
    });
    expect(getCurrentHourPriceLevel).toHaveBeenCalledTimes(1);

    const unconfigured = vi.fn(() => PriceLevel.CHEAP);
    resolveFixtureTemperatureSetpoints(devices, {
      getPriceOptimizationEnabled: () => true,
      getCurrentHourPriceLevel: unconfigured,
    });
    expect(unconfigured).not.toHaveBeenCalled();
  });

  describe('a Flow\'s temporary temperature', () => {
    const temporary = (targetC: number): Partial<TemperatureIntentReads> => ({
      getTemporaryTemperatureC: () => targetC,
    });

    it('stands in for the mode target, with no price shift or surplus lift', () => {
      const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), {
        ...modeTarget(21),
        ...priced(PriceLevel.CHEAP, 2, -2),
        getPriceOptimizationSettings: () => ({
          unit: { enabled: true, cheapDelta: 2, expensiveDelta: -2, surplusWilling: true, surplusDelta: 3 },
        }),
        ...temporary(24),
      });
      expect([heater.intendedC, heater.desiredC, heater.keepC, heater.surplusC]).toEqual([24, 24, 24, 24]);
      expect(heater.keepPriceShift).toEqual({ kind: 'none' });
      expect(heater.temporaryTemperatureActive).toBe(true);
    });

    it('is not in force when the read answers none', () => {
      const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), modeTarget(21));
      expect([heater.intendedC, heater.keepC, heater.temporaryTemperatureActive]).toEqual([21, 21, false]);
    });

    it('is measured as what the device can hold when stored outside its range or off its step', () => {
      // The settings UI, a schedule or a script stores the value; the device's range is 5-35 in 0.5 steps.
      const tooHot = resolve(device({ currentTarget: 21, currentTemperature: 20 }), { ...modeTarget(21), ...temporary(100) });
      expect([tooHot.intendedC, tooHot.keepC, tooHot.keepAsksLessThanIntended]).toEqual([35, 35, false]);
      const offStep = resolve(device({ currentTarget: 21, currentTemperature: 20 }), { ...modeTarget(21), ...temporary(21.3) });
      expect([offStep.intendedC, offStep.keepC]).toEqual([21.5, 21.5]);
    });

    it('keeps the configured limit, measured against the temporary temperature', () => {
      const heater = resolve(device({ currentTarget: 21, currentTemperature: 20 }), {
        ...modeTarget(21),
        ...temporary(19),
        getShedBehavior: () => ({ action: 'set_temperature', temperature: 15 }),
      });
      expect(heater.keepC).toBe(19);
      expect(heater.shed).toMatchObject({ action: 'set_temperature', limitC: 15, asksLessThanIntended: true });
    });
  });

  it('resolves nothing for a device that is not a temperature device', () => {
    const plug = partialDouble<PlanInputDevice>({ id: 'plug', deviceType: 'onoff', targets: [] });
    expect(resolveFixtureTemperatureSetpoints([plug]).size).toBe(0);
  });
});

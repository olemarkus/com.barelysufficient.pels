import { describe, expect, it } from 'vitest';
import type { DeviceStatus } from '../../contracts/src/deviceStatus.ts';
import type { SettingsUiPhaseLoad } from '../../contracts/src/settingsUi/power.ts';
import {
  buildSettingsUiPlanHomeBattery, type HomeBatteryCard,
} from '../../../lib/plan/batteryStatusReadModel.ts';
import type { DevicePlanDevice } from '../../../lib/plan/planTypes.ts';
import { resolveOverviewHero, type OverviewHero } from '../src/ui/overviewHero.ts';
import type { HeroContext, OverviewHeroInput } from '../src/ui/overviewHeroInput.ts';
import type { MeasuredPlanMetaSnapshot, PlanDeviceSnapshot } from '../src/ui/planTypes.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';
import { buildPlanMeta, projectedPeriod } from './helpers/planMetaFixture.ts';

const NO_PROJECTION = { capacityPeriodProjection: { kind: 'none' } } as const;
const NO_PEAK_TARGET = { capacitySoftLimitKw: null, ...NO_PROJECTION } as const;
const NO_LIMIT = { ...NO_PEAK_TARGET, softLimitKw: null, softLimitSource: null } as const;
const FUSE = {
  ...NO_PEAK_TARGET,
  softLimitKw: 16.4, softLimitSource: 'grid', gridImportTargetKw: 16.4,
  gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'main_fuse' },
} as const;
const OVER_TARGET = { capacityPeriodProjection: projectedPeriod(13, true), totalKw: 14 } as const;
/** The planner found nothing left to turn down or wait for. */
const EXHAUSTED = { reliefExhausted: true } as const;
const TODAYS_BUDGET = { softLimitSource: 'daily', softLimitKw: 2.2, budgetPaceKw: 2.2, hourBudgetKWh: 4.5 } as const;

const phases = (...loads: readonly (readonly [string, number, true?])[]): SettingsUiPhaseLoad => ({
  state: 'phases', fuseAmps: 25,
  phases: loads.map(([phase, amps, exporting]) => ({ phase, amps, ...(exporting ? { exporting } : {}) })),
});

type Scene = {
  meta?: Parameters<typeof buildPlanMeta>[0] & Pick<Partial<MeasuredPlanMetaSnapshot>, 'withControlOn'>;
  devices?: PlanDeviceSnapshot[];
  context?: Partial<HeroContext>;
} & Partial<Omit<OverviewHeroInput, 'meta' | 'devices' | 'context'>>;

const device = (name: string, raw: Parameters<typeof uiDeviceFixture>[0], status: Partial<DeviceStatus> = {}) => {
  const built = uiDeviceFixture({ id: name, name, ...raw });
  return { ...built, status: { ...built.status, ...status } };
};
const running = (name = 'Heater') => device(name, { currentState: 'on', plannedState: 'keep', currentDrawKw: 1.2 });
const held = (name = 'Heater', status: Partial<DeviceStatus> = {}) => (
  device(name, { currentState: 'off', plannedState: 'shed', currentDrawKw: 0, reason: 'shed due to capacity' }, status)
);
/** Told to turn off and still drawing. */
const midShed = () => device('Heater', {
  currentState: 'on', plannedState: 'shed', currentDrawKw: 1.2, reason: 'shed due to capacity',
});
const controlOff = (name = 'Sauna', currentDrawKw = 2.9) => device(name, {
  currentState: currentDrawKw > 0 ? 'on' : 'off', controllable: false, currentDrawKw, reason: 'capacity control off',
});

const hero = ({ meta, devices = [running()], context, ...rest }: Scene = {}): OverviewHero => resolveOverviewHero({
  meta: buildPlanMeta(meta) as MeasuredPlanMetaSnapshot,
  devices,
  phaseLoad: { state: 'none' },
  solarNow: null,
  cheapestHour: null,
  ...rest,
  context: { dryRun: false, jobs: { state: 'counted', priceFollowingCount: 0, smartTaskDeviceCount: 0 }, ...context },
});

const answer = (scene?: Scene) => {
  const { needsOwner, heading, support } = hero(scene);
  return { needsOwner, heading, support };
};
const calm = (heading: string, support: string | null = null) => ({ needsOwner: false, heading, support });
const alarm = (heading: string, support: string) => ({ needsOwner: true, heading, support });
const detail = (result: OverviewHero, label: string) => (
  result.details.find((entry) => entry.label === label)?.value ?? null
);

describe('a quiet home', () => {
  it('is on track only when the period can be judged', () => {
    expect(answer()).toEqual(calm('On track this hour'));
    expect(answer({ meta: { capacityPeriodMinutes: 15 } })).toEqual(calm('On track this quarter'));
    expect(answer({ meta: NO_PROJECTION })).toEqual(calm('No limit is holding devices back'));
    expect(answer({ meta: NO_PROJECTION, context: { dryRun: true } })).toEqual(calm('No limit would hold devices back'));
  });

  it('stays calm with power above the hourly target while the hour is on track', () => {
    // The target is an average: late in an under-used hour the threshold sits above it.
    const result = hero({ meta: {
      totalKw: 5.2, softLimitKw: 5.5, hardCapLimitKw: 5, capacityPeriodProjection: projectedPeriod(4.3),
    } });
    expect(result.needsOwner).toBe(false);
    expect(result.heading).toBe('On track this hour');
    expect(result.gauge.limit?.text).toBe('Reduces near 5.5 kW');
  });

  it('names the whole-home ceiling when it is the only limit', () => {
    expect(answer({ meta: FUSE }).heading).toBe('Within your main fuse');
    expect(answer({ meta: {
      ...FUSE, gridImportCeiling: { kind: 'on', limitKw: 17, source: 'grid_import_limit' },
    } }).heading).toBe('Within your grid import limit');
  });

  it('gives the spare line to the cheapest hour, which Details then leaves out', () => {
    const quiet = hero({ cheapestHour: '02:00, 0.18 kr/kWh' });
    expect(quiet.support).toBe('Cheapest ahead: 02:00, 0.18 kr/kWh');
    expect(detail(quiet, 'Cheapest hour ahead')).toBeNull();
    const holding = hero({ cheapestHour: '02:00, 0.18 kr/kWh', devices: [held()] });
    expect(holding.support).toBe('To stay under your peak demand target');
    expect(detail(holding, 'Cheapest hour ahead')).toBe('02:00, 0.18 kr/kWh');
    const alarming = hero({ cheapestHour: '02:00, 0.18 kr/kWh', meta: { ...FUSE, ...EXHAUSTED, totalKw: 20 }, devices: [] });
    expect(detail(alarming, 'Cheapest hour ahead')).toBeNull();
  });

  it('says so when PELS manages nothing, unless a measured verdict leads', () => {
    expect(answer({ devices: [] })).toEqual(calm('PELS is not managing any devices'));
    expect(answer({ devices: [], meta: { ...OVER_TARGET, ...EXHAUSTED } })).toEqual(
      alarm('Heading over your target', 'Turn off other appliances.'),
    );
  });

  it('notes an hour heading over today’s budget, calmly, only while the budget paces it', () => {
    const meta = { ...TODAYS_BUDGET, capacityPeriodProjection: projectedPeriod(5.05) };
    expect(answer({ meta })).toEqual(calm('Heading over this hour’s budget'));
    expect(answer({ meta: { ...meta, capacityPeriodProjection: projectedPeriod(4.5) } }).heading)
      .toBe('On track this hour');
    expect(answer({ meta: { ...meta, softLimitSource: 'capacity' } }).heading).toBe('On track this hour');
  });

  it('agrees with the figures it prints about today’s budget', () => {
    const at = (projectedKWh: number) => hero({
      meta: { ...TODAYS_BUDGET, capacityPeriodProjection: projectedPeriod(projectedKWh) },
    });
    expect(at(4.54)).toMatchObject({ heading: 'On track this hour', period: { text: 'Heading for 4.5 of 4.5 kWh' } });
    expect(at(4.56)).toMatchObject({
      heading: 'Heading over this hour’s budget', period: { text: 'Heading for 4.6 of 4.5 kWh' },
    });
  });

  it('never judges today’s budget by a device allowed beyond it, or by a quarter', () => {
    const over = { ...TODAYS_BUDGET, capacityPeriodProjection: projectedPeriod(9) };
    expect(hero({ meta: { ...over, projectedExemptKw: 7 } }))
      .toMatchObject({ heading: 'On track this hour', period: { text: 'Heading for 9.0 of 12.0 kWh' } });
    expect(hero({ meta: { ...over, capacityPeriodMinutes: 15, capacityPeriodProjection: projectedPeriod(2.9) } }))
      .toMatchObject({ heading: 'On track this quarter', period: { text: 'Heading for 2.90 of 3.00 kWh' } });
  });
});

describe('with no limit', () => {
  const noLimit = (context: Partial<HeroContext> = {}, scene: Scene = {}) => (
    answer({ meta: NO_LIMIT, ...scene, context })
  );
  const counted = (priceFollowingCount: number, smartTaskDeviceCount: number) => ({
    jobs: { state: 'counted', priceFollowingCount, smartTaskDeviceCount },
  } as const);

  it('names what PELS does for the home', () => {
    expect(noLimit(counted(1, 0))).toEqual(calm('No limit is on', '1 device follows prices.'));
    expect(noLimit(counted(2, 1)).support).toBe('2 devices follow prices, and 1 device has a smart task.');
    expect(noLimit(counted(0, 2)).support).toBe('2 devices have smart tasks.');
    expect(noLimit({ jobs: { state: 'setup', name: 'Family car', description: 'Battery level target 80%' } }).support)
      .toBe('Family car · Battery level target 80%');
  });

  it('claims no jobs when there are none, or while they are not counted', () => {
    expect(noLimit()).toEqual(calm('No limit is on'));
    expect(noLimit({ jobs: { state: 'uncounted' } })).toEqual(calm('No limit is on'));
  });

  it('says devices wait for solar surplus, hypothetically in simulation', () => {
    const waiting = (name: string) => held(name, { holdCause: 'solar_surplus' });
    expect(noLimit({}, { devices: [waiting('A'), waiting('B')] }))
      .toEqual(calm('No limit is on', '2 devices are waiting for solar surplus.'));
    expect(noLimit({ dryRun: true }, { devices: [waiting('A')] }).support)
      .toBe('1 device would wait for solar surplus.');
  });

  describe('in a Dutch Main home', () => {
    it('names one setup step, once no work is configured', () => {
      const goals = { dutchSetupNextStep: 'goals' } as const;
      expect(noLimit(goals, { devices: [] })).toEqual(calm('No limit is on', 'Choose what PELS does with your devices.'));
      expect(noLimit({ ...goals, ...counted(1, 0) }).support).toBe('1 device follows prices.');
      expect(noLimit({ ...goals, jobs: { state: 'uncounted' } }).support).toBeNull();
    });

    it('offers Main fuse in the words setup uses for it', () => {
      expect(noLimit({ dutchSetupNextStep: 'fuse' }).support)
        .toBe('Set your main fuse so PELS can keep charging and heating from tripping it.');
    });

    it('says a battery is charging only when that is observed during live control', () => {
      const battery = { ...running('Battery'), homeBattery: {
        activity: 'charging', power: { kind: 'observed', kw: 1.2 }, holdsLimit: false,
      } } as PlanDeviceSnapshot;
      const context = { dutchSetupNextStep: 'goals' } as const;
      expect(noLimit(context, { devices: [battery] }).support).toBe('1 home battery is charging.');
      expect(noLimit({ ...context, dryRun: true }, { devices: [battery] }).support)
        .toBe('Choose what PELS does with your devices.');
    });
  });
});

describe('devices PELS holds back', () => {
  it('counts them and says which limit asks for it', () => {
    expect(answer({ devices: [held('A'), held('B')] }))
      .toEqual(calm('Holding back 2 devices', 'To stay under your peak demand target'));
    expect(answer({ devices: [held()], meta: FUSE }))
      .toEqual(calm('Holding back 1 device', 'To stay under your main fuse'));
    expect(answer({ devices: [held()], meta: TODAYS_BUDGET }).support).toBe('To stay within today’s budget');
    expect(answer({ devices: [held()], meta: NO_LIMIT })).toEqual(calm('Holding back 1 device'));
  });

  it('names today’s budget when it holds every one of them, whatever binds this cycle', () => {
    const forBudget = (name: string) => held(name, { holdCause: 'daily_budget' });
    expect(answer({ devices: [forBudget('A'), forBudget('B')] }).support).toBe('To stay within today’s budget');
    expect(answer({ devices: [forBudget('A'), held('B')] }).support).toBe('To stay under your peak demand target');
  });

  it('keeps the same calm voice above the reduction threshold', () => {
    const result = hero({ devices: [held()], meta: { totalKw: 11 } });
    expect(result).toMatchObject(calm('Holding back 1 device', 'To stay under your peak demand target'));
  });

  it('never counts a device its own smart task, solar surplus or the resume queue holds', () => {
    const devices = [
      held('Heater'), held('Task', { holdCause: 'smart_task' }), held('Done', { holdCause: 'smart_task_done' }),
      held('Solar', { holdCause: 'solar_surplus' }), held('Next', { holdCause: 'resume_wait' }),
    ];
    const result = hero({ devices });
    expect(result.heading).toBe('Holding back 1 device');
    expect(result.details).toEqual(expect.arrayContaining([
      { label: 'Holding back', value: 'Heater' },
      { label: 'Coming back', value: 'Next' },
      { label: 'Waiting for smart task', value: 'Task' },
      { label: 'Held until ready-by time', value: 'Done' },
      { label: 'Waiting for solar', value: 'Solar' },
    ]));
    expect(answer({ devices: devices.slice(1, 4) })).toEqual(calm('On track this hour'));
  });

  it('uses a hypothetical voice in simulation', () => {
    const result = hero({ devices: [held('A'), held('B')], context: { dryRun: true } });
    expect(result.heading).toBe('Would hold back 2 devices');
    expect(detail(result, 'Would hold back')).toBe('A, B');
    const waiting = hero({ devices: [held('C', { holdCause: 'solar_surplus' })], context: { dryRun: true } });
    expect(detail(waiting, 'Would wait for solar')).toBe('C');
  });

  it('says devices waiting their turn are coming back', () => {
    const next = (name: string) => held(name, { holdCause: 'resume_wait' });
    expect(answer({ devices: [next('A'), next('B')] })).toEqual(calm('Bringing 2 devices back', 'One at a time'));
    expect(answer({ devices: [next('A')] })).toEqual(calm('Bringing 1 device back'));
    expect(answer({ devices: [next('A')], context: { dryRun: true } }).heading).toBe('Would bring 1 device back');
  });
});

describe('a home heading over its peak demand target', () => {
  const stuck = { ...OVER_TARGET, ...EXHAUSTED };

  it('stays calm until the planner has nothing left', () => {
    expect(answer({ meta: OVER_TARGET, devices: [midShed(), controlOff()] }))
      .toEqual(calm('Holding back 1 device', 'To stay under your peak demand target'));
    expect(answer({ meta: OVER_TARGET, devices: [running()] }).heading).toBe('Easing devices off');
    // A device that is on is no proof that turning it down would help.
    expect(answer({ meta: stuck, devices: [running()] }).needsOwner).toBe(true);
  });

  it('asks the owner once nothing is left, and shows the energy against the target', () => {
    const result = hero({ meta: stuck, devices: [held()] });
    expect(result).toMatchObject(alarm('Heading over your target', 'Turn off other appliances.'));
    expect(result.gauge).toEqual({
      kind: 'period_projected', amount: 13, decimals: 1, unit: 'kWh expected',
      limit: { amount: 12, text: 'Target 12.0 kWh' },
    });
    expect(result.period).toBeNull();
    expect(detail(result, 'Already limited')).toBe('Heater');
    expect(detail(result, 'Used so far')).toBe('1.2 kWh');
  });

  it('offers a control-off device beside the other appliances, only while it draws', () => {
    const support = (...devices: PlanDeviceSnapshot[]) => answer({ meta: stuck, devices }).support;
    expect(support(held(), controlOff()))
      .toBe('Turn off other appliances, or turn Power-limit control back on for Sauna.');
    expect(support(held(), controlOff('Sauna'), controlOff('Boiler')))
      .toBe('Turn off other appliances, or turn Power-limit control back on for 2 devices.');
    expect(support(held(), controlOff('Sauna', 0))).toBe('Turn off other appliances.');
    const lastResort = device('Relay', { currentState: 'on', currentDrawKw: 2 }, { controlOffDrawing: true, lastResort: true });
    expect(support(held(), lastResort)).toBe('Turn off other appliances.');
  });

  it('alarms in an hour with nothing budgeted', () => {
    expect(answer({ meta: { ...stuck, hourBudgetKWh: 0 }, devices: [] }).needsOwner).toBe(true);
  });

  it('says nothing of a target passed by less than the figures show', () => {
    const close = { ...stuck, capacityPeriodProjection: projectedPeriod(12.04, true) };
    expect(hero({ meta: close })).toMatchObject({ heading: 'On track this hour', period: { text: 'Heading for 12.0 of 12.0 kWh' } });
    const quarter = { ...close, capacityPeriodMinutes: 15, hardCapLimitKw: 2.5 } as const;
    expect(hero({ meta: { ...quarter, usedKWh: 0.2, capacityPeriodProjection: projectedPeriod(0.64, true) } }).gauge)
      .toMatchObject({ amount: 0.64, decimals: 2, unit: 'kWh expected', limit: { text: 'Target 0.63 kWh' } });
  });

  it('draws the hour against the target it passes, also while today’s budget paces it', () => {
    expect(hero({ meta: { ...TODAYS_BUDGET, ...OVER_TARGET }, devices: [held()] })).toMatchObject({
      support: 'To stay under your peak demand target', period: { text: 'Heading for 13.0 of 12.0 kWh' },
    });
  });

  it('says so once the target is passed, not that it can be kept', () => {
    const passed = { ...OVER_TARGET, usedKWh: 12.4 };
    const result = hero({ meta: passed, devices: [midShed()] });
    expect(result).toMatchObject(calm('Over your target this hour', 'Keeping the rest of the hour low'));
    expect(result.gauge).toMatchObject({ kind: 'period_used', amount: 12.4, unit: 'kWh used' });
    expect(detail(result, 'Used so far')).toBeNull();
    expect(answer({ meta: { ...passed, ...EXHAUSTED }, devices: [held()] }))
      .toEqual(alarm('Over your target this hour', 'Turn off other appliances.'));
  });

  it('in simulation, blames the simulation only for what control would have prevented', () => {
    const simulated = (meta: Scene['meta']) => answer({ meta, devices: [midShed()], context: { dryRun: true } });
    // The projection already has every device turned down that would be.
    expect(simulated(OVER_TARGET)).toEqual(alarm('Would head over your target', 'Turn off other appliances.'));
    expect(simulated({
      usedKWh: 12.4, withControlOn: { usedKWh: 8, drawKw: 3 }, capacityPeriodProjection: projectedPeriod(9.5),
    })).toEqual(alarm('Over your target this hour', 'Simulation is on, so PELS changes nothing.'));
  });
});

describe('import above the whole-home ceiling', () => {
  const over = { ...FUSE, totalKw: 20.4 };

  it('stays calm while PELS can still ease devices off', () => {
    expect(answer({ meta: { ...FUSE, totalKw: 16.8 }, devices: [midShed()] }))
      .toEqual(calm('Holding back 1 device', 'To stay under your main fuse'));
    expect(answer({ meta: over, devices: [midShed()] }))
      .toEqual(calm('Holding back 1 device', 'To get back under your main fuse'));
  });

  it('asks the owner once it is over and nothing is left', () => {
    const result = hero({ meta: { ...over, ...EXHAUSTED }, devices: [held()] });
    expect(result).toMatchObject(alarm('Over your main fuse', 'Turn off other appliances.'));
    expect(result.gauge).toMatchObject({ kind: 'power_ceiling', amount: 20.4, limit: { text: 'Main fuse 17.3 kW' } });
  });

  it('is only close, and calm, between PELS’ own target and the limit', () => {
    const at = (totalKw: number) => answer({ meta: { ...FUSE, ...EXHAUSTED, totalKw }, devices: [held()] });
    expect(at(16.8)).toEqual(calm('Close to your main fuse', 'Turn off other appliances.'));
    expect(at(16.4).heading).toBe('Holding back 1 device');
  });

  it('never claims "over" beside figures that print the same', () => {
    const at = (totalKw: number) => answer({ meta: { ...FUSE, ...EXHAUSTED, totalKw }, devices: [] }).heading;
    expect(at(17.3)).toBe('Close to your main fuse');
    expect(at(17.4)).toBe('Over your main fuse');
  });

  it('leads over the peak demand target unless only the target needs the owner', () => {
    const both = { ...over, ...OVER_TARGET, ...EXHAUSTED, capacitySoftLimitKw: 9.5, totalKw: 20.4 };
    expect(answer({ meta: both, devices: [held()] }).heading).toBe('Over your main fuse');
    expect(answer({ meta: { ...both, totalKw: 16.8 }, devices: [held()] }).heading).toBe('Heading over your target');
  });

  it('in simulation, judges the plan with control on until the home really is over', () => {
    const simulated = (totalKw: number, drawKw: number) => answer({
      meta: { ...FUSE, totalKw, withControlOn: { usedKWh: 1, drawKw } }, devices: [running()], context: { dryRun: true },
    });
    expect(simulated(16.8, 12).heading).toBe('Within your main fuse');
    expect(simulated(20.4, 12)).toEqual(alarm('Over your main fuse', 'Simulation is on, so PELS changes nothing.'));
  });
});

describe('one phase at the main fuse', () => {
  const phaseLoad = phases(['L1', 27.2], ['L2', 9], ['L3', 6]);

  it('asks for appliances on that phase once it is over and nothing can relieve it', () => {
    const result = hero({ meta: { ...FUSE, unrelievedPhase: 'L1' }, devices: [held()], phaseLoad });
    expect(result).toMatchObject(alarm('L1 is over your main fuse', 'Turn off appliances on L1.'));
    expect(result.gauge).toMatchObject({ kind: 'phase', amount: 27.2, decimals: 0, unit: 'A on L1', limit: { text: 'Main fuse 25 A' } });
    expect(detail(result, 'Phases')).toBe('L1 27 · L2 9 · L3 6 A');
    expect(detail(result, 'Main fuse')).toBe('17.3 kW');
  });

  it('never offers a control-off device for a phase, which it may not be on', () => {
    expect(answer({ meta: { ...FUSE, unrelievedPhase: 'L1' }, devices: [controlOff()], phaseLoad }).support)
      .toBe('Turn off appliances on L1.');
  });

  it('alarms in simulation for any phase over the fuse, since nothing relieves it', () => {
    const simulated = (load: SettingsUiPhaseLoad) => answer({
      meta: FUSE, devices: [held('A', { heldForPhase: 'L1' })], phaseLoad: load, context: { dryRun: true },
    });
    expect(simulated(phaseLoad)).toEqual(alarm('L1 is over your main fuse', 'Simulation is on, so PELS changes nothing.'));
    expect(simulated(phases(['L1', 24]))).toEqual(calm('Would hold back 1 device', 'To keep L1 under your main fuse'));
  });

  it('stays calm near the fuse, and when no current backs the verdict', () => {
    const near = { meta: { ...FUSE, unrelievedPhase: 'L2' as const }, devices: [held()] };
    expect(answer({ ...near, phaseLoad: phases(['L2', 24.4]) }))
      .toEqual(calm('L2 is close to your main fuse', 'Turn off appliances on L2.'));
    const withoutAmps = hero(near);
    expect(withoutAmps.needsOwner).toBe(false);
    expect(withoutAmps.gauge.kind).toBe('power_ceiling');
  });

  it('names the phase devices are held for, unless the hold is mixed', () => {
    const forL1 = held('A', { heldForPhase: 'L1' });
    const result = hero({ meta: FUSE, devices: [forL1], phaseLoad: phases(['L1', 24]) });
    expect(result).toMatchObject(calm('Holding back 1 device', 'To keep L1 under your main fuse'));
    expect(result.gauge.unit).toBe('A on L1');
    expect(answer({ meta: FUSE, devices: [forL1], phaseLoad }).support).toBe('To get L1 back under your main fuse');
    expect(answer({ meta: FUSE, devices: [forL1, held('B')] }).support).toBe('To stay under your main fuse');
  });

  describe('exporting past its share', () => {
    const exporting = (amps: number, easing = true, dryRun = false) => hero({
      meta: { ...FUSE, totalKw: -9.4, exportPhase: 'L3', ...(easing ? { easingExport: true } : {}) },
      phaseLoad: phases(['L3', amps, true]), context: { dryRun },
    });

    it('is handled while a battery or inverter eases it', () => {
      const result = exporting(24);
      expect(result).toMatchObject(calm('Easing back export', 'To keep L3 under your main fuse'));
      expect(result.gauge.unit).toBe('A exported on L3');
      expect(detail(result, 'Phases')).toBe('L3 −24 A');
      expect(detail(result, 'Power now')).toBe('9.4 kW exported');
      expect(exporting(27)).toMatchObject(calm('Easing back export', 'To get L3 back under your main fuse'));
      expect(exporting(24, true, true).heading).toBe('Would ease back export');
    });

    it('is the owner’s to fix when nothing PELS manages can ease it', () => {
      expect(exporting(24, false))
        .toMatchObject(calm('L3 is exporting close to your main fuse', 'Turn on appliances on L3.'));
      expect(exporting(27, false))
        .toMatchObject(alarm('L3 is exporting over your main fuse', 'Turn on appliances on L3.'));
      expect(exporting(27, true, true))
        .toMatchObject(alarm('L3 is exporting over your main fuse', 'Simulation is on, so PELS changes nothing.'));
    });
  });
});

describe('batteries holding the limit', () => {
  const battery = (
    hold: DevicePlanDevice['storageHold'], { signedW = -2400, available = true, dryRun = false, name = 'Sessy battery' } = {},
  ): PlanDeviceSnapshot => {
    const card: HomeBatteryCard = {
      kind: 'battery', control: 'drivable', delivery: { kind: 'following' },
      power: { kind: 'observed', signedW }, level: { kind: 'observed', percent: 60 },
    };
    return {
      ...running(name),
      homeBattery: buildSettingsUiPlanHomeBattery(card, hold, available, { exporting: false }, dryRun),
    };
  };
  const RELIEF = { kind: 'relief', supplyKw: 2.4 } as const;

  it('names one, and counts several', () => {
    expect(answer({ devices: [battery(RELIEF)] }))
      .toEqual(calm('Sessy battery is supplying 2.4 kW', 'To stay under your peak demand target'));
    expect(answer({ devices: [battery(RELIEF), battery(RELIEF, { signedW: -1800, name: 'B' })] }).heading)
      .toBe('2 batteries are supplying 4.2 kW');
  });

  it('leads with the devices still held, and keeps the battery in Details', () => {
    const result = hero({ devices: [held(), battery(RELIEF)] });
    expect(result.heading).toBe('Holding back 1 device');
    expect(detail(result, 'Sessy battery')).toBe('Supplying 2.4 kW');
  });

  it.each([
    ['unavailable', RELIEF, { available: false }],
    ['with a capped charge', { kind: 'charge_limit', heldBackKw: 2 }, {}],
    ['held for surplus', { kind: 'plan_solar' }, {}],
    ['held for the car', { kind: 'plan_hold_for_ev' }, {}],
    ['in its own mode', { kind: 'none' }, {}],
  ] as const)('does not name one that is %s', (_case, hold, options) => {
    expect(answer({ devices: [battery(hold, options)] }).heading).toBe('On track this hour');
  });

  it('says in simulation what one would supply, never that it supplies', () => {
    const simulated = (hold: DevicePlanDevice['storageHold']) => answer({
      devices: [battery(hold, { signedW: 0, dryRun: true })], context: { dryRun: true }, meta: NO_PROJECTION,
    }).heading;
    expect(simulated(RELIEF)).toBe('Sessy battery would supply 2.4 kW');
    expect(simulated({ kind: 'charge_limit', heldBackKw: 2 })).toBe('No limit would hold devices back');
    expect(simulated({ kind: 'relief', supplyKw: 1, exportPhase: 'L1' })).toBe('No limit would hold devices back');
  });
});

describe('the period under the gauge', () => {
  it('shows where the hour lands against the target, or against today’s budget while that paces it', () => {
    expect(hero().period).toEqual({ label: 'This hour', text: 'Heading for 3.3 of 12.0 kWh', used: 1.2, projected: 3.3, limit: 12, overBudget: false });
    expect(hero({ meta: TODAYS_BUDGET }).period?.text).toBe('Heading for 3.3 of 4.5 kWh');
    expect(hero({ meta: { capacityPeriodMinutes: 15, capacityPeriodProjection: projectedPeriod(2.25) } }).period).toMatchObject({
      label: 'This quarter', text: 'Heading for 2.25 of 3.00 kWh',
    });
  });

  it('is absent without a projection or a budgeted hour', () => {
    expect(hero({ meta: NO_PROJECTION }).period).toBeNull();
    expect(hero({ meta: { ...TODAYS_BUDGET, hourBudgetKWh: 0 } }).period).toBeNull();
  });

  it('in simulation, follows the hour with control on', () => {
    const { heading, period } = hero({
      context: { dryRun: true }, meta: { withControlOn: { usedKWh: 0.5, drawKw: 6 }, capacityPeriodProjection: projectedPeriod(4.3) },
    });
    expect(heading).toBe('On track this hour');
    expect(period).toMatchObject({ text: 'Would head for 4.3 of 12.0 kWh', used: 0.5 });
  });
});

describe('the gauge', () => {
  it('shows an exporting home its export, against no limit', () => {
    expect(hero({ meta: { totalKw: -2.1 } }).gauge)
      .toEqual({ kind: 'power_threshold', amount: 2.1, decimals: 1, unit: 'kW exported now', limit: null });
    expect(detail(hero({ meta: { totalKw: -2.1 } }), 'Reduces near')).toBe('9.5 kW');
  });

  it('keeps a spent hour’s threshold of zero', () => {
    expect(hero({ meta: { softLimitKw: 0, totalKw: 21 } }).gauge).toMatchObject({ amount: 21, limit: { amount: 0 } });
  });
});

describe('Details', () => {
  it('splits the printed total into managed and background, a known zero included', () => {
    const split = (meta: Scene['meta'], devices = [running()]) => {
      const result = hero({ meta, devices });
      return [detail(result, 'Managed devices'), detail(result, 'Background')];
    };
    expect(split({ totalKw: 5.2, controlledKw: 3.1 })).toEqual(['3.1 kW', '2.1 kW']);
    expect(split({ totalKw: 5.2, controlledKw: 0 })).toEqual(['0.0 kW', '5.2 kW']);
    expect(split({ totalKw: -2, controlledKw: 1 })).toEqual([null, null]);
    expect(split({ totalKw: 5.2, controlledKw: 0 }, [controlOff()])).toEqual([null, null]);
  });

  it('gives the threshold only when the gauge is drawn against something else', () => {
    expect(detail(hero(), 'Reduces near')).toBeNull();
    expect(detail(hero({ meta: FUSE }), 'Reduces near')).toBe('16.4 kW');
    expect(detail(hero({ meta: FUSE }), 'Main fuse')).toBeNull();
    const ceilingBesideTarget = hero({ meta: {
      gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'main_fuse' }, gridImportTargetKw: 16.4,
    } });
    expect(detail(ceilingBesideTarget, 'Main fuse')).toBe('17.3 kW');
  });

  it('gives the room for devices allowed beyond today’s budget, only while the budget paces the hour', () => {
    const beyond = (meta: Scene['meta']) => detail(hero({ meta }), 'Allowed beyond budget');
    expect(beyond({ softLimitSource: 'daily', softLimitKw: 12, budgetPaceKw: 5, projectedExemptKw: 7 })).toBe('7.0 kW');
    expect(beyond({ softLimitSource: 'capacity', projectedExemptKw: 7 })).toBeNull();
    expect(beyond({ softLimitSource: 'daily', projectedExemptKw: 0.04 })).toBeNull();
    expect(beyond({ softLimitSource: 'daily', projectedExemptKw: null })).toBeNull();
  });

  it('says when this month’s peak sets the target, and when a peak-hours tariff changes it', () => {
    expect(detail(hero({ meta: { hardCapSource: 'month_peak', hardCapLimitKw: 6.4 } }), 'Peak demand target'))
      .toBe('6.4 kW, this month’s peak');
    expect(detail(hero(), 'Peak demand target')).toBeNull();
    expect(detail(hero({ context: { peakHoursTarget: 'Peak hours · 3 kW' } }), 'Tariff')).toBe('Peak hours · 3 kW');
  });

  it('gives the solar split', () => {
    const solarNow = { producingW: 3200, exportingW: 2100, selfUsingW: 1100 };
    expect(detail(hero({ solarNow }), 'Solar now')).toBe('3.2\u00A0kW · 1.1\u00A0kW at home, 2.1\u00A0kW exported');
  });
});

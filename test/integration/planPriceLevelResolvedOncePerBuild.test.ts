import { withHomeOperatingMode } from '../../lib/plan/operatingModeDecisionScope';
import { hasTargetCommand } from '../../lib/executor/executablePlan';
import { buildExecutionPlan } from '../../lib/plan/planExecutionProjection';
import { buildPriceOnlyPlan } from '../../lib/plan/priceOnlyPlan';
import { buildIdentityDecorationBundle, ChargingInstallationPlan } from '../../lib/plan/planBuilderDecoration';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildPlanInputDevice } from '../utils/planTestUtils';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import type {
  DeviceDiagnosticsPlanObservation,
  DeviceDiagnosticsRecorder,
} from '../../lib/ports/deviceDiagnosticsRecorder';
import type { DevicePlanDevice, PlanInputDevice } from '../../lib/plan/planTypes';
import { PriceLevel } from '../../lib/price/priceLevels';
import { fixtureTemperatureSetpoints, fixtureModeRead } from '../helpers/temperatureSetpointsFixture';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';

// The tracker is the single power latch; tests drive the whole-home total here.
let lastPowerW = 0;

/**
 * Resolving the current-hour price level is NOT cheap: it rebuilds the entire
 * combined price series out of settings (`PriceService.getCombinedHourlyPrices`
 * has no cache), which measured ~25 ms per call on a Homey Pro. The device
 * materialization loop and the diagnostics observation loop used to ask per
 * device, so a 13-device home paid 52 rebuilds — ~1.28 s of a ~1.29 s plan
 * build, one 85–116 % CPU spike per rebuild, and every 10-second power sample
 * queued behind it.
 *
 * The level is now resolved once per build, before the planner, by the setpoint
 * resolver (`lib/thermostat/temperatureSetpoints.ts`), through the single
 * `getCurrentHourPriceLevel` seam that answers both flags from one series build.
 * This suite pins the property that regressed: the call count must not scale
 * with the device count.
 */
const DEVICE_COUNT = 13;

const temperatureDevice = (id: string): PlanInputDevice => buildPlanInputDevice({
  id,
  name: `Heater ${id}`,
  deviceType: 'temperature',
  currentTemperature: 19,
  targets: [{ id: 'target_temperature', value: 20, unit: 'C' }],
  controllable: true,
  measuredPowerKw: 0.4,
});

const coolingDevice = (id: string): PlanInputDevice => buildPlanInputDevice({
  id,
  name: `Heat pump ${id}`,
  deviceType: 'temperature',
  currentTemperature: 25,
  targets: [{ id: 'target_temperature', value: 20, unit: 'C' }],
  controllable: true,
  measuredPowerKw: 0.4,
});

const plannedTargetOf = (device: DevicePlanDevice | undefined): number | undefined => (
  device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined
);

/**
 * `PlanMaterializationStages.observeDiagnostics` short-circuits on a missing
 * recorder, and the diagnostics loop is HALF the cost this change removes — so a
 * builder without one would leave `buildDeviceDiagnosticsObservations` unrun and
 * the assertions below blind to a per-device call re-appearing there.
 */
const buildDiagnosticsRecorder = (): DeviceDiagnosticsRecorder & {
  observed: DeviceDiagnosticsPlanObservation[][];
} => {
  const observed: DeviceDiagnosticsPlanObservation[][] = [];
  return {
    observed,
    observePlanSample: ({ observations }) => { observed.push(observations); },
    recordControlEvent: vi.fn(),
    recordActivationTransition: vi.fn(),
    getUiPayload: vi.fn(),
  } as DeviceDiagnosticsRecorder & { observed: DeviceDiagnosticsPlanObservation[][] };
};

const buildBuilder = (params: {
  priceOptimizationEnabled: boolean;
  withoutMeter?: boolean;
  getCurrentHourPriceLevel: () => PriceLevel;
  deviceIds: string[];
  deviceDiagnostics?: DeviceDiagnosticsRecorder;
  /** Omit to configure every device; `{}` reproduces an unconfigured install. */
  priceOptimizationSettings?: Record<string, {
    enabled: boolean;
    cheapDelta: number;
    expensiveDelta: number;
    surplusWilling: boolean;
    surplusDelta: number;
  }>;
  /** Devices that report they are cooling; every other device heats. */
  coolingDeviceIds?: string[];
}): PlanBuilder => {
  const capacityGuard = createTestCapacityGuard({ homeId: 'main' });
  lastPowerW = (3) * 1000;
  return new PlanBuilder({
    ...planBuilderWiring(),
    capacityGuard: capacityGuard,
    getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, periodMinutes: 60 }),
    prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
      modes: fixtureModeRead({
        Home: Object.fromEntries(params.deviceIds.map((id) => [id, 20])),
      }),
      getPriceOptimizationEnabled: () => params.priceOptimizationEnabled,
      getCurrentHourPriceLevel: params.getCurrentHourPriceLevel,
      getPriceOptimizationSettings: () => params.priceOptimizationSettings ?? Object.fromEntries(
        params.deviceIds.map((id) => [id, {
          enabled: true, cheapDelta: 2, expensiveDelta: -2, surplusWilling: false, surplusDelta: 0,
        }]),
      ),
      getThermalDirection: (deviceId) => (params.coolingDeviceIds?.includes(deviceId) ? 'cooling' : 'heating'),
    }),
    getPriceOptimizationSettings: () => params.priceOptimizationSettings ?? Object.fromEntries(
      params.deviceIds.map((id) => [id, {
        enabled: true, cheapDelta: 2, expensiveDelta: -2, surplusWilling: false, surplusDelta: 0,
      }]),
    ),
    getPowerTracker: params.withoutMeter ? () => { throw new Error('Unexpected meter read'); } : () => withCapacityPace(({ lastTimestamp: Date.now() , lastPowerW }), ({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, periodMinutes: 60 }), 10),
    deviceDiagnostics: params.deviceDiagnostics,
  }, createPlanEngineState());
};

describe('current-hour price level is resolved once per plan build', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T10:30:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets only the selected thermostat target on native price changes without a household reading', async () => {
    let level = PriceLevel.CHEAP;
    const builder = buildBuilder({
      priceOptimizationEnabled: true, getCurrentHourPriceLevel: () => level, deviceIds: ['heater'], withoutMeter: true,
    });
    const heater = buildPlanInputDevice({
      id: 'heater', deviceType: 'temperature', currentTemperature: 19,
      targets: [{ id: 'target_temperature', value: 20, unit: 'C' }],
    });
    const other = buildPlanInputDevice({ id: 'unbooked', controllable: true, currentOn: false, measuredPowerKw: 0 });
    const rebuild = () => withHomeOperatingMode({ mode: 'price_only', generation: 3 },
      () => builder.buildDevicePlanSnapshot([heater, other]));
    const cheap = await rebuild();
    expect(cheap.meta).toEqual({ operatingMode: 'price_only', generation: 3, powerIsMeasured: false });
    const [selected, unbooked] = buildExecutionPlan(cheap).devices;
    if (!selected || !hasTargetCommand(selected.commands)) throw new Error('Expected a cheap-period target');
    expect(selected.commands.target.desired).toBe(22);
    expect(selected.commands).not.toHaveProperty('binary');
    expect(unbooked!.commands).toEqual({ id: other.id, name: other.name, projection: 'decided', commandAuthority: false });
    level = PriceLevel.EXPENSIVE;
    const expensive = await rebuild();
    const commands = buildExecutionPlan(expensive).devices[0]?.commands;
    if (!commands || !hasTargetCommand(commands)) throw new Error('Expected an expensive-period target');
    expect(commands.target.desired).toBe(18);
  });

  it('routes a price-only task setback through the manual-hold command fence', () => {
    const heater = {
      ...temperatureDevice('heater'), deferredHold: 'configured' as const,
    };
    const plan = withHomeOperatingMode({ mode: 'price_only', generation: 3 }, () => buildPriceOnlyPlan(
      [heater],
      {
        ...planBuilderWiring(),
        prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
          getShedBehavior: () => ({ action: 'set_temperature', temperature: 16 }),
        }),
      },
      createPlanEngineState(),
      ({ devices }) => new ChargingInstallationPlan({
        ...buildIdentityDecorationBundle(devices),
        decisionsByDeviceId: new Map([[heater.id, { control: 'idle', forceShed: true, holdCause: 'cheaper_hours' }]]),
      }),
      Date.now(),
    ));

    expect(plan?.devices[0]).toMatchObject({
      nonCapacityHoldShed: true,
      priceOnlyControl: 'task',
      targetCommand: { purpose: 'task_release', desired: 16 },
    });
  });

  it('asks the price service at most once per build, not once per device', async () => {
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);
    const deviceDiagnostics = buildDiagnosticsRecorder();

    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      getCurrentHourPriceLevel,
      deviceIds,
      deviceDiagnostics,
    });
    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    expect(plan.devices).toHaveLength(DEVICE_COUNT);
    // Both per-device loops ran: materialization produced the plan devices, and the
    // diagnostics observation produced one observation each.
    expect(deviceDiagnostics.observed).toEqual([expect.arrayContaining([
      expect.objectContaining({ deviceId: 'heater-0' }),
    ])]);
    expect(deviceDiagnostics.observed[0]).toHaveLength(DEVICE_COUNT);
    expect(getCurrentHourPriceLevel).toHaveBeenCalledTimes(1);
  });

  it('shares the one resolution with the diagnostics loop (desired target carries the delta)', async () => {
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);
    const deviceDiagnostics = buildDiagnosticsRecorder();

    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      getCurrentHourPriceLevel,
      deviceIds,
      deviceDiagnostics,
    });
    await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    // mode 20 + cheapDelta 2, formatted by `buildDiagnosticsObservation` — proves the
    // diagnostics loop read the shared level rather than its own per-device call.
    expect(deviceDiagnostics.observed[0].map((o) => o.demand.desiredStateSummary))
      .toEqual(new Array(DEVICE_COUNT).fill('22.0C'));
    expect(getCurrentHourPriceLevel).toHaveBeenCalledTimes(1);
  });

  it('flips the diagnostics desired target with the planner on a cooling device', async () => {
    // The diagnostics projection and the planner apply the SAME shift. If only
    // the planner flipped, the owner would read a target PELS never wrote.
    const deviceDiagnostics = buildDiagnosticsRecorder();
    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      getCurrentHourPriceLevel: () => PriceLevel.CHEAP,
      deviceIds: ['heater-0'],
      coolingDeviceIds: ['heater-0'],
      deviceDiagnostics,
    });

    const plan = await builder.buildDevicePlanSnapshot([coolingDevice('heater-0')]);

    // mode 20 - cheapDelta 2 = 18: cooling harder while power is cheap.
    expect(plan.devices.map(plannedTargetOf)).toEqual([18]);
    expect(deviceDiagnostics.observed[0].map((o) => o.demand.desiredStateSummary)).toEqual(['18.0C']);
  });

  it('still applies the cheap-hour delta to every configured device', async () => {
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);
    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      getCurrentHourPriceLevel: () => PriceLevel.CHEAP,
      deviceIds,
    });

    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    // mode target 20 + cheapDelta 2 on every device — the single resolution is
    // shared, not spent on the first device.
    expect(plan.devices.map(plannedTargetOf)).toEqual(new Array(DEVICE_COUNT).fill(22));
  });

  it('applies the expensive-hour delta from the same single resolution', async () => {
    const deviceIds = ['heater-0', 'heater-1'];
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.EXPENSIVE);
    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      getCurrentHourPriceLevel,
      deviceIds,
    });

    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    expect(plan.devices.map(plannedTargetOf)).toEqual([18, 18]);
    expect(getCurrentHourPriceLevel).toHaveBeenCalledTimes(1);
  });

  it('makes no price call when the global switch is on but no device is configured', async () => {
    // The default install: `PRICE_OPTIMIZATION_ENABLED` is unset, and the store reads
    // `homey.settings.get(...) !== false`, so the global switch is ON while the
    // per-device map is still empty. Both consumers guard on `config?.enabled`, so
    // this home never spends a price level — resolving one would charge it two full
    // price-series rebuilds on every power-triggered plan rebuild for nothing.
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);

    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      priceOptimizationSettings: {},
      getCurrentHourPriceLevel,
      deviceIds,
      deviceDiagnostics: buildDiagnosticsRecorder(),
    });
    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    expect(getCurrentHourPriceLevel).not.toHaveBeenCalled();
    expect(plan.devices.map(plannedTargetOf)).toEqual(new Array(DEVICE_COUNT).fill(20));
  });

  it('still resolves when only one of many devices is configured', async () => {
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);

    const builder = buildBuilder({
      priceOptimizationEnabled: true,
      priceOptimizationSettings: {
        'heater-7': {
          enabled: true, cheapDelta: 2, expensiveDelta: -2, surplusWilling: false, surplusDelta: 0,
        },
      },
      getCurrentHourPriceLevel,
      deviceIds,
    });
    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    expect(getCurrentHourPriceLevel).toHaveBeenCalledTimes(1);
    // Only the configured device takes the delta; the rest keep the bare mode target.
    expect(plan.devices.filter((d) => d.id === 'heater-7').map(plannedTargetOf)).toEqual([22]);
    expect(plan.devices.filter((d) => d.id !== 'heater-7').map(plannedTargetOf))
      .toEqual(new Array(DEVICE_COUNT - 1).fill(20));
  });

  it('makes no price call at all when price optimization is switched off', async () => {
    const getCurrentHourPriceLevel = vi.fn(() => PriceLevel.CHEAP);
    const deviceIds = Array.from({ length: DEVICE_COUNT }, (_, i) => `heater-${i}`);

    const builder = buildBuilder({
      priceOptimizationEnabled: false,
      getCurrentHourPriceLevel,
      deviceIds,
      deviceDiagnostics: buildDiagnosticsRecorder(),
    });
    const plan = await builder.buildDevicePlanSnapshot(deviceIds.map(temperatureDevice));

    expect(getCurrentHourPriceLevel).not.toHaveBeenCalled();
    // Unmodulated mode target — the master switch is off.
    expect(plan.devices.map(plannedTargetOf)).toEqual(new Array(DEVICE_COUNT).fill(20));
  });
});

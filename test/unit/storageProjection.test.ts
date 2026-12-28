// The storage cluster a home battery projects into planner input
// (`resolveStorageCluster`): a battery PELS can only watch carries its signed
// power alone, so its discharge counts against surplus devices whenever it is
// read and in the Main home. Managed is the plan's managed filter, not this
// projection's.
import { resolveStorageCluster } from '../../lib/planInput/storageProjection';
import type {
  PlanInputProjectionSource,
  ToPlanDeviceInput,
  ToPlanDeviceOptions,
} from '../../lib/planInput/planInputDeviceTypes';
import type { BatteryControlOwner, BatteryLeverRead } from '../../lib/ports/batteryControlOwner';
import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { partialDouble } from '../helpers/partialDouble';

const BATTERY = 'battery-1';

const source = partialDouble<PlanInputProjectionSource>({
  deviceControl: partialDouble<PlanInputProjectionSource['deviceControl']>({ isBatteryPowerLimitEnabled: () => true }),
  getNow: () => new Date(1000),
  readContinuousBatteryPlan: () => ({ status: 'disabled', config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG }),
});

const device = (overrides: Partial<ToPlanDeviceInput> = {}): ToPlanDeviceInput => ({
  id: BATTERY,
  available: true,
  batteryPower: { signedW: -2000, observedAtMs: 1_000 },
  ...overrides,
} as ToPlanDeviceInput);

const options = (
  control: BatteryLeverRead = { kind: 'none' },
  capability: HomeBatteryControlCapability = 'observe_only',
): ToPlanDeviceOptions => ({
  storage: {
    kind: 'battery_control',
    owner: partialDouble<BatteryControlOwner>({ readControl: () => control, readControlCapability: () => capability }),
  },
} as ToPlanDeviceOptions);

describe('resolveStorageCluster for a battery PELS can only watch', () => {
  it('carries the signed power of a battery the owner reads no lever on', () => {
    expect(resolveStorageCluster(source, device(), options()))
      .toEqual({ storage: { reading: 'watched', signedPowerW: -2000 } });
  });

  it('does not project individual readings from overlapping battery views into the plan', () => {
    expect(resolveStorageCluster(source, device(), options({ kind: 'none' }, 'device_only'))).toEqual({});
  });

  it.each([
    ['unavailable', device({ available: false }), options()],
    ['without a power reading', device({ batteryPower: undefined }), options()],
    ['in a meter area', device(), { storage: { kind: 'none' } } as ToPlanDeviceOptions],
  ])('projects nothing for one %s', (_label, input, projection) => {
    expect(resolveStorageCluster(source, input, projection)).toEqual({});
  });
});

describe('continuous battery reserve projection', () => {
  const nowMs = 12 * 60 * 60 * 1000;
  const planSource = partialDouble<PlanInputProjectionSource>({
    deviceControl: partialDouble<PlanInputProjectionSource['deviceControl']>({ isBatteryPowerLimitEnabled: () => true }),
    getNow: () => new Date(nowMs),
    readContinuousBatteryPlan: () => ({
      status: 'waiting', reason: 'prices_unavailable',
      config: { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, enabled: true, priceUnit: 'EUR/kWh' },
    }),
  });
  const control: BatteryLeverRead = {
    kind: 'setpoint', range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    deliveryCeilingW: 2500, chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] }, claimHeld: true,
    handBackDeferred: false, claimEngaged: true, keepAliveFor: () => ({ kind: 'none' }), pacing: { kind: 'unpaced' }, response: { kind: 'delivers_setpoint' }, ownModeBalancesMeter: false, gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' }, admissible: true, sent: { kind: 'none' as const }, verdict: 'responding',
  };

  it('projects native meter following with a separate reserve constraint', () => {
    const cluster = resolveStorageCluster(planSource, device({
      batteryLevel: { percent: 20, observedAtMs: nowMs },
    }), options({
      ...control, ownModeBalancesMeter: true, sent: { kind: 'own_mode', sentAtMs: nowMs },
    }));
    expect(cluster).toMatchObject({
      storage: { ownModeBalancesMeter: true, ownModeDischargeCeilingW: 0, sent: { kind: 'own_mode' } },
    });
  });

  it('projects the battery owner’s disabled power-limit control', () => {
    const disabledSource = {
      ...planSource,
      deviceControl: partialDouble<PlanInputProjectionSource['deviceControl']>({
        isBatteryPowerLimitEnabled: (id) => id !== BATTERY,
      }),
    };
    expect(resolveStorageCluster(disabledSource, device(), options(control)))
      .toMatchObject({ storage: { reading: 'observed', powerLimitControl: false } });
  });

  it('keeps an accepted unchanged charge level usable after hours of waiting', () => {
    const cluster = resolveStorageCluster(planSource, device({
      batteryPower: { signedW: 0, observedAtMs: nowMs },
      batteryLevel: { percent: 60, observedAtMs: 1000 },
    }), options(control));
    expect(cluster).toMatchObject({
      storage: { reading: 'observed', deliveryCeilingW: 2500, canSetDischargePower: true },
    });
  });

  it('keeps the economic ceiling but identifies a battery that cannot set discharge wattage', () => {
    const meterFollowing: BatteryLeverRead = {
      ...control,
      response: { kind: 'follows_meter', reportsSetpoint: () => false },
    };
    const cluster = resolveStorageCluster(planSource, device({
      batteryPower: { signedW: 0, observedAtMs: nowMs },
      batteryLevel: { percent: 60, observedAtMs: nowMs },
    }), options(meterFollowing));
    expect(cluster).toMatchObject({
      storage: { reading: 'observed', deliveryCeilingW: 2500, canSetDischargePower: false },
    });
  });

  it('caps charging by the taper band of the current level', () => {
    const tapered: BatteryLeverRead = {
      ...control,
      chargeCeiling: {
        everyLevelW: 2500, taper: [{ fromPercent: 90, ceilingW: 800 }], planningTaper: [{ fromPercent: 90, ceilingW: 800 }],
      },
    };
    const at = (percent: number) => resolveStorageCluster(planSource, device({
      batteryPower: { signedW: 0, observedAtMs: nowMs },
      batteryLevel: { percent, observedAtMs: nowMs },
    }), options(tapered));
    expect(at(85)).toMatchObject({ storage: { chargeCeilingW: 2500 } });
    expect(at(92)).toMatchObject({ storage: { chargeCeilingW: 800 } });
  });

  it('still authorizes no discharge when no battery level was accepted', () => {
    const cluster = resolveStorageCluster(planSource, device({
      batteryPower: { signedW: 0, observedAtMs: nowMs },
    }), options(control));
    expect(cluster).toMatchObject({ storage: { reading: 'observed', deliveryCeilingW: 0 } });
  });

  describe('with planning off', () => {
    const offSource = { ...planSource, readContinuousBatteryPlan: () => ({
      status: 'disabled' as const, config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG,
    }) };
    const large: BatteryLeverRead = { ...control, deliveryCeilingW: 5000 };
    const at = (batteryLevel?: { percent: number; observedAtMs: number }) => resolveStorageCluster(offSource, device({
      batteryPower: { signedW: 0, observedAtMs: nowMs },
      ...(batteryLevel === undefined ? {} : { batteryLevel }),
    }), options(large));

    it('keeps the full delivery ceiling of a battery larger than the default capacity above the reserve', () => {
      expect(at({ percent: 30, observedAtMs: nowMs })).toMatchObject({ storage: { deliveryCeilingW: 5000 } });
    });

    it('delivers nothing at the reserve', () => {
      expect(at({ percent: 20, observedAtMs: nowMs })).toMatchObject({ storage: { deliveryCeilingW: 0 } });
    });

    it('keeps the delivery ceiling without a battery level', () => {
      expect(at()).toMatchObject({ storage: { deliveryCeilingW: 5000 } });
    });
  });
});

describe('continuous battery selling projection', () => {
  const nowMs = 12 * 60 * 60 * 1000;
  const period = {
    startsAtMs: nowMs - 60_000, durationMs: 3_600_000, batteryPowerKW: -2, energyBeforeKWh: 6, energyAfterKWh: 4,
    gridImportKWh: 0, gridExportKWh: 1.5, importCost: 0, exportRevenue: 1.5, wearCost: 0.06, reason: 'export_energy' as const,
    storesSurplus: false,
  };
  const plan = {
    status: 'planned' as const, periods: [period], importCost: 0, exportRevenue: 1.5, wearCost: 0.06, energyCost: -1.44,
    terminalEnergyValue: 0, objectiveCost: -1.44, terminalEnergyKWh: 4, resolutionKWh: 0.05,
  };
  const base = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, enabled: true, priceUnit: 'EUR/kWh' };
  const plannedSource = (read: ReturnType<PlanInputProjectionSource['readContinuousBatteryPlan']>) => (
    partialDouble<PlanInputProjectionSource>({
      deviceControl: partialDouble<PlanInputProjectionSource['deviceControl']>({ isBatteryPowerLimitEnabled: () => true }),
      getNow: () => new Date(nowMs),
      readContinuousBatteryPlan: () => read,
    })
  );
  const selling = plannedSource({
    status: 'planned', generatedAtMs: nowMs, priceUnit: 'EUR/kWh', unpricedSolarExport: false, plan,
    config: { ...base, exportPolicy: { kind: 'price_export', netExportCeilingKW: 3 } },
    // Another selling battery's owner set 2 kW: the sale carries the stricter ceiling.
    exportDecision: { kind: 'selling', estimatedSavings: 0.4, netExportCeilingKW: 2 },
  });
  const control: BatteryLeverRead = {
    kind: 'setpoint', range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    deliveryCeilingW: 2500, chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] }, claimHeld: true,
    handBackDeferred: false, claimEngaged: true, keepAliveFor: () => ({ kind: 'none' }), pacing: { kind: 'unpaced' }, response: { kind: 'delivers_setpoint' }, ownModeBalancesMeter: false, gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' }, admissible: true, verdict: 'responding', sent: { kind: 'none' },
  };
  const input = device({ batteryPower: { signedW: 0, observedAtMs: nowMs }, batteryLevel: { percent: 60, observedAtMs: nowMs } });

  it('carries the export ceiling the sale was planned within with a selling period', () => {
    const cluster = resolveStorageCluster(selling, input, options(control));
    expect(cluster).toMatchObject({ storage: { continuousPlan: {
      setpointW: -2000, validUntilMs: period.startsAtMs + period.durationMs, reason: 'export_energy', netExportCeilingW: 2000,
    } } });
  });

  it('carries the owner\'s answer to storing unforecast export with a supply period', () => {
    const supply = { ...period, batteryPowerKW: -1, gridExportKWh: 0, exportRevenue: 0, reason: 'supply_house' as const,
      storesSurplus: true };
    const household = plannedSource({
      status: 'planned', generatedAtMs: nowMs, priceUnit: 'EUR/kWh', unpricedSolarExport: true,
      plan: { ...plan, periods: [supply] }, config: { ...base, exportPolicy: { kind: 'household_only' } },
    });
    expect(resolveStorageCluster(household, input, options(control))).toMatchObject({ storage: { continuousPlan: {
      setpointW: -1000, reason: 'supply_house', storesSurplus: true,
    } } });
  });

  it('carries the permission to cover measured import with a hold period', () => {
    const hold = {
      ...period, batteryPowerKW: 0, gridExportKWh: 0, exportRevenue: 0, reason: 'hold_energy' as const,
      deficitDischargeCeilingW: 2000, surplusChargeCeilingW: 500,
    };
    const household = plannedSource({
      status: 'planned', generatedAtMs: nowMs, priceUnit: 'EUR/kWh', unpricedSolarExport: false,
      plan: { ...plan, periods: [hold] }, config: { ...base, exportPolicy: { kind: 'household_only' } },
    });
    expect(resolveStorageCluster(household, input, options(control))).toMatchObject({ storage: { continuousPlan: {
      setpointW: 0, reason: 'hold_energy', deficitDischargeCeilingW: 2000, surplusChargeCeilingW: 500,
    } } });
  });

  it('refuses a selling period on a household-only plan rather than quietly supplying the house', () => {
    const contradictory = plannedSource({
      status: 'planned', generatedAtMs: nowMs, priceUnit: 'EUR/kWh', unpricedSolarExport: false, plan,
      config: { ...base, exportPolicy: { kind: 'household_only' } },
    });
    expect(() => resolveStorageCluster(contradictory, input, options(control))).toThrow('Only a selling battery plan can sell');
  });
});

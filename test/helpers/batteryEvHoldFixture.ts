import type { PlannedContinuousBatteryRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ResolveEvBatteryStrategy } from '../../packages/planner-types/src/deferredDecoration';
import type { ContinuousStoragePlan } from '../../packages/planner-types/src/planInputDevice';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { buildPlanInputDevice } from '../utils/planTestUtils';

export const scheduledBatteryRead = (optIn: boolean): PlannedContinuousBatteryRead => ({
  status: 'planned', generatedAtMs: 0, priceUnit: 'EUR/kWh', unpricedSolarExport: false,
  config: {
    ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG,
    enabled: true, exportPolicy: { kind: 'household_only' },
    ...(optIn ? { holdDischargeDuringEvCharging: true } : {}),
  },
  plan: {
    status: 'planned', periods: [], importCost: 0, exportRevenue: 0, wearCost: 0, energyCost: 0,
    terminalEnergyValue: 0, objectiveCost: 0, terminalEnergyKWh: 0, resolutionKWh: 0.1,
  },
});

export const scheduledBattery = (id: string, continuousPlan: ContinuousStoragePlan) => ({
  ...buildPlanInputDevice({ id, isBatteryOrSolar: true, binaryControllable: false, currentDrawKw: 0 }),
  storage: {
    reading: 'observed' as const, continuousPlan, signedPowerW: -2000, observedAtMs: 0,
    range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    handBackDeferred: false, claimHeld: true, admissible: true, verdict: 'unverified' as const,
    deliveryCeilingW: 2500, chargeCeilingW: 2500, ownModeGridCharge: { kind: 'observed' as const },
    powerLimitControl: true,
  },
});

/** A home with no battery EV strategy: the plan input passes through and no battery stops for EV charging. */
export const noBatteryEvStrategy: ResolveEvBatteryStrategy = (devices) => ({ devices, dischargeStopsForEv: new Set() });

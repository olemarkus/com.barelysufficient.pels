import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';

/**
 * A battery's continuous plan as a report states it: its configuration, whether
 * it is planned or what it waits for, and the period in force at capture. The
 * whole horizon stays out: it runs to days of periods, and the period in force
 * is what PELS is doing with the battery now.
 */
export type BatteryPlanReport = {
  status: ContinuousBatteryPlanRead['status'];
  config: ContinuousBatteryPlanRead['config'];
  reason?: string;
  exportUnsupported?: true;
  generatedAtMs?: number;
  unpricedSolarExport?: boolean;
  periodCount?: number;
  currentPeriod?: {
    startsAtMs: number;
    durationMs: number;
    batteryPowerKW: number;
    reason: string;
    storesSurplus: boolean;
    plannedHouseholdDemandKWh?: number;
    storedEnergyValue?: { additionalPerKWh?: number; retainedPerKWh?: number };
    deficitDischargeCeilingW?: number;
    surplusChargeCeilingW?: number;
  };
};

export function reportBatteryPlan(read: ContinuousBatteryPlanRead, capturedAtMs: number): BatteryPlanReport {
  const base = {
    status: read.status,
    config: read.config,
    ...(read.exportUnsupported === true ? { exportUnsupported: true as const } : {}),
  };
  if (read.status === 'price_only') return { ...base, reason: read.schedule.state };
  if (read.status === 'disabled') return base;
  if (read.status === 'waiting') return { ...base, reason: read.reason };
  const { periods } = read.plan;
  const current = periods.find((period) => (
    period.startsAtMs <= capturedAtMs && capturedAtMs < period.startsAtMs + period.durationMs
  )) ?? periods[0];
  return {
    ...base,
    generatedAtMs: read.generatedAtMs,
    unpricedSolarExport: read.unpricedSolarExport,
    periodCount: periods.length,
    ...(current === undefined ? {} : {
      currentPeriod: {
        startsAtMs: current.startsAtMs,
        durationMs: current.durationMs,
        batteryPowerKW: current.batteryPowerKW,
        reason: current.reason,
        storesSurplus: current.storesSurplus,
        ...(current.plannedHouseholdDemandKWh === undefined ? {} : {
          plannedHouseholdDemandKWh: current.plannedHouseholdDemandKWh,
        }),
        ...(current.storedEnergyValue === undefined ? {} : { storedEnergyValue: current.storedEnergyValue }),
        ...(current.deficitDischargeCeilingW === undefined ? {} : {
          deficitDischargeCeilingW: current.deficitDischargeCeilingW,
        }),
        ...(current.surplusChargeCeilingW === undefined ? {} : {
          surplusChargeCeilingW: current.surplusChargeCeilingW,
        }),
      },
    }),
  };
}

import type { BatteryEnergyPlan, BatteryPriceExportPolicy } from '../../packages/contracts/src/batteryPlan';
import type {
  ContinuousBatteryPlanConfig,
  ContinuousBatteryPlanConfigs,
  ContinuousBatteryPlanRead,
  PlannedContinuousBatteryRead,
} from '../../packages/contracts/src/continuousBatteryPlan';
import {
  DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG,
} from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { getDebugEmitter, getLogger } from '../logging/logger';
import type { ContinuousBatteryHorizonRead, ContinuousBatteryPlanSource } from '../ports/continuousBatteryPlan';
import type { SettingsPort } from '../ports/homeyRuntime';
import { batteryScheduleAuthority, readContinuousBatteryPlanConfigs } from './continuousBatteryPlanSettings';
import {
  estimateActiveValueTransitions, planBatteryEnergy, priceActiveBatteryPeriod,
} from './planning/planBatteryEnergy';
import { ENERGY_EPSILON_KWH, periodNetDemandKWh } from './planning/batteryEnergyFlow';
import { BatteryExportShadow } from './batteryExportShadow';
import { FleetExportTerms, selectBatteryExportPlan, type BatteryExportSelection } from './batteryExportSelection';

type SettingsRead = { kind: 'resolved'; configs: ContinuousBatteryPlanConfigs } | { kind: 'unavailable' };
type HouseholdPlan = Extract<BatteryEnergyPlan, { status: 'planned' }>;
type ExportMemo = { key: string; atMs: number; validUntilMs: number; selection: BatteryExportSelection };
type HorizonRead = ContinuousBatteryHorizonRead;
type ReadyHorizon = Extract<HorizonRead, { kind: 'ready' }>;
type ConfiguredBattery = { deviceId: string; config: ContinuousBatteryPlanConfig; exportUnsupported: boolean };
type FleetBattery = ConfiguredBattery & { input: ReadyHorizon };
/**
 * A waiting battery keeps its export policy in the inputs: its limit still
 * counts toward the fleet's shared one while the control can sell or is unresolved.
 */
type BatteryInputs = { deviceId: string; exportUnsupported: boolean } & (
  | { inputs: PlanInputs }
  | { waiting: string; policy: string }
);
/**
 * Every enabled battery's read, made together and kept together: a battery
 * plans on what the ones before it left, so no read outlives the fleet's.
 */
type FleetMemo = {
  inputs: readonly BatteryInputs[];
  atMs: number;
  validUntilMs: number;
  reads: ReadonlyMap<string, ContinuousBatteryPlanRead>;
};
/**
 * How far a battery's stored energy may stray from where its plan expected it,
 * as a share of usable capacity, before the fleet plans again. Above the
 * whole-percent steps most batteries report their level in.
 */
const ENERGY_TRACK_FRACTION = 0.02;
/** Extra suffix work shared by all ready batteries in one rebuild. */
const MAX_ACTIVE_VALUE_TRANSITIONS = 6_000_000;
const emitDebug = getDebugEmitter('battery', 'price');

/** What the battery page shows of a read: its status and, while waiting, why; and what selling decided. */
type ReadStanding = { status: ContinuousBatteryPlanRead['status']; reason: string | null; selling: string | null };

const sellingOf = (read: ContinuousBatteryPlanRead): string | null => {
  if (read.status !== 'planned' || !('exportDecision' in read)) return null;
  const { exportDecision } = read;
  return exportDecision.kind === 'waiting' ? `waiting:${exportDecision.reason}` : exportDecision.kind;
};

const standingOf = (read: ContinuousBatteryPlanRead): ReadStanding => (
  { status: read.status, reason: read.status === 'waiting' ? read.reason : null, selling: sellingOf(read) }
);
/**
 * Live device draw and the charge room it leaves move on nearly every meter
 * reading. A plan stays valid while they move less than this from the inputs it
 * was made from; the live storage rules cap each command by measured headroom
 * in between. Without it every reading replanned the whole horizon.
 */
const LIVE_POWER_TOLERANCE_KW = 0.25;
/**
 * The inputs a plan was made from: exact economics and background forecast,
 * stored energy for its trajectory check, and the live power rates it tolerates.
 */
type PlanInputs = {
  exact: string;
  capacityKWh: number;
  storedEnergyKWh: number;
  livePowerKW: number[];
};

const toKW = (energyKWh: number, durationMs: number): number => energyKWh * 3_600_000 / durationMs;

/** Passage through a partial period alone does not change its economic inputs.
 * Preserve power rates and end boundaries, so a plan lasts until the end of its
 * first period. Any forecast, task, price or reserve change invalidates it;
 * live power within its tolerance does not. The background forecast changes
 * only when an hour closes (`BatteryDemandForecaster`), so it compares exactly.
 * Stored energy is compared with the plan's own trajectory (`energyOnTrack`). */
const planInputs = (input: ReadyHorizon, config: ContinuousBatteryPlanConfig): PlanInputs => {
  const { battery, periods } = input.horizon;
  const { maxChargeKW, storedEnergyKWh, ...exactBattery } = battery;
  return {
    capacityKWh: battery.capacityKWh,
    storedEnergyKWh,
    exact: JSON.stringify({
      exportPolicy: config.exportPolicy,
      holdDischargeDuringEvCharging: config.holdDischargeDuringEvCharging,
      priceUnit: input.priceUnit,
      exportPricing: input.exportPricing,
      battery: exactBattery,
      capacityScheduleFingerprint: input.horizon.capacityScheduleFingerprint,
      // Whether the fleet plans on the higher forecast changes the solve itself.
      backgroundForecastRoom: hasBackgroundForecastRoom(input),
      periods: periods.map(period => ({
        endMs: period.startsAtMs + period.durationMs,
        importPrice: period.importPrice,
        exportPrice: period.exportPrice,
        // Rounded: a rate rebuilt from a shrinking partial period's energy
        // differs in its last bits.
        solarKW: Number(toKW(period.solarKWh, period.durationMs).toFixed(8)),
        backgroundKW: Number(toKW(period.householdDemandKWh, period.durationMs).toFixed(8)),
        backgroundUpsideKW: Number(toKW(period.extraBackgroundDemandKWh ?? 0, period.durationMs).toFixed(8)),
      })),
    }),
    livePowerKW: [maxChargeKW, ...periods.flatMap(period => [
      toKW(period.otherManagedDemandKWh, period.durationMs), period.gridImportLimitKW, period.maxChargeKW,
    ])],
  };
};

/**
 * The exact economics an export decision rests on: the owner's policy, the price
 * unit and quote coverage, the battery's economics, and each period's end and
 * prices. Period ends move with smart-task reservation boundaries. The charge
 * level, live device draw and power limits are not in it: they move on nearly
 * every reading, and the storage lane bounds each command by measurement.
 */
const exportEconomicsKey = (input: ReadyHorizon, policy: BatteryPriceExportPolicy): string => {
  const direction = (kWh: number): number => (Math.abs(kWh) <= ENERGY_EPSILON_KWH ? 0 : Math.sign(kWh));
  const {
    capacityKWh, minimumEnergyKWh, roundTripEfficiency, wearCostPerKWh, terminalValuePerKWh,
  } = input.horizon.battery;
  return JSON.stringify({
    policy,
    capacityScheduleFingerprint: input.horizon.capacityScheduleFingerprint,
    priceUnit: input.priceUnit,
    exportPricing: input.exportPricing,
    battery: { capacityKWh, minimumEnergyKWh, roundTripEfficiency, wearCostPerKWh, terminalValuePerKWh },
    // Which way the batteries planned before this one move in each period
    // bounds which way this one may: a sale decided against other directions
    // is decided again.
    periods: input.horizon.periods.map(period => [
      period.startsAtMs + period.durationMs, period.importPrice, period.exportPrice, direction(period.otherStorageKWh),
    ]),
  });
};

/**
 * Whether stored energy is where the battery's plan put it by now: on the
 * straight line through its first period. A battery following its plan needs
 * no new one; one that strays (the storage lane capped it, the house differed)
 * does. A battery without a plan must hold the energy it was read with.
 */
const energyOnTrack = (
  made: PlanInputs, current: PlanInputs, read: ContinuousBatteryPlanRead | undefined, nowMs: number,
): boolean => {
  const first = read?.status === 'planned' ? read.plan.periods[0] : undefined;
  if (read?.status !== 'planned' || first === undefined) return made.storedEnergyKWh === current.storedEnergyKWh;
  const elapsed = Math.min(1, Math.max(0, (nowMs - first.startsAtMs) / first.durationMs));
  const expectedKWh = first.energyBeforeKWh + (first.energyAfterKWh - first.energyBeforeKWh) * elapsed;
  const toleranceKWh = Math.max(ENERGY_TRACK_FRACTION * current.capacityKWh, 2 * read.plan.resolutionKWh);
  return Math.abs(current.storedEnergyKWh - expectedKWh) <= toleranceKWh;
};

const sameInputs = (
  made: readonly BatteryInputs[],
  current: readonly BatteryInputs[],
  reads: ReadonlyMap<string, ContinuousBatteryPlanRead>,
  nowMs: number,
): boolean => (
  made.length === current.length && made.every((battery, index) => {
    const now = current[index];
    if (now === undefined || now.deviceId !== battery.deviceId || now.exportUnsupported !== battery.exportUnsupported) {
      return false;
    }
    if ('waiting' in battery || 'waiting' in now) {
      return 'waiting' in battery && 'waiting' in now && battery.waiting === now.waiting
        && battery.policy === now.policy;
    }
    return withinTolerance(battery.inputs, now.inputs)
      && energyOnTrack(battery.inputs, now.inputs, reads.get(battery.deviceId), nowMs);
  })
);

/**
 * A battery's horizon after the batteries planned before it: their energy is
 * part of its demand and sets each period's direction, their charge takes
 * from its charging room, and the batteries after it may cover import it
 * leaves above the limit.
 */
const followingHorizon = (
  input: ReadyHorizon,
  otherStorageKWh: readonly number[],
  otherChargeKW: readonly number[],
  laterSupplyKW: number,
): ReadyHorizon => {
  const [first, ...rest] = input.horizon.periods.map((period, index) => ({
    ...period,
    otherStorageKWh: otherStorageKWh[index] ?? 0,
    maxChargeKW: Math.max(0, period.maxChargeKW - (otherChargeKW[index] ?? 0)),
    laterSupplyKW,
  }));
  if (first === undefined) throw new Error('A ready battery horizon has periods');
  return { ...input, horizon: { ...input.horizon, periods: [first, ...rest] } };
};

function withHigherForecast(input: ReadyHorizon): ReadyHorizon {
  const { periods } = input.horizon;
  if (!periods.some(period => period.extraBackgroundDemandKWh !== undefined)) return input;
  const higher = (period: (typeof periods)[number]) => {
    if (period.extraBackgroundDemandKWh === undefined) return period;
    const importLimitKWh = period.gridImportLimitKW * period.durationMs / 3_600_000;
    const extra = Math.min(period.extraBackgroundDemandKWh, Math.max(0, importLimitKWh - periodNetDemandKWh(period)));
    return {
      ...period,
      householdDemandKWh: period.householdDemandKWh + extra,
      maxChargeKW: Math.max(0, period.maxChargeKW - toKW(extra, period.durationMs)),
    };
  };
  const [first, ...rest] = periods;
  return { ...input, horizon: { ...input.horizon, periods: [higher(first), ...rest.map(higher)] } };
}

/** Use one forecast for the fleet. If the mean already needs battery energy
 * to meet a hard limit in any period, leave its charging room to that job.
 * Otherwise the margin fits under the import limit and holding stays feasible. */
function hasBackgroundForecastRoom(input: ReadyHorizon): boolean {
  return input.horizon.periods.every(period => (
    periodNetDemandKWh(period) <= period.gridImportLimitKW * period.durationMs / 3_600_000 + ENERGY_EPSILON_KWH
  ));
}

const allWithin = (made: readonly number[], current: readonly number[], toleranceKW: number): boolean => (
  made.length === current.length && made.every((kw, index) => {
    const now = current[index];
    return now !== undefined && Math.abs(kw - now) < toleranceKW;
  })
);

const withinTolerance = (made: PlanInputs, current: PlanInputs): boolean => (
  made.exact === current.exact
  && allWithin(made.livePowerKW, current.livePowerKW, LIVE_POWER_TOLERANCE_KW)
);

/**
 * Continuous-plan configuration, economic planning and bounded memo belong to
 * this battery owner. Every enabled battery plans together, in the owner's
 * priority order: each on what the batteries before it left.
 */
export class ContinuousBatteryPlanService {
  private lastSettings: SettingsRead = { kind: 'unavailable' };
  private fleet: FleetMemo | undefined;
  private readonly standings = new Map<string, ReadStanding>();
  private readonly exportShadow = new BatteryExportShadow();
  private readonly exportMemos = new Map<string, ExportMemo>();

  constructor(private readonly settings: SettingsPort, private readonly source: ContinuousBatteryPlanSource) {}

  private readSettings(): SettingsRead {
    const configs = readContinuousBatteryPlanConfigs(this.settings);
    return configs === null ? { kind: 'unavailable' } : { kind: 'resolved', configs };
  }

  private acceptedSettings(): SettingsRead {
    const next = this.readSettings();
    if (next.kind === 'resolved') {
      this.lastSettings = next;
      for (const id of this.exportMemos.keys()) if (!next.configs[id]?.enabled) this.exportMemos.delete(id);
    }
    return this.lastSettings;
  }

  /** An accepted enabled plan starts sampling; failed reads retain the last accepted configuration. */
  hasEnabledPlan(): boolean {
    const accepted = this.acceptedSettings();
    return accepted.kind === 'resolved' && Object.values(accepted.configs).some(config => config.enabled);
  }

  /**
   * The battery plan read for one battery. A change of its status or waiting
   * reason, which otherwise reaches only the battery page, is logged once.
   */
  read(deviceId: string): ContinuousBatteryPlanRead {
    const read = this.resolveRead(deviceId);
    this.logStandingChange(deviceId, read);
    return read;
  }
  private logStandingChange(deviceId: string, read: ContinuousBatteryPlanRead): void {
    const next = standingOf(read);
    const previous = this.standings.get(deviceId);
    const statusChanged = previous?.status !== next.status || previous.reason !== next.reason;
    const sellingChanged = (previous?.selling ?? null) !== next.selling;
    if (!statusChanged && !sellingChanged) return;
    this.standings.set(deviceId, next);
    if (statusChanged) {
      emitDebug({
        event: 'battery_plan_status_changed',
        deviceId,
        status: next.status,
        reason: next.reason,
        previousStatus: previous?.status ?? null,
        previousReason: previous?.reason ?? null,
      });
    }
    if (read.status === 'planned' && sellingChanged) this.logSellingChange(deviceId, read);
  }

  /**
   * The selling decision and its planned export periods, once per change, for
   * the activity log; `household_only` when the owner turned selling off.
   */
  private logSellingChange(deviceId: string, read: PlannedContinuousBatteryRead): void {
    const exportPeriods = read.plan.periods.filter(period => period.reason === 'export_energy');
    const decision = 'exportDecision' in read ? read.exportDecision : null;
    getLogger('battery').info({
      event: 'battery_export_decision_changed',
      deviceId,
      decision: decision?.kind ?? 'household_only',
      waitingReason: decision?.kind === 'waiting' ? decision.reason : null,
      estimatedSavings: decision?.kind === 'selling' ? decision.estimatedSavings : null,
      priceUnit: read.priceUnit,
      exportPeriodCount: exportPeriods.length,
      firstExportStartsAtMs: exportPeriods[0]?.startsAtMs ?? null,
    });
  }

  private resolveRead(deviceId: string): ContinuousBatteryPlanRead {
    const accepted = this.acceptedSettings();
    if (accepted.kind === 'unavailable') {
      return {
        status: 'waiting', config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, reason: 'settings_unavailable',
        ...this.exportSupportFields(deviceId),
      };
    }
    const storedConfig = Object.hasOwn(accepted.configs, deviceId)
      ? accepted.configs[deviceId]
      : undefined;
    const config = storedConfig ?? DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG;
    const nowMs = this.source.getNowMs();
    const schedule = this.source.readPriceOnly?.(deviceId, config, nowMs);
    if (schedule) return { status: 'price_only', config, schedule, authority: batteryScheduleAuthority(config) };
    if (!config.enabled) return { status: 'disabled', config, ...this.exportSupportFields(deviceId) };
    const read = this.fleetReads(accepted.configs, nowMs).get(deviceId);
    if (read === undefined) throw new Error('Every enabled battery has a fleet read');
    return read;
  }

  private exportSupportFields(deviceId: string): { exportUnsupported?: true } {
    return this.source.isStoredEnergyExportUnsupported(deviceId) ? { exportUnsupported: true } : {};
  }

  /**
   * Every enabled battery's read. Every consumed input participates: period
   * boundaries, prices and forecasts must match exactly, live power inputs may
   * move within their tolerance, and stored energy must follow the plan's
   * trajectory. Storage rules cap each command by live headroom. One fleet
   * entry, kept until its first period ends.
   */
  private fleetReads(
    configs: ContinuousBatteryPlanConfigs, nowMs: number,
  ): ReadonlyMap<string, ContinuousBatteryPlanRead> {
    const enabledIds = Object.keys(configs).filter(id => configs[id]?.enabled === true);
    const order = this.source.orderByPriority(enabledIds);
    const batteries = order.map((deviceId): ConfiguredBattery => {
      const config = configs[deviceId];
      if (config === undefined) throw new Error('An ordered battery has a config');
      return { deviceId, config, exportUnsupported: this.source.isStoredEnergyExportUnsupported(deviceId) };
    });
    const horizons = this.source.readHorizons(nowMs, batteries);
    const inputs: BatteryInputs[] = batteries.map(({ deviceId, config, exportUnsupported }) => {
      const horizon = horizons.get(deviceId);
      if (horizon === undefined) throw new Error('Every enabled battery has a horizon read');
      return horizon.kind === 'waiting'
        ? { deviceId, exportUnsupported, waiting: horizon.reason,
          policy: JSON.stringify([config.exportPolicy, config.holdDischargeDuringEvCharging]) }
        : { deviceId, exportUnsupported, inputs: planInputs(horizon, config) };
    });
    const previous = this.fleet;
    if (previous !== undefined && nowMs >= previous.atMs && nowMs < previous.validUntilMs
      && sameInputs(previous.inputs, inputs, previous.reads, nowMs)) {
      return previous.reads;
    }
    const reads = this.planFleet(batteries, horizons, nowMs);
    const firstReady = [...horizons.values()].find(horizon => horizon.kind === 'ready');
    this.fleet = {
      inputs, atMs: nowMs, reads,
      validUntilMs: firstReady?.kind === 'ready'
        ? firstReady.horizon.periods[0].startsAtMs + firstReady.horizon.periods[0].durationMs
        : nowMs,
    };
    return reads;
  }

  /**
   * Plan the ready batteries one after another. Each plans with its own
   * economics against the house the earlier ones left, and the ones after it
   * may cover import it cannot; the last plans against the limit alone, as a
   * single battery does. A later battery that cannot cover all the earlier
   * ones left covers what it can: the rest stays on the grid, where power-limit
   * control handles it, rather than leaving that battery unplanned.
   */
  private planFleet(
    batteries: readonly ConfiguredBattery[],
    horizons: ReadonlyMap<string, HorizonRead>,
    nowMs: number,
  ): ReadonlyMap<string, ContinuousBatteryPlanRead> {
    const reads = new Map<string, ContinuousBatteryPlanRead>();
    const ready = batteries.flatMap((battery): FleetBattery[] => {
      const { deviceId, config, exportUnsupported } = battery;
      const horizon = horizons.get(deviceId);
      if (horizon?.kind === 'ready') return [{ ...battery, input: horizon }];
      if (horizon?.kind === 'waiting') reads.set(deviceId, {
        status: 'waiting', config, reason: horizon.reason, ...(exportUnsupported ? { exportUnsupported: true } : {}),
      });
      return [];
    });
    const supplyKW = (fleet: readonly FleetBattery[]): number => (
      fleet.reduce((total, battery) => total + battery.input.horizon.battery.maxDischargeKW, 0)
    );
    // The most import any battery may have left above the limit for others.
    const deferrableKW = supplyKW(ready.slice(1));
    // A waiting battery that could sell still holds its ceiling at the Main meter.
    const ceilings = batteries.flatMap(({ config, exportUnsupported }) => (
      !exportUnsupported && config.exportPolicy.kind === 'price_export' ? [config.exportPolicy.netExportCeilingKW] : []
    ));
    const exportTerms = new FleetExportTerms(ceilings.length === 0 ? 0 : Math.min(...ceilings));
    let remainingValueWork = MAX_ACTIVE_VALUE_TRANSITIONS;
    const takeValueWork = (input: ReadyHorizon): boolean => {
      const work = estimateActiveValueTransitions(input.horizon);
      if (work > remainingValueWork) return false;
      remainingValueWork -= work;
      return true;
    };
    const periodCount = ready[0]?.input.horizon.periods.length ?? 0;
    const otherStorageKWh = new Array<number>(periodCount).fill(0);
    const otherChargeKW = new Array<number>(periodCount).fill(0);
    const higherForecast = ready.every(({ input }) => hasBackgroundForecastRoom(input));
    ready.forEach((battery, index) => {
      const { deviceId, config, exportUnsupported } = battery;
      const input = higherForecast ? withHigherForecast(battery.input) : battery.input;
      let following = followingHorizon(input, otherStorageKWh, otherChargeKW, supplyKW(ready.slice(index + 1)));
      let household = planBatteryEnergy(following.horizon);
      if (household.status !== 'planned' && index > 0) {
        following = followingHorizon(input, otherStorageKWh, otherChargeKW, deferrableKW);
        household = planBatteryEnergy(following.horizon);
      }
      if (household.status !== 'planned') {
        reads.set(deviceId, {
          status: 'waiting', config, reason: 'horizon_infeasible',
          ...(exportUnsupported ? { exportUnsupported: true } : {}),
        });
        return;
      }
      const read = this.plannedRead({ ...battery, input: following }, household, nowMs, exportTerms);
      const reason = read.plan.periods[0]?.reason;
      const selling = 'exportDecision' in read && read.exportDecision.kind === 'selling';
      const plan = !selling && (reason === 'hold_energy' || reason === 'supply_house') && takeValueWork(following)
        ? priceActiveBatteryPeriod(following.horizon, read.plan) : read.plan;
      reads.set(deviceId, plan === read.plan ? read : { ...read, plan });
      read.plan.periods.forEach((period, periodIndex) => {
        const energyKWh = period.batteryPowerKW * period.durationMs / 3_600_000;
        otherStorageKWh[periodIndex] = (otherStorageKWh[periodIndex] ?? 0) + energyKWh;
        otherChargeKW[periodIndex] = (otherChargeKW[periodIndex] ?? 0) + Math.max(0, period.batteryPowerKW);
      });
    });
    return reads;
  }

  /**
   * The executable plan. Household-only planning never sells; its diagnostic
   * shadow only logs, and never replaces the household plan. An owner who
   * authorized selling gets the complete-plan comparison instead.
   */
  private plannedRead(
    { deviceId, input, config, exportUnsupported }: FleetBattery,
    household: HouseholdPlan,
    nowMs: number,
    exportTerms: FleetExportTerms,
  ): PlannedContinuousBatteryRead {
    const common = {
      status: 'planned' as const, generatedAtMs: nowMs, priceUnit: input.priceUnit,
      unpricedSolarExport: input.exportPricing === 'unpriced_solar',
    };
    if (exportUnsupported) {
      this.exportMemos.delete(deviceId);
      return { ...common, config, plan: household, exportUnsupported: true };
    }
    const policy = config.exportPolicy;
    if (policy.kind === 'household_only') {
      this.exportMemos.delete(deviceId);
      this.exportShadow.observe(deviceId, input, household, nowMs);
      return { ...common, config: { ...config, exportPolicy: policy }, plan: household };
    }
    const selection = this.selectExport(deviceId, input, household, nowMs, exportTerms);
    return {
      ...common, config: { ...config, exportPolicy: policy }, plan: selection.plan, exportDecision: selection.decision,
    };
  }

  /**
   * The export decision, kept for the rest of its first period while the
   * horizon's economics stay exactly as they were (`exportEconomicsKey`). The
   * comparison is a second full solve; live device draw and the battery's own
   * charge level move on nearly every meter reading, and re-deciding on that
   * churn would both cost a solve per memo miss and flip a sale on and off near
   * the comparison's tolerance. A kept sale keeps its plan; a kept household
   * decision uses the household plan just solved.
   */
  private selectExport(
    deviceId: string,
    input: ReadyHorizon,
    household: HouseholdPlan,
    nowMs: number,
    exportTerms: FleetExportTerms,
  ): BatteryExportSelection {
    const key = exportEconomicsKey(input, exportTerms.policy);
    const kept = this.exportMemos.get(deviceId);
    if (kept !== undefined && kept.key === key && nowMs >= kept.atMs && nowMs < kept.validUntilMs) {
      return kept.selection.decision.kind === 'selling'
        ? kept.selection
        : { plan: household, decision: kept.selection.decision };
    }
    const selection = selectBatteryExportPlan(input, household, exportTerms);
    // A wait for the shared work bound depends on what the other batteries
    // spent this plan: it is decided again next plan, not kept.
    if (selection.decision.kind === 'waiting' && selection.decision.reason === 'evaluation_budget_exceeded') {
      this.exportMemos.delete(deviceId);
      return selection;
    }
    const first = input.horizon.periods[0];
    this.exportMemos.set(deviceId, { key, atMs: nowMs, validUntilMs: first.startsAtMs + first.durationMs, selection });
    return selection;
  }
}

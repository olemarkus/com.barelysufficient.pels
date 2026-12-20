import { planPriceOnlyBattery } from './priceOnlyBatterySchedule';
import type { BatteryEnergyPeriod } from '../../packages/contracts/src/batteryPlan';
import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { TaskAdmissionReservation } from '../ports/taskReservations';
import type { ManagedLoadForecastSource, ManagedSpanLoad, SurplusTaker } from '../ports/managedLoadForecast';
import type { PriceTimeline, PriceTimelinePeriod, PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import type { BatteryControlOwner } from '../ports/batteryControlOwner';
import { resolveBatterySolarScope, type BatterySolarScopeSource } from './batterySolarScope';
import type {
  ContinuousBatteryEnergyHorizon, ContinuousBatteryExportPricing, ContinuousBatteryHorizonRead,
  ContinuousBatteryPlanSource,
} from '../ports/continuousBatteryPlan';
import { reservationPowerKW } from './batteryTaskReservations';
import type { BatteryBackgroundForecast } from './batteryDemandForecast';
import type { PlanningCeilingSchedule } from '../ports/planningCeilingSchedule';

const HOUR_MS = 60 * 60 * 1000;

/** One home's owner reads; the projection joins them, battery owns the resulting economic choice. */
export type ContinuousBatteryHorizonSources = {
  priceOnly?: {
    generation(): number | null;
    timeZone(): string;
  };
  getNowMs(): number;
  /** Main-home members resolved by the membership owner; includes no meter-area devices. */
  getDevices(): readonly DeviceSurfaces[];
  getControl(): BatteryControlOwner;
  isBatteryPowerLimitEnabled(deviceId: string): boolean;
  /** The home's planned devices in the owner's order (`HomeModeCatalog.getPrioritiesForDevices`). */
  getPrioritiesForDevices(deviceIds: readonly string[]): { getPriority(deviceId: string): number };
  getPriceTimeline(): PriceTimelineRead;
  getPlanningCeiling(nowMs: number): PlanningCeilingSchedule;
  /**
   * The managed demand of non-storage, non-generation devices, Smart task
   * bookings included, and the import room those bookings hold (admission).
   */
  managedLoad: ManagedLoadForecastSource;
  solarScope: BatterySolarScopeSource;
  /** The selected solar forecast source's hourly generation. */
  getSolarForecast(): { forecast(hourStarts: readonly number[]): readonly { generationKwh: number }[] };
  getBackgroundForecast(hourStartMs: number): BatteryBackgroundForecast | undefined;
};

export function createContinuousBatteryPlanSource(
  sources: ContinuousBatteryHorizonSources,
): ContinuousBatteryPlanSource {
  return {
    getNowMs: () => sources.getNowMs(),
    readPriceOnly: (deviceId, config, nowMs) => planPriceOnlyBattery(sources, deviceId, config, nowMs),
    isStoredEnergyExportUnsupported: (deviceId) => sources.getControl().isStoredEnergyExportUnsupported(deviceId),
    // The mode catalog's order has unique ranks, so it needs no tiebreak.
    orderByPriority: (deviceIds) => {
      const priorities = sources.getPrioritiesForDevices(deviceIds);
      return [...deviceIds].sort((left, right) => priorities.getPriority(left) - priorities.getPriority(right));
    },
    readHorizons: (nowMs, batteries) => readHorizons(sources, nowMs, batteries),
  };
}

type ReadyBattery = {
  deviceId: string;
  config: ContinuousBatteryPlanConfig;
  control: Extract<ReturnType<BatteryControlOwner['readControl']>, { kind: 'setpoint' }>;
  levelPercent: number;
};

/**
 * Every enabled battery's horizon from one set of reads at one instant, so all
 * of them share the same periods: the house's demand, solar, prices and limits.
 * A battery that cannot plan waits on its own; the others still plan.
 */
function readHorizons(
  sources: ContinuousBatteryHorizonSources,
  nowMs: number,
  batteries: readonly { deviceId: string; config: ContinuousBatteryPlanConfig }[],
): ReadonlyMap<string, ContinuousBatteryHorizonRead> {
  const devices = sources.getDevices();
  const reads = new Map<string, ContinuousBatteryHorizonRead>();
  const ready = batteries.flatMap(({ deviceId, config }): ReadyBattery[] => {
    const battery = readBattery(sources, devices, deviceId, config);
    if (!('kind' in battery)) return [battery];
    reads.set(deviceId, battery);
    return [];
  });
  if (ready.length === 0) return reads;
  const prices = sources.getPriceTimeline();
  if (prices.state !== 'ready') {
    for (const { deviceId } of ready) reads.set(deviceId, { kind: 'waiting', reason: 'prices_unavailable' });
    return reads;
  }
  // Without a power limit the import ceiling is what every battery charging at
  // once could draw, so no battery's charge is cut by another's.
  const fleetChargeKW = ready.reduce((total, battery) => total + battery.control.chargeCeiling.everyLevelW / 1000, 0);
  const batteryIds = ready.map(({ deviceId }) => deviceId);
  const periodRead = buildEnergyPeriods(sources, prices, devices, fleetChargeKW, nowMs, batteryIds);
  for (const battery of ready) {
    if (prices.priceUnit.trim().toLowerCase() !== battery.config.priceUnit.trim().toLowerCase()) {
      reads.set(battery.deviceId, { kind: 'waiting', reason: 'price_unit_changed' });
    } else if (periodRead.kind === 'waiting') {
      reads.set(battery.deviceId, periodRead);
    } else {
      reads.set(battery.deviceId, {
        kind: 'ready',
        horizon: {
          battery: batteryModel(battery, periodRead.periods), periods: periodRead.periods,
          ...(periodRead.capacityScheduleFingerprint === undefined ? {}
            : { capacityScheduleFingerprint: periodRead.capacityScheduleFingerprint }),
        },
        priceUnit: prices.priceUnit,
        exportPricing: periodRead.exportPricing,
      });
    }
  }
  return reads;
}

function readBattery(
  sources: ContinuousBatteryHorizonSources,
  devices: readonly DeviceSurfaces[],
  deviceId: string,
  config: ContinuousBatteryPlanConfig,
): ReadyBattery | WaitingHorizon {
  const device = devices.find(candidate => candidate.id === deviceId);
  const control = sources.getControl().readControl(deviceId);
  if (control.kind !== 'setpoint' || !control.admissible
    || control.verdict === 'not_responding' || control.verdict === 'sign_inverted'
    || !sources.isBatteryPowerLimitEnabled(deviceId)
    || !device?.managed) return { kind: 'waiting', reason: 'control_unavailable' };
  const level = device.batteryLevel;
  if (!device.available || level === undefined || device.batteryPower === undefined) {
    return { kind: 'waiting', reason: 'battery_unavailable' };
  }
  return { deviceId, config, control, levelPercent: level.percent };
}

function batteryModel(
  { config, control, levelPercent }: ReadyBattery,
  periods: ContinuousBatteryEnergyHorizon['periods'],
): ContinuousBatteryEnergyHorizon['battery'] {
  const { chargeCeiling } = control;
  const cheapestImport = Math.max(0, Math.min(...periods.map(period => period.importPrice)));
  return {
    capacityKWh: config.usableCapacityKWh,
    gridCharge: control.gridCharge.kind === 'fixed'
      ? { kind: 'fixed', powerKW: control.gridCharge.powerW / 1000 }
      : { kind: 'any' },
    storedEnergyKWh: config.usableCapacityKWh * levelPercent / 100,
    minimumEnergyKWh: config.usableCapacityKWh * config.minimumReservePercent / 100,
    maxChargeKW: Math.min(control.range.maxW, chargeCeiling.everyLevelW) / 1000,
    chargeTaper: chargeCeiling.planningTaper.map(step => ({
      fromEnergyKWh: config.usableCapacityKWh * step.fromPercent / 100,
      maxChargeKW: Math.min(control.range.maxW, step.ceilingW) / 1000,
    })),
    maxDischargeKW: Math.min(-control.range.minW, control.deliveryCeilingW) / 1000,
    roundTripEfficiency: config.roundTripEfficiency,
    wearCostPerKWh: config.wearCostPerKWh,
    terminalValuePerKWh: Math.max(0, cheapestImport - config.wearCostPerKWh) * Math.sqrt(config.roundTripEfficiency),
  };
}

type PriceSpan = { price: PriceTimelinePeriod; startsAtMs: number; endsAtMs: number };
type WaitingHorizon = Extract<ContinuousBatteryHorizonRead, { kind: 'waiting' }>;
type PeriodRead = {
  kind: 'ready'; periods: ContinuousBatteryEnergyHorizon['periods']; exportPricing: ContinuousBatteryExportPricing;
  capacityScheduleFingerprint?: string;
} | WaitingHorizon;
type ReadyHour = { kind: 'ready'; background: BatteryBackgroundForecast; solarKWh: number };
type HourRead = ReadyHour | WaitingHorizon;

function priceCuts(
  startMs: number,
  endMs: number,
  cutsAtMs: readonly number[],
  transitions: PlanningCeilingSchedule['transitions'],
): number[] {
  const boundaries = new Set([startMs, endMs, ...transitions(startMs, endMs)]);
  for (let hour = (Math.floor(startMs / HOUR_MS) + 1) * HOUR_MS; hour < endMs; hour += HOUR_MS) {
    boundaries.add(hour);
  }
  for (const atMs of cutsAtMs) {
    if (atMs > startMs && atMs < endMs) boundaries.add(atMs);
  }
  return [...boundaries].sort((left, right) => left - right);
}

function* priceSpans(
  prices: readonly PriceTimelinePeriod[],
  nowMs: number,
  cutsAtMs: readonly number[],
  transitions: PlanningCeilingSchedule['transitions'],
): Generator<PriceSpan> {
  let cursor = nowMs;
  let count = 0;
  for (const price of prices) {
    const publishedStart = Date.parse(price.startsAt);
    const endMs = publishedStart + price.durationMinutes * 60_000;
    if (endMs <= nowMs) continue;
    const startMs = Math.max(nowMs, publishedStart);
    if (startMs > cursor || count >= 192) return;
    let fromMs = startMs;
    for (const toMs of priceCuts(startMs, endMs, cutsAtMs, transitions).slice(1)) {
      if (count >= 192) return;
      yield { price, startsAtMs: fromMs, endsAtMs: toMs };
      count += 1;
      cursor = toMs;
      fromMs = toMs;
    }
  }
}

/** Effective billed time, including the part of the first price still ahead. */
function medianImportPrice(spans: readonly PriceSpan[]): number | undefined {
  const duration = (span: PriceSpan) => span.endsAtMs - span.startsAtMs;
  const halfwayMs = spans.reduce((total, span) => total + duration(span), 0) / 2;
  let elapsedMs = 0;
  for (const span of [...spans].sort((a, b) => a.price.importPrice - b.price.importPrice)) {
    elapsedMs += duration(span);
    if (elapsedMs >= halfwayMs) return span.price.importPrice;
  }
  return undefined;
}

function readHour(
  sources: ContinuousBatteryHorizonSources,
  hourStartMs: number,
  solarPresent: boolean,
): HourRead {
  const background = sources.getBackgroundForecast(hourStartMs);
  if (background === undefined) return { kind: 'waiting', reason: 'background_unavailable' };
  if (!solarPresent) return { kind: 'ready', background, solarKWh: 0 };
  const solarKWh = sources.getSolarForecast().forecast([hourStartMs])[0]?.generationKwh;
  if (solarKWh === undefined) return { kind: 'waiting', reason: 'forecast_unavailable' };
  return { kind: 'ready', background, solarKWh };
}

/**
 * Those of the surplus takers ranked above the home's highest-ranked battery,
 * in Modes order. One ranked below it gets only what the battery leaves, which
 * counts 0; a device ranked between two batteries counts as below the top one.
 */
function rankAboveTopBattery(
  sources: ContinuousBatteryHorizonSources,
  takers: readonly SurplusTaker[],
  batteryIds: readonly string[],
): readonly SurplusTaker[] {
  if (takers.length === 0) return [];
  const priorities = sources.getPrioritiesForDevices([...takers.map(({ deviceId }) => deviceId), ...batteryIds]);
  const topBattery = Math.min(...batteryIds.map((id) => priorities.getPriority(id)));
  return takers.filter(({ deviceId }) => priorities.getPriority(deviceId) < topBattery)
    .sort((left, right) => priorities.getPriority(left.deviceId) - priorities.getPriority(right.deviceId));
}

/**
 * How the span's solar is shared (`notes/managed-load-forecast.md`): the
 * background and the fixed managed demand first, then each surplus taker in
 * `takers` order takes from what is left, then the battery. Returns the span's
 * managed load with what the takers take added to its draw.
 */
function shareSolar(
  span: PriceSpan,
  hour: ReadyHour,
  managed: ManagedSpanLoad,
  takers: readonly SurplusTaker[],
): ManagedSpanLoad {
  const fraction = (span.endsAtMs - span.startsAtMs) / HOUR_MS;
  let leftKW = hour.solarKWh - hour.background.meanKWh - managed.drawKW - managed.bookedKWh / fraction;
  let drawKW = managed.drawKW;
  for (const taker of takers) {
    const takeKW = taker.take(span.startsAtMs, span.endsAtMs, leftKW);
    leftKW -= takeKW;
    drawKW += takeKW;
  }
  return { drawKW, bookedKWh: managed.bookedKWh };
}

function buildEnergyPeriod(
  span: PriceSpan,
  hour: ReadyHour,
  admission: readonly TaskAdmissionReservation[],
  managed: ManagedSpanLoad,
  planningCeiling: number | null,
  hardwareChargeKW: number,
  useHigherForecast: boolean,
): BatteryEnergyPeriod {
  const durationMs = span.endsAtMs - span.startsAtMs;
  const fraction = durationMs / HOUR_MS;
  const reservedKW = reservationPowerKW(admission, span.startsAtMs, span.endsAtMs);
  // The background forecast excludes batteries and measured managed draw: the
  // managed loads, Smart task bookings included, come from their own forecast.
  const { meanKWh, positiveErrorKWh } = hour.background;
  const otherManagedDemandKWh = managed.drawKW * fraction + managed.bookedKWh;
  const chargeRoomKW = planningCeiling === null ? hardwareChargeKW
    : planningCeiling + hour.solarKWh - meanKWh - managed.drawKW - reservedKW;
  // Extra background fits after both booked admission and expected managed
  // demand, without changing the physical limits sent to the solve. A
  // booking's energy beyond its admission is demand nothing holds room for.
  const forecastRoomKW = planningCeiling === null ? hardwareChargeKW
    : chargeRoomKW - Math.max(0, managed.bookedKWh / fraction - reservedKW);
  const extraBackgroundDemandKWh = useHigherForecast
    ? Math.max(0, Math.min(positiveErrorKWh, forecastRoomKW)) * fraction : 0;
  return {
    startsAtMs: span.startsAtMs,
    durationMs,
    importPrice: span.price.importPrice,
    // No quote values solar export at 0 for household planning. The horizon
    // reports incomplete quotes separately, so this never authorizes sales.
    exportPrice: span.price.exportPrice ?? 0,
    householdDemandKWh: meanKWh * fraction,
    ...(extraBackgroundDemandKWh > 0 ? { extraBackgroundDemandKWh } : {}),
    otherManagedDemandKWh,
    solarKWh: hour.solarKWh * fraction,
    gridImportLimitKW: planningCeiling ?? meanKWh + otherManagedDemandKWh / fraction + hardwareChargeKW,
    maxChargeKW: Math.max(0, chargeRoomKW),
    otherStorageKWh: 0,
    laterSupplyKW: 0,
  };
}

function buildEnergyPeriods(
  sources: ContinuousBatteryHorizonSources,
  prices: PriceTimeline,
  devices: readonly DeviceSurfaces[],
  hardwareChargeKW: number,
  nowMs: number,
  batteryIds: readonly string[],
): PeriodRead {
  const solarScope = resolveBatterySolarScope(sources.solarScope);
  if (solarScope === 'shared') return { kind: 'waiting', reason: 'solar_scope_shared' };
  const managedRead = sources.managedLoad.read(nowMs, devices);
  if (managedRead.kind === 'waiting') return { kind: 'waiting', reason: 'smart_tasks_planning' };
  const { forecast: managedLoad, admission } = managedRead;
  const takers = rankAboveTopBattery(sources, managedLoad.surplusTakers, batteryIds);
  const cutsAtMs = [...managedLoad.cutsAtMs, ...admission.flatMap(({ startMs, endMs }) => [startMs, endMs])];
  const ceiling = sources.getPlanningCeiling(nowMs);
  const spans = [...priceSpans(prices.periods, nowMs, cutsAtMs, ceiling.transitions)];
  const medianPrice = medianImportPrice(spans);
  if (medianPrice === undefined) return { kind: 'waiting', reason: 'prices_unavailable' };
  const forecastsByHour = new Map<number, ReadyHour>();
  let periods: BatteryEnergyPeriod[] = [];
  let exportPricing: ContinuousBatteryExportPricing = 'complete';
  for (const span of spans) {
    const planningCeiling = ceiling.at(span.startsAtMs);
    const hourStartMs = Math.floor(span.startsAtMs / HOUR_MS) * HOUR_MS;
    const hour = forecastsByHour.get(hourStartMs) ?? readHour(sources, hourStartMs, solarScope === 'main');
    if (hour.kind === 'waiting') return hour;
    forecastsByHour.set(hourStartMs, hour);
    // A home without an export price still gets a plan: its unquoted solar
    // export is worth 0 to it, so the plan keeps solar it can store.
    if (span.price.exportPrice === undefined) {
      if (hour.solarKWh > 0) exportPricing = 'unpriced_solar';
      else if (exportPricing === 'complete') exportPricing = 'incomplete';
    }
    periods = periods.concat(buildEnergyPeriod(
      span, hour, admission, shareSolar(span, hour, managedLoad.span(span.startsAtMs, span.endsAtMs), takers),
      planningCeiling, hardwareChargeKW, span.price.importPrice > medianPrice,
    ));
  }
  const [firstPeriod, ...remainingPeriods] = periods;
  if (firstPeriod === undefined) return { kind: 'waiting', reason: 'prices_unavailable' };
  return {
    kind: 'ready', periods: [firstPeriod, ...remainingPeriods], exportPricing,
    capacityScheduleFingerprint: ceiling.fingerprint,
  };
}

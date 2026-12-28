import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import type {
  BatteryChargeDeadline, BatteryPriceScheduleRead, BatteryPriceScheduleState, BatteryTradeAuthorization,
} from '../../packages/contracts/src/batteryPriceSchedule';
import type { PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { isHomeBatteryClassKey } from '../../packages/shared-domain/src/batteryOrSolarRole';
import { scheduleInstant } from '../../packages/shared-domain/src/scheduleTime';
import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { BatteryControlOwner, BatteryLeverRead } from '../ports/batteryControlOwner';
import type { ContinuousBatteryHorizonSources } from './continuousBatteryHorizon';
import type { BatteryTrade, BatteryTradeBalance } from '../ports/batteryTrade';
import { floorStorageSetpointW } from '../utils/storageSetpoint';
import { batteryScheduleAuthority } from './continuousBatteryPlanSettings';
import { chargeCeilingAtLevelW } from './batteryVerification';

const HOUR_MS = 3_600_000;
type Control = Extract<BatteryLeverRead, { kind: 'setpoint' }>;
type Period = { start: number; end: number; buy: number; sell?: number; worstBuy?: number };
type Schedule = BatteryPriceScheduleRead;
type Command = NonNullable<Schedule['command']>;
type Capability = Pick<Schedule, 'canCharge' | 'canTrade' | 'followsHome'>;

function deadlineFor(deadline: BatteryChargeDeadline, now: number, timeZone: string): number | undefined {
  if (deadline.kind === 'once') return deadline.atMs > now ? deadline.atMs : undefined;
  const today = getDateKeyInTimeZone(new Date(now), timeZone);
  for (let days = 0; days <= 2; days++) {
    const instant = scheduleInstant(shiftDateKey(today, days), deadline.localTime, timeZone);
    if (instant !== undefined && instant > now) return instant;
  }
  return undefined;
}

function pricedPeriods(read: PriceTimelineRead): Period[] {
  if (read.state !== 'ready') return [];
  return read.periods.map(p => {
    const start = Date.parse(p.startsAt);
    return { start, end: start + p.durationMinutes * 60_000, buy: p.importPrice,
      ...(p.exportPrice === undefined ? {} : {
        worstBuy: Math.max(p.importPrice, p.exportPrice), sell: Math.min(p.importPrice, p.exportPrice),
      }) };
  });
}

function wait(state: BatteryPriceScheduleState, capabilities: Capability, command?: Command): Schedule {
  return { state, ...capabilities, ...(command ? { command } : {}) };
}

type Battery = {
  deviceId: string;
  config: ContinuousBatteryPlanConfig;
  generation: number;
  now: number;
  trade: BatteryTrade | undefined;
  caps: Capability;
  control: Control;
  level: NonNullable<DeviceSurfaces['batteryLevel']>;
  power: NonNullable<DeviceSurfaces['batteryPower']>;
  chargeW: number;
  periods: Period[];
  current: Period;
};

function tradeKey(b: Battery, sale: Period): string {
  return JSON.stringify([b.generation, batteryScheduleAuthority(b.config), sale.start]);
}
const held = (b: Battery, state: BatteryPriceScheduleState): Schedule =>
  wait(state, b.caps, { setpointW: 0, validUntilMs: b.current.end });

/** A physical lease cannot spend more stored energy than the observed level leaves. */
function forced(b: Battery, state: BatteryPriceScheduleState, watts: number, end: number,
  acWh: number, trade?: BatteryTradeAuthorization): Schedule {
  const setpointW = floorStorageSetpointW(watts, b.control.range);
  const range = setpointW > 0 ? b.control.forcedLeases?.charge : b.control.forcedLeases?.discharge;
  if (setpointW === 0 || !range) return held(b, 'holding');
  const until = Math.min(end, b.now + acWh * HOUR_MS / Math.abs(setpointW));
  if (until - b.now < range.quantumMs + 2000) return held(b, 'holding');
  return wait(state, b.caps, { setpointW, validUntilMs: Math.floor(until),
    bound: { levelObservedAtMs: b.level.observedAtMs, levelPercent: b.level.percent,
      signedW: b.power.signedW, powerObservedAtMs: b.power.observedAtMs, availableWh: acWh },
    ...(trade ? { trade } : {}) });
}

function chargeTarget(b: Battery, target: number, deadline: number): Schedule | undefined {
  const storedWh = Math.max(0, target - b.level.percent) * b.config.usableCapacityKWh * 10;
  const needWh = storedWh / Math.sqrt(b.config.roundTripEfficiency);
  if (needWh === 0) return undefined;
  if (!b.caps.canCharge) return held(b, 'charge_not_supported');
  const available = b.periods.filter(p => p.end > b.now && p.start < deadline)
    .sort((a, c) => a.buy - c.buy || a.start - c.start);
  let remainingWh = needWh;
  for (const period of available) {
    if (remainingWh <= 0) break;
    const endsAt = Math.min(deadline, period.end);
    if (period === b.current) return forced(b, 'charging_for_target', b.chargeW, endsAt, remainingWh);
    remainingWh -= (endsAt - Math.max(b.now, period.start)) * b.chargeW / HOUR_MS;
  }
  return held(b, 'holding');
}

function chooseTrade(b: Battery, floor: number, maximumOutputKW: number): Schedule | undefined {
  if (!b.caps.canTrade) return held(b, 'trade_not_supported');
  const balance = b.trade?.read(b.deviceId);
  if (balance === 'unavailable') return held(b, 'waiting_for_control');
  if (b.current.sell === undefined || b.current.worstBuy === undefined) return held(b, 'waiting_for_prices');
  if (balance && balance.sellAtMs === b.current.start && tradeKey(b, b.current) === balance.cycle) {
    return sellFundedEnergy(b, balance, floor, maximumOutputKW);
  }
  const bestSale = chooseSalePeriod(b, balance);
  if (!bestSale || bestSale.sell! <= b.current.worstBuy / b.config.roundTripEfficiency + b.config.wearCostPerKWh) {
    return undefined;
  }
  const earlierCheap = b.periods.some(p => p.start > b.now && p.start < bestSale.start
    && p.worstBuy !== undefined && p.worstBuy < b.current.worstBuy!);
  if (earlierCheap) return undefined;
  return buyForSale(b, maximumOutputKW, bestSale, balance);
}

function chooseSalePeriod(b: Battery, balance: BatteryTradeBalance | undefined): Period | undefined {
  const candidates = b.periods.filter(p => p.start > b.now && p.sell !== undefined);
  // Keep a confirmed purchase's sale appointment.
  return candidates.find(p => tradeKey(b, p) === balance?.cycle)
    ?? candidates.reduce<Period | undefined>((best, next) =>
      !best || next.sell! > best.sell! ? next : best, undefined);
}

function buyForSale(b: Battery, maximumOutputKW: number, bestSale: Period, balance?: BatteryTradeBalance): Schedule {
  const outputW = Math.min(maximumOutputKW * 1000, b.control.deliveryCeilingW, -b.control.range.minW);
  const saleWh = outputW * (bestSale.end - bestSale.start) / HOUR_MS;
  const cycle = tradeKey(b, bestSale);
  const priorWh = balance?.cycle === cycle ? balance.remainingWh : 0;
  const roomWh = (100 - b.level.percent) * b.config.usableCapacityKWh * 10 / Math.sqrt(b.config.roundTripEfficiency);
  const maximumPurchaseWh = saleWh / b.config.roundTripEfficiency;
  const affordableWh = b.trade?.purchases.availableWh(
    b.deviceId, cycle, maximumPurchaseWh, b.chargeW, b.now,
  );
  if (affordableWh === undefined) return held(b, 'waiting_for_control');
  const acWh = Math.min(roomWh, (saleWh - priorWh) / b.config.roundTripEfficiency, affordableWh);
  const auth = { cycle, maximumPurchaseWh, sellAtMs: bestSale.start, sellEndsAtMs: bestSale.end,
    efficiency: b.config.roundTripEfficiency, buyUnitCost: b.current.worstBuy! };
  return forced(b, 'charging_for_trade', b.chargeW, b.current.end, acWh, auth);
}

function sellFundedEnergy(b: Battery, balance: BatteryTradeBalance, floor: number, maximumOutputKW: number): Schedule {
  if (b.current.sell! <= balance.buyUnitCost / balance.efficiency + b.config.wearCostPerKWh) return held(b, 'holding');
  const watts = Math.min(maximumOutputKW * 1000, b.control.deliveryCeilingW, -b.control.range.minW);
  const overlapWh = Math.min(balance.saleW, watts) * Math.max(0, balance.saleUntilMs - b.now) / HOUR_MS;
  const aboveFloor = Math.max(0, b.level.percent - Math.max(floor, balance.protectedLevel));
  const usableWh = aboveFloor * b.config.usableCapacityKWh * 10 * Math.sqrt(balance.efficiency);
  const fundedWh = Math.min(balance.remainingWh + overlapWh, usableWh);
  return forced(b, 'discharging_for_trade', -watts, b.current.end, fundedWh, balance);
}

function capabilities(control: BatteryLeverRead): Capability {
  if (control.kind !== 'setpoint') return { canCharge: false, canTrade: false, followsHome: false };
  const canCharge = control.forcedLeases?.charge !== undefined;
  return { canCharge, canTrade: canCharge && control.forcedLeases?.discharge !== undefined,
    followsHome: control.response.kind === 'follows_meter' };
}

function peerOpposes(
  battery: Battery, devices: readonly DeviceSurfaces[], owner: BatteryControlOwner, requestedW: number,
): boolean {
  return devices.some(peer => {
    if (peer.id === battery.deviceId || !isHomeBatteryClassKey(peer.deviceClass)) return false;
    if (owner.readControlCapability(peer.id) === 'device_only') return false;
    if (battery.trade?.mayHaveLiveLease(peer.id, -requestedW, battery.now)) return true;
    const watts = peer.batteryPower?.signedW;
    if (watts !== undefined && watts * requestedW < 0 && Math.abs(watts) >= 50) return true;
    const control = owner.readControl(peer.id);
    return requestedW > 0 && control.kind === 'setpoint' && control.claimHeld
      && control.response.kind === 'follows_meter' && !control.response.reportsSetpoint(0);
  });
}

function chooseSchedule(
  b: Battery, policy: NonNullable<ContinuousBatteryPlanConfig['priceOnly']>, timeZone: string,
): Schedule {
  const { chargeTarget: target, trade } = policy;
  const deadline = target && deadlineFor(target.readyBy, b.now, timeZone);
  const floor = Math.max(b.config.minimumReservePercent, target && deadline ? target.percent : 0);
  const goal = target && deadline ? chargeTarget(b, target.percent, deadline) : undefined;
  const sale = !goal && trade ? chooseTrade(b, floor, trade.maximumOutputKW) : undefined;
  if (goal || sale) return (goal ?? sale)!;
  if (b.caps.followsHome && b.level.percent > floor) {
    return wait('following_home', b.caps, { setpointW: b.control.range.minW, validUntilMs: b.current.end });
  }
  return held(b, 'holding');
}

function pricedWindow(
  prices: PriceTimelineRead, config: ContinuousBatteryPlanConfig, caps: Capability, nowMs: number,
): { current: Period; periods: Period[] } | Schedule {
  const periods = pricedPeriods(prices);
  const current = periods.find(period => period.start <= nowMs && nowMs < period.end);
  if (prices.state !== 'ready' || !current) {
    return wait('waiting_for_prices', caps, { setpointW: 0, validUntilMs: nowMs + 60_000 });
  }
  if (prices.priceUnit.trim().toLowerCase() !== config.priceUnit.trim().toLowerCase()) {
    return wait('waiting_for_unit', caps, { setpointW: 0, validUntilMs: current.end });
  }
  return { current, periods };
}

function canSchedule(control: BatteryLeverRead): control is Control {
  return control.kind === 'setpoint' && control.admissible && !control.handBackDeferred
    && control.verdict !== 'sign_inverted' && control.verdict !== 'not_responding';
}

function hasAvailableTelemetry(
  device: DeviceSurfaces | undefined,
): device is DeviceSurfaces & Required<Pick<DeviceSurfaces, 'batteryLevel' | 'batteryPower'>> {
  return device?.managed === true && device.available === true
    && device.batteryLevel !== undefined && device.batteryPower !== undefined;
}

/** One enrolled battery's native-price decision at the fleet read's instant. */
export function planPriceOnlyBattery(
  sources: ContinuousBatteryHorizonSources, deviceId: string, config: ContinuousBatteryPlanConfig, nowMs: number,
): Schedule | null {
  const { priceOnly } = sources;
  if (!priceOnly) return null;
  const generation = priceOnly.generation();
  if (generation === null) return null;

  const owner = sources.getControl();
  const control = owner.readControl(deviceId);
  const caps = capabilities(control);
  if (!config.priceOnly) return wait('off', caps);
  if (!canSchedule(control)) {
    owner.priceTrade?.resetBuy(deviceId);
    return wait('waiting_for_control', caps);
  }
  const devices = sources.getDevices();
  const device = devices.find(candidate => candidate.id === deviceId);
  if (!hasAvailableTelemetry(device)) {
    owner.priceTrade?.resetBuy(deviceId);
    return wait('waiting_for_battery', caps);
  }
  const window = pricedWindow(sources.getPriceTimeline(), config, caps, nowMs);
  if ('state' in window) return window;
  owner.priceTrade?.observe(deviceId, device.batteryPower, device.batteryLevel, config.usableCapacityKWh, nowMs);
  const battery: Battery = {
    deviceId, config, generation, now: nowMs, control, caps, trade: owner.priceTrade, ...window,
    level: device.batteryLevel, power: device.batteryPower,
    chargeW: Math.min(control.range.maxW, chargeCeilingAtLevelW(control.chargeCeiling, device.batteryLevel)),
  };
  const decision = chooseSchedule(battery, config.priceOnly, priceOnly.timeZone());
  const requestedW = decision.command?.setpointW ?? 0;
  return requestedW !== 0 && peerOpposes(battery, devices, owner, requestedW) ? held(battery, 'holding') : decision;
}

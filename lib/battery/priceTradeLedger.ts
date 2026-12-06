import { BatteryPurchaseBudget } from './batteryPurchaseBudget';
import type { HomeBatteryLevelObservation, HomeBatteryPowerObservation } from '../../packages/contracts/src/types';
import type { BatteryTradeAuthorization, BatteryEnergyBound } from '../../packages/contracts/src/batteryPriceSchedule';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { batteryScheduleAuthority, readContinuousBatteryPlanConfigs } from './continuousBatteryPlanSettings';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readSettingsKeyList } from '../utils/settingsKeyList';

type Ledger = BatteryTradeAuthorization & {
  protectedLevel: number;
  remainingWh: number;
  saleUntilMs: number;
  saleW: number;
};
type BuyAnchor = {
  auth: BatteryTradeAuthorization;
  untilMs: number;
  startedAtMs: number;
  measuredFromMs?: number;
  openingLevel: number;
  power: HomeBatteryPowerObservation;
  level: HomeBatteryLevelObservation;
};
const key = (id: string) => `battery_price_trade.${id}`;
const allowanceKey = (id: string, setpointW: number) =>
  `battery_price_allowance.${setpointW > 0 ? 'charge' : 'discharge'}.${id}`;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nonNegative = (v: unknown): v is number => finite(v) && v >= 0;
function parse(raw: unknown): Ledger | null {
  if (!isUnknownRecord(raw) || typeof raw.cycle !== 'string'
    || !finite(raw.sellAtMs) || !finite(raw.sellEndsAtMs) || raw.sellAtMs >= raw.sellEndsAtMs
    || !finite(raw.buyUnitCost) || !finite(raw.efficiency) || raw.efficiency <= 0 || raw.efficiency > 1
    || !nonNegative(raw.protectedLevel) || raw.protectedLevel > 100
    || !nonNegative(raw.remainingWh) || !finite(raw.saleUntilMs)
    || !nonNegative(raw.saleW)) return null;
  return { cycle: raw.cycle, sellAtMs: raw.sellAtMs, sellEndsAtMs: raw.sellEndsAtMs,
    buyUnitCost: raw.buyUnitCost, efficiency: raw.efficiency,
    protectedLevel: raw.protectedLevel, remainingWh: raw.remainingWh, saleUntilMs: raw.saleUntilMs, saleW: raw.saleW };
}

type Allowance = {
  levelAtMs: number; levelPercent: number; spentWh: number; untilMs: number; watts: number; issuedAtMs: number;
};

function readAllowance(raw: unknown): Allowance | null {
  if (!isUnknownRecord(raw) || !finite(raw.levelAtMs) || !finite(raw.levelPercent)
    || !nonNegative(raw.spentWh) || !finite(raw.untilMs) || !nonNegative(raw.watts)
    || !finite(raw.issuedAtMs)) return null;
  return { levelAtMs: raw.levelAtMs, levelPercent: raw.levelPercent, spentWh: raw.spentWh,
    untilMs: raw.untilMs, watts: raw.watts, issuedAtMs: raw.issuedAtMs };
}

function canExtend(prior: Allowance, bound: BatteryEnergyBound, setpointW: number, now: number): boolean {
  const direction = Math.sign(setpointW);
  const answered = bound.powerObservedAtMs > prior.issuedAtMs;
  const progress = bound.levelObservedAtMs > prior.issuedAtMs
    && (bound.levelPercent - prior.levelPercent) * direction > 0;
  if (bound.signedW * direction > 0 && (answered || progress)) return true;
  return now >= prior.untilMs && answered && bound.signedW === 0;
}

function allocateAllowance(bound: BatteryEnergyBound, setpointW: number, until: number, now: number,
  previous?: Allowance): Allowance | undefined {
  const watts = Math.abs(setpointW);
  const sinceLevel = previous && previous.levelAtMs === bound.levelObservedAtMs ? previous.spentWh
    : (previous?.watts ?? 0) * Math.max(0, (previous?.untilMs ?? 0) - bound.levelObservedAtMs) / 3_600_000;
  const remainingWms = Math.max(0, bound.availableWh - sinceLevel) * 3_600_000;
  const overlapW = Math.min(previous?.watts ?? 0, watts);
  const overlapMs = Math.max(0, (previous?.untilMs ?? 0) - now);
  const extraRate = watts - overlapW;
  const affordableMs = extraRate * overlapMs > remainingWms
    ? remainingWms / extraRate : overlapMs + (remainingWms - extraRate * overlapMs) / watts;
  const duration = Math.floor(Math.min(until - now, affordableMs));
  if (duration <= 0) return undefined;
  const spentWh = sinceLevel + (watts * duration - overlapW * Math.min(overlapMs, duration)) / 3_600_000;
  return { levelAtMs: bound.levelObservedAtMs, levelPercent: bound.levelPercent,
    spentWh, untilMs: now + duration, issuedAtMs: now, watts };
}

/** AC-output energy backed by observations of a confirmed purchase. No charge is credited across a restart. */
export class PriceTradeLedger {
  private readonly uncertain = new Set<string>();
  private readonly buys = new Map<string, BuyAnchor>();
  readonly purchases: BatteryPurchaseBudget;
  constructor(private readonly settings: SettingsPort) { this.purchases = new BatteryPurchaseBudget(settings); }

  scheduleIsCurrent(id: string, authority: string): boolean {
    const config = readContinuousBatteryPlanConfigs(this.settings)?.[id];
    return config?.priceOnly !== undefined && batteryScheduleAuthority(config) === authority;
  }

  read(id: string): Ledger | 'unavailable' | undefined {
    if (this.uncertain.has(id)) return 'unavailable';
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status !== 'resolved') return 'unavailable';
      if (!keys.keys.includes(key(id))) return undefined;
      return parse(this.settings.get(key(id))) ?? 'unavailable';
    } catch { return 'unavailable'; }
  }

  /** A lost control reply may still be driving a peer until its hardware timer expires. */
  mayHaveLiveLease(id: string, direction: number, nowMs: number): boolean {
    const k = allowanceKey(id, direction);
    let raw: unknown;
    try { raw = this.settings.get(k); } catch { return true; }
    if (raw === undefined || raw === null) {
      const list = readSettingsKeyList(this.settings);
      return list.status !== 'resolved' || list.keys.includes(k);
    }
    return !isUnknownRecord(raw) || !finite(raw.untilMs) || raw.untilMs > nowMs;
  }

  resetBuy(id: string): void { this.buys.delete(id); }

  reserveDeviceEnergy(
    id: string, bound: BatteryEnergyBound, setpointW: number, untilMs: number, nowMs: number,
  ): number | undefined {
    const k = allowanceKey(id, setpointW);
    const keys = readSettingsKeyList(this.settings);
    if (keys.status !== 'resolved') return undefined;
    const prior = keys.keys.includes(k) ? readAllowance(this.settings.get(k)) : undefined;
    if (prior === null || (prior && prior.levelAtMs > bound.levelObservedAtMs)) return undefined;
    const end = prior && !canExtend(prior, bound, setpointW, nowMs) ? Math.min(untilMs, prior.untilMs) : untilMs;
    const next = allocateAllowance(bound, setpointW, end, nowMs, prior);
    if (!next) return undefined;
    this.settings.set(k, next);
    return next.untilMs;
  }

  /** Called only after the actuator confirmed the command was sent. A renewal extends its existing observation. */
  noteBuy(id: string, auth: BatteryTradeAuthorization, untilMs: number,
    power: HomeBatteryPowerObservation, level: HomeBatteryLevelObservation, nowMs: number): void {
    const prior = this.buys.get(id);
    if (prior?.auth.cycle === auth.cycle && prior.untilMs >= nowMs && prior.auth.buyUnitCost === auth.buyUnitCost) {
      prior.untilMs = untilMs;
      return;
    }
    this.buys.set(id, { auth, untilMs, startedAtMs: nowMs, openingLevel: level.percent,
      power: { ...power, observedAtMs: Math.max(nowMs, power.observedAtMs) },
      level: { ...level, observedAtMs: Math.max(nowMs, level.observedAtMs) } });
  }

  observe(id: string, power: HomeBatteryPowerObservation, level: HomeBatteryLevelObservation,
    capacityKWh: number, nowMs: number): void {
    if (!this.reconcileRemainingEnergy(id, power, level, capacityKWh, nowMs)) return;
    const anchor = this.buys.get(id);
    if (!anchor || nowMs >= anchor.untilMs || power.signedW <= 0) {
      if (anchor && (nowMs >= anchor.untilMs || power.observedAtMs > anchor.power.observedAtMs)) this.resetBuy(id);
      return;
    }
    const outputWh = this.purchasedEnergy(id, power, level, capacityKWh, nowMs);
    if (outputWh <= 0) return;
    this.credit(id, anchor, outputWh);
  }

  private reconcileRemainingEnergy(id: string, power: HomeBatteryPowerObservation, level: HomeBatteryLevelObservation,
    capacityKWh: number, nowMs: number): boolean {
    const held = this.read(id);
    if (held && held !== 'unavailable' && held.remainingWh > 0 && nowMs < held.sellEndsAtMs) {
      const aboveOpeningWh = Math.max(0, level.percent - held.protectedLevel) * capacityKWh * 10;
      // Other use of the battery spends the purchased inventory first.
      const unplannedDischarge = power.signedW < 0 && nowMs > held.saleUntilMs;
      const availableWh = aboveOpeningWh * Math.sqrt(held.efficiency);
      const remainingWh = unplannedDischarge ? 0 : Math.min(held.remainingWh, availableWh);
      if (remainingWh < held.remainingWh) return this.save(id, { ...held, remainingWh });
    }
    return true;
  }

  private credit(id: string, anchor: BuyAnchor, outputWh: number): void {
    const old = this.read(id);
    if (old === 'unavailable') return;
    const prior = old?.cycle === anchor.auth.cycle ? old : undefined;
    // The observation cursor advances before the write; an uncertain write can never be credited twice.
    this.save(id, { ...anchor.auth, protectedLevel: prior?.protectedLevel ?? anchor.openingLevel,
      remainingWh: (prior?.remainingWh ?? 0) + outputWh,
      buyUnitCost: Math.max(prior?.buyUnitCost ?? -Infinity, anchor.auth.buyUnitCost), saleUntilMs: 0, saleW: 0 });
  }

  private save(id: string, value: Ledger): boolean {
    try {
      this.settings.set(key(id), value);
      return true;
    } catch {
      this.resetBuy(id);
      this.uncertain.add(id);
      return false;
    }
  }

  private purchasedEnergy(id: string, power: HomeBatteryPowerObservation, level: HomeBatteryLevelObservation,
    capacityKWh: number, nowMs: number): number {
    const anchor = this.buys.get(id)!;
    // Power is a level. Homey only advances its timestamp when it changes. Once a post-command
    // reading has established charging, a later SoC rise can corroborate that sustained draw.
    if (power.observedAtMs <= anchor.startedAtMs) return 0;
    if (anchor.measuredFromMs === undefined) {
      anchor.power = power;
      anchor.measuredFromMs = power.observedAtMs;
    }
    if (level.observedAtMs <= anchor.level.observedAtMs) return 0;
    const storedWh = (level.percent - anchor.level.percent) * capacityKWh * 10;
    const elapsedMs = Math.min(nowMs, level.observedAtMs) - Math.max(anchor.measuredFromMs, anchor.level.observedAtMs);
    const inputWh = Math.min(power.signedW, anchor.power.signedW) * Math.max(0, elapsedMs) / 3_600_000;
    const outputWh = Math.min(storedWh * Math.sqrt(anchor.auth.efficiency), inputWh * anchor.auth.efficiency);
    anchor.level = level;
    anchor.power = power;
    return outputWh;
  }

  /** Called inside the per-battery write queue before sending. A lost reply spends the covered lease. */
  reserveSale(id: string, auth: BatteryTradeAuthorization, watts: number, untilMs: number, nowMs: number): boolean {
    const old = this.read(id);
    if (!old || old === 'unavailable' || old.cycle !== auth.cycle || nowMs < old.sellAtMs
      || untilMs > old.sellEndsAtMs || untilMs <= nowMs || watts <= 0) return false;
    const overlapMs = Math.max(0, Math.min(untilMs, old.saleUntilMs) - nowMs);
    const extraWh = (watts * (untilMs - nowMs) - Math.min(watts, old.saleW) * overlapMs) / 3_600_000;
    if (extraWh > old.remainingWh + 1e-8) return false;
    return this.save(id, { ...old, remainingWh: Math.max(0, old.remainingWh - extraWh),
      saleUntilMs: untilMs, saleW: watts });
  }
}

import type { StorageDecision } from '../planContract/storageDecision';
import type { BatteryControlOwner, BatteryCommandKeepAlive, BatteryLeverRead } from '../ports/batteryControlOwner';
import { withDeviceWriteFence } from '../ports/deviceWriteAuthority';
import type { ExecutorDeviceReadDeps } from './executorDeviceRead';

type Decision = Extract<StorageDecision, { kind: 'setpoint' }>;
type Lever = Extract<BatteryLeverRead, { kind: 'setpoint' }>;
type Prior = { setpointW: number; issuedAtMs: number };
type Grant = { keepAlive: BatteryCommandKeepAlive; validUntilMs?: number };

export class BatteryPriceDispatch {
  constructor(private readonly owner: BatteryControlOwner, private readonly devices: ExecutorDeviceReadDeps) {}

  reserve(id: string, decision: Decision, lever: Lever, prior: Prior | undefined, now: number): Grant | undefined {
    const { setpointW, validUntilMs } = decision;
    if (validUntilMs === undefined) {
      return decision.trade ? undefined : { keepAlive: lever.keepAliveFor(setpointW) };
    }
    const range = setpointW > 0 ? lever.forcedLeases?.charge : lever.forcedLeases?.discharge;
    if (!range || !this.hasDirectionEvidence(id, prior, setpointW)) return undefined;
    const endsAt = Math.min(validUntilMs, now + range.maximumMs);
    const ledger = this.owner.priceTrade;
    if (!ledger || !decision.bound) return undefined;
    const until = ledger.reserveDeviceEnergy(id, decision.bound, setpointW, endsAt, now);
    if (!until || until - now < range.quantumMs + 2000) return undefined;
    if (!this.reserveTrade(id, decision, until, now)) return undefined;
    const everyMs = Math.max(1000, Math.floor((until - now) / 3));
    return { validUntilMs: until, keepAlive: { kind: 'resend', everyMs } };
  }

  private reserveTrade(id: string, decision: Decision, until: number, now: number): boolean {
    const { trade, setpointW } = decision;
    if (!trade) return true;
    const ledger = this.owner.priceTrade!;
    if (setpointW < 0) return ledger.reserveSale(id, trade, -setpointW, until, now);
    return trade.maximumPurchaseWh !== undefined
      && ledger.purchases.reserve(id, trade.cycle, trade.maximumPurchaseWh, setpointW, until, now);
  }

  /** Renew a forced command only when the battery has answered in the commanded direction. */
  private hasDirectionEvidence(id: string, prior: Prior | undefined, watts: number): boolean {
    if (!prior || prior.setpointW * watts <= 0) return true;
    const power = this.devices.getObservedState(id)?.batteryPower;
    return power !== undefined && power.observedAtMs > prior.issuedAtMs && power.signedW * watts > 0;
  }

  run<T>(id: string, decision: Decision, send: () => Promise<T>): Promise<T> {
    const { scheduleAuthority, bound } = decision;
    if (scheduleAuthority === undefined) return send();
    return withDeviceWriteFence(() => {
      const state = this.devices.getObservedState(id);
      return !this.owner.priceTrade?.scheduleIsCurrent(id, scheduleAuthority)
        || !state?.available || !state.batteryPower || !state.batteryLevel
        || (bound !== undefined && state.batteryLevel.observedAtMs !== bound.levelObservedAtMs);
    }, send);
  }

  acknowledge(id: string, decision: Decision, leaseEndsAtMs: number | undefined): void {
    const observed = this.devices.getObservedState(id);
    const now = Date.now();
    if (decision.trade && decision.setpointW > 0 && leaseEndsAtMs !== undefined && leaseEndsAtMs > now
      && observed?.batteryLevel && observed.batteryPower) {
      this.owner.priceTrade?.noteBuy(
        id, decision.trade, leaseEndsAtMs, observed.batteryPower, observed.batteryLevel, now,
      );
    } else this.owner.priceTrade?.resetBuy(id);
  }
}

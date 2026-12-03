import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { EvBatteryStrategy, EvTaskBooking } from '../../packages/planner-types/src/deferredDecoration';
import type { ContinuousStoragePlan, PlanInputDevice } from '../../packages/planner-types/src/planInputDevice';
import { hasStorageInput } from '../ports/storagePlanInput';

const RELEASE_GRACE_MS = 30_000;

/** What this planning cycle's measured readings say about EV charging in the home. */
export type EvChargingCycleEvidence = 'charging' | 'quiet' | 'unmeasured';

/** Main's economic strategy overlay. It never changes the schedule or commands a battery. */
export class ContinuousBatteryEvHold {
  private observedHold: 'idle' | 'charging' | { quietUntilMs: number } = 'idle';

  constructor(private readonly readSchedule: (deviceId: string) => ContinuousBatteryPlanRead) {}

  /**
   * The batteries whose scheduled discharge stops for EV charging, and the plan
   * input with that stop applied while a task is booked or charging is observed.
   */
  resolve(
    devices: PlanInputDevice[], booking: EvTaskBooking, evidence: EvChargingCycleEvidence, nowMs: number,
  ): EvBatteryStrategy {
    const optedIn = this.optedInBatteries(devices);
    const dischargeStopsForEv = new Map<string, ContinuousStoragePlan>();
    for (const [deviceId, plan] of optedIn) {
      if (plan.setpointW < 0 && plan.validUntilMs > nowMs) dischargeStopsForEv.set(deviceId, plan);
    }
    const stoppingIds: ReadonlySet<string> = new Set(dischargeStopsForEv.keys());
    if (!this.holdsNow(booking, evidence, optedIn.size > 0, nowMs)) {
      return { devices, dischargeStopsForEv: stoppingIds };
    }
    return {
      devices: devices.map((device) => {
        const plan = dischargeStopsForEv.get(device.id);
        if (plan === undefined || !hasStorageInput(device)) return device;
        return { ...device, storage: { ...device.storage, continuousPlan: holdForEv(plan) } };
      }),
      dischargeStopsForEv: stoppingIds,
    };
  }

  /** Observed batteries with a current plan whose owner turned on "Pause scheduled discharge for EV charging". */
  private optedInBatteries(devices: readonly PlanInputDevice[]): ReadonlyMap<string, ContinuousStoragePlan> {
    const optedIn = new Map<string, ContinuousStoragePlan>();
    for (const device of devices) {
      if (!hasStorageInput(device) || device.storage.reading !== 'observed') continue;
      const plan = device.storage.continuousPlan;
      if (plan === undefined) continue;
      const schedule = this.readSchedule(device.id);
      if (schedule.status === 'planned' && schedule.config.holdDischargeDuringEvCharging === true) {
        optedIn.set(device.id, plan);
      }
    }
    return optedIn;
  }

  /**
   * A booked task holds at once. Observed charging holds through a short quiet
   * spell; an unmeasured cycle neither starts nor advances that grace.
   */
  private holdsNow(booking: EvTaskBooking, evidence: EvChargingCycleEvidence, anyOptedIn: boolean, nowMs: number) {
    if (evidence === 'unmeasured') return booking === 'booked';
    const observed = this.holdForObservation(evidence === 'charging' && anyOptedIn, nowMs);
    return booking === 'booked' || observed;
  }

  /** Advance only on measured planning cycles; repeat quiet readings do not move the deadline. */
  private holdForObservation(charging: boolean, nowMs: number): boolean {
    if (charging) {
      this.observedHold = 'charging';
      return true;
    }
    if (this.observedHold === 'charging') this.observedHold = { quietUntilMs: nowMs + RELEASE_GRACE_MS };
    if (this.observedHold === 'idle') return false;
    if (nowMs < this.observedHold.quietUntilMs) return true;
    this.observedHold = 'idle';
    return false;
  }
}

function holdForEv(plan: ContinuousStoragePlan): ContinuousStoragePlan {
  return {
    reason: 'hold_for_ev',
    setpointW: 0,
    validUntilMs: plan.validUntilMs,
    storesSurplus: plan.reason === 'supply_house' && plan.storesSurplus,
  };
}

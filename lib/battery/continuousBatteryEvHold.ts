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
    const optedIn = this.optedInBatteries(devices, nowMs);
    const dischargeStopsForEv = new Map<string, ContinuousStoragePlan>();
    for (const [deviceId, plan] of optedIn) {
      if (plan === 'unplanned') dischargeStopsForEv.set(deviceId, unplannedHold(nowMs));
      else if (plan.setpointW < 0 || (plan.reason === 'hold_energy' && (plan.deficitDischargeCeilingW ?? 0) > 0)) {
        dischargeStopsForEv.set(deviceId, holdForEv(plan));
      }
    }
    const stoppingIds: ReadonlySet<string> = new Set(dischargeStopsForEv.keys());
    if (!this.holdsNow(booking, evidence, optedIn.size > 0, nowMs)) {
      return { devices, dischargeStopsForEv: stoppingIds };
    }
    return {
      devices: devices.map((device) => {
        const hold = dischargeStopsForEv.get(device.id);
        if (hold === undefined || !hasStorageInput(device)) return device;
        return { ...device, storage: { ...device.storage, continuousPlan: hold } };
      }),
      dischargeStopsForEv: stoppingIds,
    };
  }

  /**
   * Observed batteries whose owner turned on "Pause scheduled discharge for EV
   * charging", with their current plan. The switch belongs to battery
   * planning, so it counts only while planning is on; a battery with planning
   * on but no current plan (`'unplanned'`: prices or forecast unavailable)
   * covers the house without one, and that cover pauses too.
   */
  private optedInBatteries(
    devices: readonly PlanInputDevice[], nowMs: number,
  ): ReadonlyMap<string, ContinuousStoragePlan | 'unplanned'> {
    const optedIn = new Map<string, ContinuousStoragePlan | 'unplanned'>();
    for (const device of devices) {
      if (!hasStorageInput(device) || device.storage.reading !== 'observed') continue;
      const { config } = this.readSchedule(device.id);
      if (!config.enabled || config.holdDischargeDuringEvCharging !== true) continue;
      const plan = device.storage.continuousPlan;
      optedIn.set(device.id, plan !== undefined && plan.validUntilMs > nowMs ? plan : 'unplanned');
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

/**
 * The pause for a battery with no current plan. It is resolved again on every
 * planning cycle, so it lasts only until the next; it stores spare solar as
 * the battery does without a plan.
 */
function unplannedHold(nowMs: number): ContinuousStoragePlan {
  return { reason: 'hold_for_ev', setpointW: 0, validUntilMs: nowMs + RELEASE_GRACE_MS, storesSurplus: true };
}

function holdForEv(plan: ContinuousStoragePlan): ContinuousStoragePlan {
  const solar = plan.reason === 'supply_house' || plan.reason === 'hold_energy' ? plan : undefined;
  return {
    reason: 'hold_for_ev',
    setpointW: 0,
    validUntilMs: plan.validUntilMs,
    storesSurplus: solar?.storesSurplus ?? false,
    ...(solar?.surplusChargeCeilingW === undefined ? {} : { surplusChargeCeilingW: solar.surplusChargeCeilingW }),
  };
}

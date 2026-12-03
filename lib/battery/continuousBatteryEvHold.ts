import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ContinuousStoragePlan, PlanInputDevice } from '../../packages/planner-types/src/planInputDevice';
import { hasStorageInput } from '../ports/storagePlanInput';

const RELEASE_GRACE_MS = 30_000;

export type EvChargingCycleEvidence = 'charging' | 'quiet' | 'unmeasured';

/** Main's economic strategy overlay. It never changes the schedule or commands a battery. */
export class ContinuousBatteryEvHold {
  private observedHold: 'idle' | 'charging' | { quietUntilMs: number } = 'idle';

  constructor(private readonly readSchedule: (deviceId: string) => ContinuousBatteryPlanRead) {}

  resolve(
    devices: PlanInputDevice[], booked: boolean, evidence: EvChargingCycleEvidence, nowMs: number,
  ): PlanInputDevice[] {
    if (!booked && (evidence === 'unmeasured' || (evidence === 'quiet' && this.observedHold === 'idle'))) {
      return devices;
    }

    const eligible = new Set<string>();
    for (const device of devices) {
      if (!hasStorageInput(device) || device.storage.reading !== 'observed'
        || device.storage.continuousPlan === undefined) continue;
      const schedule = this.readSchedule(device.id);
      if (schedule.status === 'planned' && schedule.config.holdDischargeDuringEvCharging) eligible.add(device.id);
    }

    const holdObserved = evidence !== 'unmeasured'
      && this.holdForObservation(evidence === 'charging' && eligible.size > 0, nowMs);
    if (!booked && !holdObserved) return devices;
    return devices.map(device => {
      if (!eligible.has(device.id) || !hasStorageInput(device) || device.storage.reading !== 'observed') return device;
      const plan = device.storage.continuousPlan;
      if (plan === undefined || plan.setpointW >= 0 || plan.validUntilMs <= nowMs) return device;
      return { ...device, storage: { ...device.storage, continuousPlan: holdForEv(plan) } };
    });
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

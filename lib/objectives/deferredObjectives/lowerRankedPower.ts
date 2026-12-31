import type { DevicePowerReserves } from './devicePowerReserve';
import type { OrderedDeferredObjective } from './priorityAllocation';

/**
 * What the lower-ranked devices may draw in the hour an instant falls in, kW;
 * `null` when one of them is unknown in that hour.
 */
export type LowerRankedPower = (atMs: number) => number | null;

export const NO_LOWER_RANKED_POWER: LowerRankedPower = () => 0;

/**
 * What a task's planned step leaves to the devices ranked below it. Without the
 * "May limit lower-priority devices" permission a task does not step up into
 * their room.
 */
export const resolveLowerRankedPower = (
  task: Pick<OrderedDeferredObjective, 'lowerRankedDeviceIds'>, reserves: DevicePowerReserves,
): LowerRankedPower => {
  const devices = reserves.of(task.lowerRankedDeviceIds);
  // The allocator asks for the same few starts on every probe.
  const byStart = new Map<number, number | null>();
  return (atMs) => {
    const known = byStart.get(atMs);
    if (known !== undefined) return known;
    let totalKw: number | null = 0;
    for (const { powerKwAt } of devices) {
      const powerKw = powerKwAt(atMs);
      if (powerKw === null) { totalKw = null; break; }
      totalKw += powerKw;
    }
    byStart.set(atMs, totalKw);
    return totalKw;
  };
};

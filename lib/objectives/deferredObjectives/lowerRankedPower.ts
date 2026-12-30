import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../../ports/deviceHourlyEnergy';
import type { ObjectiveDeviceInput } from '../types';
import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';
import type { OrderedDeferredObjective } from './priorityAllocation';

const HOUR_MS = 60 * 60 * 1000;

/**
 * What the lower-ranked devices are expected to draw in the hour an instant
 * falls in, kW; `null` when one of them is unknown in that hour.
 */
export type LowerRankedPower = (atMs: number) => number | null;

export const NO_LOWER_RANKED_POWER: LowerRankedPower = () => 0;

/**
 * One lower-ranked device's draw in an hour: what it normally uses then
 * (`lib/loadForecast/temperatureAdjustedEnergy.ts`), never above its maximum
 * step, and its maximum step for an hour it has too little history in. In the
 * hour containing now it is at least what the device draws already.
 */
const lowerDevicePower = (
  device: ObjectiveDeviceInput | undefined, history: DeviceHourlyEnergyRead, nowMs: number,
): LowerRankedPower => {
  const maximumKw = device ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
  if (history.kind === 'insufficient_history' || history.kind === 'unavailable') return () => maximumKw;
  const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
  const drawKw = Math.max(0, device?.currentDrawKw ?? 0);
  return (atMs) => {
    const normalKw = history.hourAt(atMs)?.meanKWh;
    if (normalKw === undefined) return maximumKw;
    const expectedKw = atMs < nextHourMs ? Math.max(normalKw, drawKw) : normalKw;
    return maximumKw === null ? expectedKw : Math.min(expectedKw, maximumKw);
  };
};

/**
 * What a task's planned step leaves to the devices ranked below it. Without the
 * "May limit lower-priority devices" permission a task does not step up into
 * their room. Devices without standing authority are already background load.
 */
export const resolveLowerRankedPower = (
  task: Pick<OrderedDeferredObjective, 'lowerRankedDeviceIds'>,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
  deviceHourlyEnergy: Pick<DeviceHourlyEnergySource, 'read'>,
  nowMs: number,
): LowerRankedPower => {
  const devices = task.lowerRankedDeviceIds.flatMap((id) => {
    const device = deviceById.get(id);
    return device?.control.commandAuthority === false
      ? [] : [lowerDevicePower(device, deviceHourlyEnergy.read(id, nowMs), nowMs)];
  });
  // The allocator asks for the same few starts on every probe.
  const byStart = new Map<number, number | null>();
  return (atMs) => {
    const known = byStart.get(atMs);
    if (known !== undefined) return known;
    let totalKw: number | null = 0;
    for (const powerAt of devices) {
      const powerKw = powerAt(atMs);
      if (powerKw === null) { totalKw = null; break; }
      totalKw += powerKw;
    }
    byStart.set(atMs, totalKw);
    return totalKw;
  };
};

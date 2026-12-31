import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../../ports/deviceHourlyEnergy';
import type { ObjectiveDeviceInput } from '../types';
import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';

const HOUR_MS = 60 * 60 * 1000;

/** The power a task's plan sets aside for one other device that it holds no booking for. */
export type DevicePowerReserve = {
  /** kW in the hour an instant falls in; `null` with neither history for the hour nor a known maximum step. */
  powerKwAt(atMs: number): number | null;
  /** The hours that have a figure. */
  coverage: 'every_hour' | 'some_hours' | 'none';
};

/**
 * The most the device has used in that hour of the day, on a day as cold as the
 * planned one (`lib/loadForecast/temperatureAdjustedEnergy.ts`), so that the
 * plan also holds on a heavy day. Never above its maximum step, and its maximum
 * step for an hour it has too little history in. In the hour containing now it
 * is at least what the device draws already.
 */
const resolveReserve = (
  device: ObjectiveDeviceInput | undefined, history: DeviceHourlyEnergyRead, nowMs: number,
): DevicePowerReserve => {
  const maximumKw = device ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
  if (history.kind === 'insufficient_history' || history.kind === 'unavailable') {
    return { powerKwAt: () => maximumKw, coverage: maximumKw === null ? 'none' : 'every_hour' };
  }
  const currentHourMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const drawKw = Math.max(0, device?.currentDrawKw ?? 0);
  const resolveHour = (hourStartMs: number): number | null => {
    const highestKw = history.highestKWhAt(hourStartMs);
    if (highestKw === undefined) return maximumKw;
    const expectedKw = hourStartMs <= currentHourMs ? Math.max(highestKw, drawKw) : highestKw;
    return maximumKw === null ? expectedKw : Math.min(expectedKw, maximumKw);
  };
  const byHour = new Map<number, number | null>();
  return {
    powerKwAt: (atMs) => {
      const hourStartMs = Math.floor(atMs / HOUR_MS) * HOUR_MS;
      const known = byHour.get(hourStartMs);
      if (known !== undefined) return known;
      const powerKw = resolveHour(hourStartMs);
      byHour.set(hourStartMs, powerKw);
      return powerKw;
    },
    coverage: maximumKw !== null || history.kind === 'learned_day' ? 'every_hour' : 'some_hours',
  };
};

/** What the devices above a task may draw outside any booking in the hour an instant falls in, kW. */
export type UnbookedPower = (atMs: number) => number;

/** No device above holds power outside a booking. A task with such a device never has this value. */
export const NO_UNBOOKED_POWER: UnbookedPower = () => 0;

export const sumUnbookedPower = (devices: readonly DevicePowerReserve[]): UnbookedPower => {
  if (devices.length === 0) return NO_UNBOOKED_POWER;
  const byStart = new Map<number, number>();
  return (atMs) => {
    const known = byStart.get(atMs);
    if (known !== undefined) return known;
    const totalKw = devices.reduce((sum, { powerKwAt }) => sum + (powerKwAt(atMs) ?? 0), 0);
    byStart.set(atMs, totalKw);
    return totalKw;
  };
};

/**
 * One evaluation's reserves: a device has the same one whether it ranks above or
 * below a task, unless its own task has no plan (`holdMaximum`).
 */
export class DevicePowerReserves {
  private readonly byDevice = new Map<string, DevicePowerReserve>();

  constructor(
    private readonly deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
    private readonly deviceHourlyEnergy: Pick<DeviceHourlyEnergySource, 'read'>,
    private readonly nowMs: number,
  ) {}

  /** The reserves of these devices, without those that are already background load for want of standing authority. */
  of(deviceIds: readonly string[]): DevicePowerReserve[] {
    return deviceIds.flatMap((id) => (
      this.deviceById.get(id)?.control.commandAuthority === false ? [] : [this.reserveOf(id)]
    ));
  }

  /**
   * Reserves this device's maximum step for the tasks still to be planned. Its
   * own task has work left and no plan, so it may run on whatever power is free,
   * and what it has used before does not show how much that is.
   */
  holdMaximum(deviceId: string): void {
    this.byDevice.set(deviceId, resolveReserve(this.deviceById.get(deviceId), { kind: 'unavailable' }, this.nowMs));
  }

  private reserveOf(deviceId: string): DevicePowerReserve {
    const known = this.byDevice.get(deviceId);
    if (known) return known;
    const reserve = resolveReserve(
      this.deviceById.get(deviceId), this.deviceHourlyEnergy.read(deviceId, this.nowMs), this.nowMs,
    );
    this.byDevice.set(deviceId, reserve);
    return reserve;
  }
}

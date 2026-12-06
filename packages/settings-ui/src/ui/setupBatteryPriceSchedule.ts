import type {
  ContinuousBatteryPlanConfig, ContinuousBatteryPlanRead,
} from '../../../contracts/src/continuousBatteryPlan.ts';
import type { BatteryPriceScheduleConfig } from '../../../contracts/src/batteryPriceSchedule.ts';
import { getHomeyTimezone } from './homey.ts';
import { batteryPriceScheduleText } from '../../../shared-domain/src/batteryPriceScheduleText.ts';

const activeChargeTarget = (schedule: BatteryPriceScheduleConfig | undefined, now: number) => {
  const target = schedule?.chargeTarget;
  return target && (target.readyBy.kind === 'daily' || target.readyBy.atMs > now) ? target : undefined;
};

export const hasBatteryPriceJob = (schedule: BatteryPriceScheduleConfig | undefined, now: number): boolean => (
  activeChargeTarget(schedule, now) !== undefined || schedule?.trade !== undefined
);

export const describeBatteryPriceJob = (
  schedule: BatteryPriceScheduleConfig | undefined, now: number,
): string | null => {
  const target = activeChargeTarget(schedule, now);
  const lines: string[] = [];
  if (target) {
    const time = target.readyBy.kind === 'daily' ? `${target.readyBy.localTime} daily`
      : new Date(target.readyBy.atMs).toLocaleString([], {
        dateStyle: 'short', timeStyle: 'short', timeZone: getHomeyTimezone(),
      });
    lines.push(`Charge to ${target.percent}% by ${time}`);
  }
  if (schedule?.trade) lines.push(`Trade stored energy up to ${schedule.trade.maximumOutputKW} kW`);
  return lines.length ? lines.join(' · ') : null;
};

export type BatterySetupPreview = { text: string; ready: boolean };

/** Use the scheduler's decision. A generic battery activity row cannot preview an owned charge or trade. */
export const batterySetupPreview = (
  config: ContinuousBatteryPlanConfig, read: ContinuousBatteryPlanRead | undefined, now: number,
): BatterySetupPreview | null => {
  if (!hasBatteryPriceJob(config.priceOnly, now) || read?.status !== 'price_only') return null;
  if (JSON.stringify(read.config) !== JSON.stringify(config)) return null;
  const { schedule } = read;
  const ready = schedule.state === 'holding' || schedule.state === 'following_home'
    || schedule.state === 'charging_for_target' || schedule.state === 'charging_for_trade'
    || schedule.state === 'discharging_for_trade';
  const command = schedule.command;
  return {
    text: batteryPriceScheduleText[schedule.state],
    ready: ready && command !== undefined && command.validUntilMs > now,
  };
};

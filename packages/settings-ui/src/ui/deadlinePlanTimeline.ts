// Producer for the smart-task live page's schedule timeline ("When will it
// run, and at what price?"): per-period bars + pinned-readout lines +
// now/deadline marker coordinates + the trust caption.
// Split out of `deadlinePlan.ts` (payload assembly) to keep that file under
// the max-lines ceiling; this module owns every timeline-side resolution so
// the view renders flat data only.
import type { DeferredObjectiveChargingContinuity } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import type { SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import {
  DEADLINE_MARKER_WORD,
  formatCheapestHoursCaption,
  formatSmartTaskHourReadoutPrimary,
  NOW_MARKER_WORD,
  type SmartTaskIdleNow,
} from '../../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import {
  bookingStartMs, hasPlannedEnergy, scheduledTaskIntervals, usesAvailablePowerNow,
} from '../../../shared-domain/src/deferredPlanBookedHours.ts';
import {
  PLANNING_PRICE_REASON_LINE,
  planningPriceDivergesFromImport,
} from '../../../shared-domain/src/price/planningPrice.ts';
import { DEPARTURE_PERIOD_LINE, resolveDepartureWindow } from './smartTaskDeparture.ts';
import { formatDeadlineFull, formatHourLabel } from './deadlinePlanFormatters.ts';
import { buildChargeByStartMs } from './deadlinePlanHourMaps.ts';
import { formatCost } from './dailyBudgetCost.ts';
import { withInlinePriceUnit } from './priceUnit.ts';
import {
  isInDepartureWindow,
  type DeadlinePlanSchedule,
  type HorizonHour,
  type ObjectivePayloadReady,
} from './deadlinePlanData.ts';
import type { DeadlinePlanPayload } from './views/DeadlinePlan.tsx';

const formatPrice = (total: number): string => total.toFixed(2);
const CONTINUOUS_CHARGING_READOUT = 'Part of a run planned to avoid charging breaks';
const AVAILABLE_POWER_READOUT = 'Planned on available power';

const formatContinuityCaption = (result: DeferredObjectiveChargingContinuity): string => {
  const { breaksAvoided, extraCost, priceUnit } = result;
  const breaks = `${breaksAvoided} charging ${breaksAvoided === 1 ? 'break' : 'breaks'}`;
  if (Math.abs(extraCost) < 0.005) return `The joined plan avoided ${breaks} at no extra cost.`;
  const cost = formatCost(Math.abs(extraCost), { unit: priceUnit, divisor: 1 });
  const comparison = extraCost > 0 ? `for ${cost} extra` : `and saved ${cost}`;
  return `The joined plan avoided ${breaks} ${comparison}.`;
};

export const resolveActualDeviceKwh = (
  bootstrap: Pick<SettingsUiBootstrap, 'power'>,
  deviceId: string,
  startsAtMs: number,
): number | null => {
  const bucketKey = new Date(startsAtMs).toISOString();
  const value = bootstrap.power.tracker?.deviceBuckets?.[deviceId]?.[bucketKey];
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null;
};

// Device energy is tracked hourly. A prorated quarter is an estimate, not
// a measured observation, so only an exact tracked hour gets that label.
const resolveDisplayedPeriodKwh = (input: ObjectivePayloadReady, hour: HorizonHour): number | null => (
  hour.startsAtMs % 3_600_000 === 0
    && hour.endMs - hour.startsAtMs === 3_600_000
    && input.ctx.activePlan.startedAtMs <= hour.startsAtMs
    ? resolveActualPeriodKwh(input, hour) : null
);

// The idle "heating starts 08:00" readout names the first planned hour after the
// current one, so it never claims the kind verb is active while the hero says it
// starts later. A booking in effect without energy already runs the device.
const resolveIdleNow = (
  { activePlan: { latest }, nowMs }: ObjectivePayloadReady['ctx'], schedule: DeadlinePlanSchedule, isNow: boolean,
): SmartTaskIdleNow | null => {
  if (!isNow) return null;
  if (schedule.planStatus === 'device_idle') return { kind: 'idle' };
  if (usesAvailablePowerNow(latest, nowMs)) return { kind: 'available_power' };
  const next = scheduledTaskIntervals(latest).find((hour) => hour.startsAtMs > nowMs && hasPlannedEnergy(hour));
  return next ? { kind: 'starts', at: formatHourLabel(next.startsAtMs) } : { kind: 'idle' };
};

export const buildTimeline = (
  input: ObjectivePayloadReady,
  schedule: DeadlinePlanSchedule,
): DeadlinePlanPayload['timeline'] => {
  const { ctx, hours: horizon, costDisplay, priceUnitLabel } = input;
  const { nowMs, deadlineAtMs } = ctx;
  const { labels, originalChargeByStartMs, currentChargeByStartMs } = schedule;
  const { latest, departureTail } = ctx.activePlan;
  const deviceIdle = schedule.planStatus === 'device_idle';
  const ariaLabel = `Smart task schedule for ${formatDisplayDeviceName(ctx.device.name)}`;
  const currentIndex = horizon.findIndex((hour) => nowMs >= hour.startsAtMs && nowMs < hour.endMs);
  const nowIndex = currentIndex >= 0 ? currentIndex : null;
  const fallback = latest.partialPriceSchedule;
  const fallbackByStartMs = fallback && buildChargeByStartMs(
    { hours: fallback.fallbackWindows }, deviceIdle ? horizon.filter((hour) => hour.endMs <= nowMs) : horizon,
  );
  const continuousBookings = latest.hours.filter((booking) => booking.keepCharging && booking.plannedKWh > 0);
  const hours = horizon.map((hour, index) => {
    const originalKwh = originalChargeByStartMs.get(hour.startsAtMs) ?? 0;
    const currentKwh = currentChargeByStartMs.get(hour.startsAtMs) ?? 0;
    const availablePowerKwh = fallbackByStartMs?.get(hour.startsAtMs) ?? 0;
    // The schedule "at what price" is a PLANNING surface — show the planning
    // price (`budgetPrice ?? total`) the scheduler ranked hours on, not the
    // import money price. Equals the import price for a non-prosumer, so this
    // is byte-identical outside a solar home. The hero's cost lines stay on the
    // import price (`hour.price`) via `resolveLiveCostAndDelivery`.
    const displayPrice = hour.planningPrice / Math.max(1, costDisplay.divisor);
    const hourChanged = Math.abs(originalKwh - currentKwh) > 0.001;
    const planned = currentKwh + availablePowerKwh > 0;
    const measuredKwh = resolveDisplayedPeriodKwh(input, hour);
    const revisionLine = hourChanged ? (labels.revisionReasonTooltipLine[latest.reason] ?? null) : null;
    const inContinuousRun = currentKwh > 0 && continuousBookings.some((booking) => (
      bookingStartMs(booking) < hour.endMs && booking.endsAtMs > hour.startsAtMs
    ));
    const inDepartureTail = currentKwh > 0 && isInDepartureWindow(ctx, hour);
    const readoutNotes = [
      inDepartureTail ? DEPARTURE_PERIOD_LINE : null,
      inContinuousRun ? CONTINUOUS_CHARGING_READOUT : null,
      availablePowerKwh > 0 ? AVAILABLE_POWER_READOUT : null,
      revisionLine,
    ].filter(Boolean).join(' · ');
    return {
      startsAtMs: hour.startsAtMs,
      endsAtMs: hour.endMs,
      time: formatHourLabel(hour.startsAtMs),
      price: formatPrice(displayPrice),
      priceValue: displayPrice,
      planned,
      ...(inDepartureTail ? { departureTail: true as const } : {}),
      changed: hourChanged,
      readout: {
        primary: formatSmartTaskHourReadoutPrimary(
          index === nowIndex ? NOW_MARKER_WORD : `${formatHourLabel(hour.startsAtMs)}–${formatHourLabel(hour.endMs)}`,
          withInlinePriceUnit(formatPrice(displayPrice), priceUnitLabel),
          currentKwh + availablePowerKwh,
          labels.deviceSeriesName,
          resolveIdleNow(ctx, schedule, index === nowIndex),
          measuredKwh,
        ),
        secondary: readoutNotes || null,
      },
    };
  });
  return {
    ariaLabel,
    hours,
    nowIndex,
    nowAxisX: nowMs,
    deadlineAxisX: deadlineAtMs,
    departureWindow: resolveDepartureWindow(departureTail, deadlineAtMs),
    ...(latest.chargingContinuity ? { continuityCaption: formatContinuityCaption(latest.chargingContinuity) } : {}),
    deadlineMarkLabel: `${DEADLINE_MARKER_WORD} ${formatDeadlineFull(deadlineAtMs)}`,
    // Count priced commitments here. Available-power work was planned
    // independently of the price, even when it overlaps a priced period.
    cheapestHoursCaption: formatCheapestHoursCaption(
      hours.filter((hour) => currentChargeByStartMs.has(hour.startsAtMs)),
      hours,
      priceUnitLabel,
    ),
    // Bridge the planning-vs-import gap: the schedule readout shows the planning
    // price while the hero's cost line stays on the import price, so when any
    // hour's planning price VISIBLY diverges (gated on the display divisor) the
    // `using your solar` reason line explains why the two figures differ. Null
    // for a non-prosumer, where every hour's planning price equals its import
    // price (byte-identical).
    planningPriceNote: horizon.some(
      (hour) => planningPriceDivergesFromImport(hour.planningPrice, hour.price, costDisplay.divisor),
    ) ? PLANNING_PRICE_REASON_LINE : null,
  };
};

// Whole-home tracking remains hourly. Allocate each measured bucket's elapsed
// energy once across the displayed periods, including fractional-offset grids.
export const resolveActualPeriodKwh = (input: ObjectivePayloadReady, period: HorizonHour): number | null => {
  const hourMs = 60 * 60 * 1000;
  const fromMs = Math.max(period.startsAtMs, input.ctx.activePlan.startedAtMs);
  const toMs = Math.min(period.endMs, input.ctx.nowMs);
  let energy = 0;
  let observed = false;
  for (let atMs = Math.floor(fromMs / hourMs) * hourMs; atMs < toMs; atMs += hourMs) {
    const endMs = Math.min(atMs + hourMs, input.ctx.nowMs);
    const overlapMs = Math.max(0, Math.min(toMs, endMs) - Math.max(fromMs, atMs));
    const actual = resolveActualDeviceKwh(input.bootstrap, input.ctx.deviceId, atMs);
    if (actual === null || overlapMs <= 0) continue;
    observed = true;
    energy += actual * overlapMs / (endMs - atMs);
  }
  return observed ? energy : null;
};

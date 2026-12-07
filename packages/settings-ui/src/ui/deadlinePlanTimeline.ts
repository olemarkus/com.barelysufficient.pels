// Producer for the smart-task live page's schedule timeline ("When will it
// run, and at what price?"): per-period bars + pinned-readout lines +
// now/deadline marker coordinates + the trust caption.
// Split out of `deadlinePlan.ts` (payload assembly) to keep that file under
// the max-lines ceiling; this module owns every timeline-side resolution so
// the view renders flat data only.
import type { SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import {
  DEADLINE_MARKER_WORD,
  formatCheapestHoursCaption,
  formatSmartTaskHourReadoutPrimary,
  NOW_MARKER_WORD,
} from '../../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { hasPlannedEnergy, scheduledTaskIntervals } from '../../../shared-domain/src/deferredPlanBookedHours.ts';
import {
  PLANNING_PRICE_REASON_LINE,
  planningPriceDivergesFromImport,
} from '../../../shared-domain/src/price/planningPrice.ts';
import { DEPARTURE_PERIOD_LINE, resolveDepartureWindow } from './smartTaskDeparture.ts';
import { formatDeadlineFull, formatHourLabel } from './deadlinePlanFormatters.ts';
import { buildChargeByStartMs } from './deadlinePlanHourMaps.ts';
import { withInlinePriceUnit } from './priceUnit.ts';
import {
  type DeadlinePlanSchedule,
  type HorizonHour,
  type ObjectivePayloadReady,
} from './deadlinePlanData.ts';
import type { DeadlinePlanPayload } from './views/DeadlinePlan.tsx';

const formatPrice = (total: number): string => total.toFixed(2);
const CONTINUOUS_CHARGING_READOUT = 'Part of a run planned to avoid a short charging break';
const AVAILABLE_POWER_READOUT = 'Planned on available power';

export const resolveActualDeviceKwh = (
  bootstrap: SettingsUiBootstrap,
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

const isDepartureBooking = (ctx: ObjectivePayloadReady['ctx'], hour: HorizonHour, bookedKwh: number): boolean => {
  const tail = ctx.activePlan.departureTail;
  return tail?.kind === 'scheduled' && bookedKwh > 0
    && hour.endMs > tail.startsAtMs && hour.startsAtMs < ctx.deadlineAtMs;
};

export const buildTimeline = (
  input: ObjectivePayloadReady,
  schedule: DeadlinePlanSchedule,
): DeadlinePlanPayload['timeline'] => {
  const { ctx, hours: horizon, costDisplay, priceUnitLabel } = input;
  const { nowMs, deadlineAtMs } = ctx;
  const { labels, originalChargeByStartMs, currentChargeByStartMs } = schedule;
  const { latest, departureTail } = ctx.activePlan;
  const scheduledTail = departureTail?.kind === 'scheduled' ? departureTail : undefined;
  const deviceIdle = schedule.planStatus === 'device_idle';
  const ariaLabel = `Smart task schedule for ${formatDisplayDeviceName(ctx.device.name)}`;
  const currentIndex = horizon.findIndex((hour) => nowMs >= hour.startsAtMs && nowMs < hour.endMs);
  const nowIndex = currentIndex >= 0 ? currentIndex : null;
  // First planned hour after the current one — the idle "heating starts
  // 08:00" readout names it so the readout never claims the kind verb is
  // active while the hero says it starts later.
  const nextPlanned = deviceIdle ? undefined : scheduledTaskIntervals(latest).find((hour) => (
    hour.startsAtMs > nowMs && hasPlannedEnergy(hour)
  ));
  const nextStartLabel = nextPlanned ? formatHourLabel(nextPlanned.startsAtMs) : null;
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
      (booking.coversFromMs ?? booking.startsAtMs) < hour.endMs && booking.endsAtMs > hour.startsAtMs
    ));
    const inDepartureTail = isDepartureBooking(ctx, hour, currentKwh);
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
          index === nowIndex,
          nextStartLabel,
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
    departureWindow: hours.some((hour) => hour.departureTail)
      ? resolveDepartureWindow(scheduledTail, deadlineAtMs) : undefined,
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

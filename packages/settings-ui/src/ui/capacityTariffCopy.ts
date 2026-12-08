import type { CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import { formatSmartTaskDeadlineLong } from '../../../shared-domain/src/smartTaskDeadlineFormat.ts';
import { formatHardCapKw } from './monthPeakHoldCopy.ts';

type PeakHoursTariffStatus = Extract<CapacityTariffStatus, { kind: 'peakHours' }>;

export const formatTariffNextTransition = (
  status: PeakHoursTariffStatus,
  nowMs: number,
  timeZone: string,
): string => {
  if (status.nextTransition === null) return 'No change in target scheduled.';
  const at = formatSmartTaskDeadlineLong(status.nextTransition.atMs, nowMs, timeZone).replace(/^Today /, '');
  return `Until ${at}, then ${formatHardCapKw(status.nextTransition.limitKw)}.`;
};

/** The chart and this line share the same held target from the plan. A tariff
 * read from a different cycle can identify the feature, but cannot date it. */
export const formatOverviewPeakHoursTarget = (
  status: PeakHoursTariffStatus, heldKw: number, outsideKw: number, nowMs: number, timeZone: string,
): string => {
  const held = formatHardCapKw(heldKw);
  const target = `Peak demand target this hour · ${held} hourly average.`;
  const transition = status.nextTransition;
  if (status.coverage.kind !== 'covered' || held !== formatHardCapKw(status.currentLimitKw)
    || (transition !== null && transition.atMs <= nowMs)) return target;
  const period = held === formatHardCapKw(outsideKw) ? 'Outside peak hours' : 'Peak hours';
  const summary = status.selection.peakLimitKw < outsideKw ? `${period} · ${held} hourly average.` : target;
  return transition === null ? summary : `${summary} ${formatTariffNextTransition(status, nowMs, timeZone)}`;
};

export const formatTariffCoverage = (status: PeakHoursTariffStatus, timeZone: string): string => {
  if (status.coverage.kind === 'uncovered') {
    return 'Calendar unavailable for this period. PELS applies the lower target whenever calendar coverage is missing.';
  }
  const end = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone,
  }).format(status.coverage.endsAtMs);
  return `Calendar available until ${end}. PELS applies the lower target after that unless more dates are published.`;
};

export type CapacityTariffNotice = { kind: 'uncovered' | 'unlisted'; title: string; body: string };

/** Keep the consequence and remedy identical in Limits and Recommendations. */
export const resolveCapacityTariffNotice = (
  status: CapacityTariffStatus | undefined, fresh: boolean,
): CapacityTariffNotice | null => {
  if (status?.kind !== 'peakHours') return null;
  const kw = formatHardCapKw(status.currentLimitKw);
  const remedy = 'Choose another tariff in Electricity prices or turn off Lower target in peak hours.';
  const target = fresh ? `The effective peak demand target is ${kw} now.`
    : `The last known effective peak demand target was ${kw}.`;
  if (status.coverage.kind === 'uncovered') {
    const reason = status.tariffNameListed === null ? 'PELS could not load a usable calendar for your saved tariff.'
      : 'Your saved tariff has no usable calendar for this period.';
    const consequence = fresh ? `PELS uses the lower target of ${kw} until calendar coverage is available.` : target;
    const action = status.tariffNameListed === null
      ? 'PELS retries automatically. Review the tariff or turn off Lower target in peak hours.' : remedy;
    return { kind: 'uncovered', title: 'Peak-hours calendar unavailable', body: `${reason} ${consequence} ${action}` };
  }
  if (status.tariffNameListed === false) {
    return {
      kind: 'unlisted', title: 'Review your peak-hours tariff',
      body: `Your saved tariff is no longer available for selection. ${target} `
        + `PELS uses the lower target when calendar coverage ends. ${remedy}`,
    };
  }
  return null;
};

export const TARIFF_SAFE_PACE_COPY = {
  label: 'PELS starts this hour with a reduction threshold of',
  note: 'The threshold starts at the effective target minus the safety margin and adjusts as the hour progresses.',
};

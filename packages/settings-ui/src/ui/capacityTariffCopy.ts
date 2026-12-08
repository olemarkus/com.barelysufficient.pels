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

export const formatTariffCoverage = (status: PeakHoursTariffStatus, timeZone: string): string => {
  if (status.coverage.kind === 'uncovered') {
    return 'Calendar unavailable for this period. PELS applies the lower target whenever calendar coverage is missing.';
  }
  const end = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone,
  }).format(status.coverage.endsAtMs);
  return `Calendar available until ${end}. PELS applies the lower target after that unless more dates are published.`;
};

export const TARIFF_SAFE_PACE_COPY = {
  label: 'PELS starts this hour with a reduction threshold of',
  note: 'The threshold starts at the effective target minus the safety margin and adjusts as the hour progresses.',
};

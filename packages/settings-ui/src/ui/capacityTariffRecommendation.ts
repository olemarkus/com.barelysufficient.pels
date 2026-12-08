import type { CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import { resolveCapacityTariffNotice } from './capacityTariffCopy.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';
import { getShownCapacityTariffStatus, isCapacityTariffStatusFresh } from './capacityTariffControls.ts';
import { hasActivePeakHoursTarget } from './setupPathFacts.ts';

export const resolveCapacityTariffRecommendations = (
  status: CapacityTariffStatus | undefined, fresh: boolean, active: boolean,
): SetupRecommendation[] => {
  if (!active || status?.kind !== 'peakHours') return [];
  const notice = resolveCapacityTariffNotice(status, fresh);
  if (!notice) return [];
  const { companyOrgNo, tariffName } = status.selection;
  return [{
    id: `capacity-tariff:${JSON.stringify([companyOrgNo, tariffName, notice.kind])}`,
    version: 1,
    category: 'recommendation',
    title: notice.title,
    body: notice.body,
    actionLabel: 'Review tariff',
    target: { kind: 'panel', panelId: 'electricity-prices' },
  }];
};

/** Read from the accepted tariff and capacity facts, independently of price or device suggestions. */
export const readCapacityTariffRecommendations = (): SetupRecommendation[] => {
  const status = getShownCapacityTariffStatus();
  return resolveCapacityTariffRecommendations(
    status, isCapacityTariffStatusFresh(), status?.kind === 'peakHours' && hasActivePeakHoursTarget(),
  );
};

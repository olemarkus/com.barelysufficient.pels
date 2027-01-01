import { classifyMainPowerStatus, readMainPhaseLoad, readPlanStatusForUi } from '../../../lib/app/mainPowerReads';
import type { PelsHost } from '../../../lib/app/pelsHost';
import { MAIN_HOME_ID } from '../../../lib/utils/settingsKeys';
import type { SettingsUiPowerStatus } from '../../../packages/contracts/src/settingsUi/power';
import { headroomAvailableLabel, HEADROOM_WIDGET_COPY } from '../../../packages/shared-domain/src/headroomWidgetCopy';
import { layoutMeter } from '../../../packages/shared-domain/src/meterLayout';
import { groupPlanDevices } from '../../../packages/shared-domain/src/powerSituation/deviceGroups';
import { formatGaugeAmount, powerGauge } from '../../../packages/shared-domain/src/powerSituation/gauge';
import {
  resolvePressingSituation,
  type PowerSituation,
  type PowerSituationInput,
} from '../../../packages/shared-domain/src/powerSituation/situation';
import { resolvePriceLevelChip } from '../../../packages/shared-domain/src/priceLevelChips';
import type {
  HeadroomWidgetEmptyPayload,
  HeadroomWidgetPayload,
  HeadroomWidgetPriceChip,
  HeadroomWidgetReadyPayload,
} from './headroomWidgetTypes';

// The Available power widget's read: how much room there is now. While a limit
// presses it gives the Overview hero's answer and gauge, from the same plan
// snapshot the Overview shows.

const STALE_AFTER_MS = 90 * 1000;

const emptyPayload = (subtitle: string): HeadroomWidgetEmptyPayload => ({ state: 'empty', subtitle });

// A high price is amber here: red is the tile's alarm.
const resolvePriceChip = ({ priceLevel }: SettingsUiPowerStatus): HeadroomWidgetPriceChip | null => {
  const chip = resolvePriceLevelChip(priceLevel);
  return chip === null ? null : { label: chip.label, tone: chip.tone === 'warn' ? 'warn' : 'ok' };
};

const isStale = ({ lastPowerUpdate }: SettingsUiPowerStatus, nowMs: number): boolean => (
  lastPowerUpdate === undefined || lastPowerUpdate === null || nowMs - lastPowerUpdate > STALE_AFTER_MS
);

const buildReadyPayload = (
  { meta }: PowerSituationInput, softLimitKw: number, situation: PowerSituation | null,
): Omit<HeadroomWidgetReadyPayload, 'priceChip' | 'stale'> => {
  const gauge = situation?.gauge ?? powerGauge(meta);
  const alarming = situation?.needsOwner ?? false;
  return {
    state: 'ready',
    figure: formatGaugeAmount(gauge),
    unit: gauge.unit,
    limit: gauge.limit?.text ?? null,
    meter: gauge.limit === null ? null : layoutMeter({ value: gauge.amount, limit: gauge.limit.amount, alarming }),
    line: situation?.heading ?? headroomAvailableLabel(Math.max(0, softLimitKw - meta.totalKw)),
    alarming,
  };
};

export const buildHeadroomWidgetPayload = (host: PelsHost, nowMs: number): HeadroomWidgetPayload => {
  // Before the first plan of this run there is no plan service to ask either.
  if (readPlanStatusForUi(host, MAIN_HOME_ID).state === 'absent') {
    return emptyPayload(HEADROOM_WIDGET_COPY.noDataSubtitle);
  }
  const plan = host.getLatestPlanSnapshotForUi();
  const meta = plan?.meta;
  if (meta?.operatingMode === 'price_only') return emptyPayload(HEADROOM_WIDGET_COPY.powerLimitsOffSubtitle);
  // A home whose measurement was cleared (meter swap, corrupt restore) is never
  // shown the previous figures as current, not even for the first 90 seconds.
  const read = classifyMainPowerStatus(host);
  if (meta === undefined || read.state !== 'live') return emptyPayload(HEADROOM_WIDGET_COPY.noDataSubtitle);
  // Nothing derived from an unmeasured plan is honest to draw, not even dimmed
  // (owner ruling 2026-09-02; the Overview hero draws nothing then either).
  if (!meta.powerIsMeasured) return emptyPayload(HEADROOM_WIDGET_COPY.noReadingsSubtitle);
  if (meta.softLimitKw === null) return emptyPayload(HEADROOM_WIDGET_COPY.powerLimitsOffSubtitle);

  const input: PowerSituationInput = {
    meta,
    devices: plan?.devices ?? [],
    phaseLoad: readMainPhaseLoad(host),
    dryRun: host.getCapacityScalars().dryRun,
  };
  const priceChip = resolvePriceChip(read.status);
  // An old reading keeps its figures, dimmed, and withdraws every claim about now.
  if (isStale(read.status, nowMs)) {
    return {
      ...buildReadyPayload(input, meta.softLimitKw, null),
      line: HEADROOM_WIDGET_COPY.notCurrentNote,
      priceChip,
      stale: true,
    };
  }
  const situation = resolvePressingSituation(input, groupPlanDevices(input.devices, input.dryRun));
  return { ...buildReadyPayload(input, meta.softLimitKw, situation), priceChip, stale: false };
};

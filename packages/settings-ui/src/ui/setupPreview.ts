import type { ContinuousBatteryPlanRead } from '../../../contracts/src/continuousBatteryPlan.ts';
import { loadContinuousBatteryPlan } from './deviceDetail/continuousBatteryPlanTransport.ts';
import { batterySetupPreview } from './setupBatteryPriceSchedule.ts';
import { supportsTemperatureControlDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../../shared-domain/src/targetCapabilities.ts';
import { isHomeBatteryDeviceId, state } from './state.ts';
import type { SettingsUiPlanPayload } from '../../../contracts/src/settingsUi/plan.ts';
import {
  SETTINGS_UI_DEVICES_PATH, SETTINGS_UI_PLAN_PATH, SETTINGS_UI_PRICES_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import type { SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import { getApiReadModel, invalidateApiCache } from './homey.ts';
import { currentPricePeriod, resolveLiveSummarySignals } from './livePriceSignals.ts';
import { readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { hasEnrolledPriceJob, isPriceOnlySetupJob, readSetupPriceBatteryConfig } from './setupPathFacts.ts';
import { currentMainPlan, isMainPriceOnly, readMainOperatingMode } from './operatingMode.ts';
import { resolveDisplayPlanDeviceSnapshot } from './planLiveData.ts';
import { parsePlanSnapshot } from './planSnapshotParse.ts';
import type { PlanDeviceSnapshot, PlanSnapshot } from './planTypes.ts';
import { getPricesReadModel } from './prices.ts';

export type SetupPreview = {
  plan: PlanSnapshot | null;
  prices: SettingsUiPricesPayload | null;
  batteries: ReadonlyMap<string, ContinuousBatteryPlanRead | undefined>;
};

const loadBatteryPreviews = async (): Promise<SetupPreview['batteries']> => {
  const managed = readMainHomeManagedDevices();
  if (!isMainPriceOnly() || managed.state !== 'ready') return new Map();
  const batteries = managed.devices.filter((device) => isHomeBatteryDeviceId(device.id) && isPriceOnlySetupJob(device));
  return new Map(await Promise.all(batteries.map(async ({ id }) => (
    [id, await loadContinuousBatteryPlan(id).catch(() => undefined)] as const
  ))));
};

const currentBatteryReads = (
  reads: PromiseSettledResult<SetupPreview['batteries']>, prices: SetupPreview['prices'], start: number,
  generation: number | undefined,
): SetupPreview['batteries'] => {
  if (reads.status !== 'fulfilled' || !reads.value.size || !prices) return new Map();
  const mode = readMainOperatingMode();
  if (mode?.mode !== 'price_only' || generation !== mode.generation) return new Map();
  const period = currentPricePeriod(prices.priceTimeline, start);
  return period && period === currentPricePeriod(prices.priceTimeline, Date.now()) ? reads.value : new Map();
};

export const loadSetupPreview = async (): Promise<SetupPreview> => {
  const start = Date.now();
  const mode = readMainOperatingMode();
  const [plan, priceRead, batteries] = await Promise.allSettled([
    getApiReadModel<SettingsUiPlanPayload>(SETTINGS_UI_PLAN_PATH),
    isMainPriceOnly() ? getPricesReadModel() : Promise.resolve(null),
    loadBatteryPreviews(),
  ]);
  const prices = priceRead.status === 'fulfilled' ? priceRead.value : null;
  return {
    plan: plan.status === 'fulfilled' ? parsePlanSnapshot(plan.value.plan) : null, prices,
    batteries: currentBatteryReads(batteries, prices, start, mode?.generation),
  };
};

const previewPlan = (preview: SetupPreview): PlanSnapshot | null => {
  const plan = currentMainPlan(preview.plan);
  if (!isMainPriceOnly() || !plan) return plan;
  const now = Date.now();
  const period = preview.prices && currentPricePeriod(preview.prices.priceTimeline, now);
  if (!period || typeof plan.generatedAtMs !== 'number') return null;
  const start = Date.parse(period.startsAt);
  return plan.generatedAtMs >= start && plan.generatedAtMs < start + period.durationMinutes * 60_000 ? plan : null;
};

const batteryDecision = (preview: SetupPreview, id: string) => {
  const config = readSetupPriceBatteryConfig(id);
  return config && batterySetupPreview(config, preview.batteries.get(id), Date.now());
};

const devicePreviewText = (row: PlanDeviceSnapshot): string => {
  const { status } = resolveDisplayPlanDeviceSnapshot(row, Date.now());
  const target = isMainPriceOnly() ? status.targetDetail ?? status.factText : null;
  return [status.label, target, status.reason?.text].filter(Boolean).join(' · ');
};

const configuredJobPreview = (
  device: SettingsUiDeviceListItem, row: PlanDeviceSnapshot | undefined, preview: SetupPreview,
) => {
  if (isHomeBatteryDeviceId(device.id)) {
    return batteryDecision(preview, device.id) ?? { text: 'Waiting for the battery price schedule.', ready: false };
  }
  if (row?.available === false || row?.status.kind === 'unavailable') {
    return { text: row.status.reason?.text ?? 'Waiting for this device to report.', ready: false };
  }
  if (!row?.priceOnlyJob || !hasEnrolledPriceJob(device, row.priceOnlyJob)) {
    return { text: 'Waiting for a current price plan for this device.', ready: false };
  }
  return { text: devicePreviewText(row), ready: true };
};

export const priceJobPreviews = (preview: SetupPreview) => {
  const managed = readMainHomeManagedDevices();
  const plan = previewPlan(preview);
  const result = new Map<string, { text: string; ready: boolean }>();
  if (!isMainPriceOnly() || managed.state !== 'ready') return result;
  const rows = new Map(plan?.devices?.map(row => [row.id, row]));
  for (const device of managed.devices.filter(isPriceOnlySetupJob)) {
    result.set(device.id, plan ? configuredJobPreview(device, rows.get(device.id), preview)
      : { text: 'Waiting for the current period’s price plan.', ready: false });
  }
  return result;
};

export const previewStatuses = (preview: SetupPreview): Map<string, string> => {
  const statuses = new Map((previewPlan(preview)?.devices ?? []).map(row => [row.id, devicePreviewText(row)]));
  for (const [id, decision] of priceJobPreviews(preview)) statuses.set(id, decision.text);
  return statuses;
};

export const previewPrices = (prices: SettingsUiPricesPayload | null, now: number): string | null => {
  if (!prices || prices.priceTimeline.state !== 'ready') return null;
  const timeline = prices.priceTimeline;
  const current = currentPricePeriod(timeline, now);
  if (!current) return null;
  const price = resolveLiveSummarySignals(prices.combinedPrices, timeline, now).priceText;
  if (!price) return null;
  const currentEnd = Date.parse(current.startsAt) + current.durationMinutes * 60_000;
  const next = timeline.periods.find((period) => Date.parse(period.startsAt) === currentEnd);
  const nowLine = `Electricity is ${current.level} now · ${price}`;
  if (!next) return nowLine;
  const time = new Date(next.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const nextPrice = resolveLiveSummarySignals(prices.combinedPrices, timeline, currentEnd).priceText;
  return `${nowLine}. At ${time} electricity is ${next.level} · ${nextPrice}.`;
};

export const canStartFromPreview = (preview: SetupPreview): boolean => (
  [...priceJobPreviews(preview).values()].some(({ ready }) => ready)
);

/** Record the exact generation and native price period reviewed before the start action begins. */
export const reviewedPricePeriod = (preview: SetupPreview): string | null => {
  const meta = previewPlan(preview)?.meta;
  const period = preview.prices && currentPricePeriod(preview.prices.priceTimeline, Date.now());
  if (meta?.operatingMode !== 'price_only' || !period) return null;
  return JSON.stringify([meta.generation, period.startsAt, period.durationMinutes, period.importPrice, period.level]);
};

export const loadFreshSetupPreview = (): Promise<SetupPreview> => {
  invalidateApiCache(SETTINGS_UI_PLAN_PATH);
  invalidateApiCache(SETTINGS_UI_PRICES_PATH);
  invalidateApiCache(SETTINGS_UI_DEVICES_PATH);
  return loadSetupPreview();
};

export const requireReviewedPricePeriod = (expected: string | null, preview: SetupPreview): void => {
  if (expected === null || expected !== reviewedPricePeriod(preview) || !canStartFromPreview(preview)) {
    throw new Error('Prices, device readiness or home control changed. Review the current preview and try again.');
  }
};

export const readReviewTarget = (device: SettingsUiDeviceListItem, mode: string | null): string[] => {
  if (mode === null || !supportsTemperatureControlDevice(device)) return [];
  const saved = state.modeTargets[mode]?.[device.id];
  if (saved === undefined) return [];
  const target = normalizeTargetCapabilityValue({ target: getPrimaryTargetCapability(device.targets), value: saved });
  return [`Mode target: ${target} °C`];
};

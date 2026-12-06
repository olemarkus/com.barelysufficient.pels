import type { ContinuousBatteryPlanRead } from '../../../contracts/src/continuousBatteryPlan.ts';
import { loadContinuousBatteryPlan } from './deviceDetail/continuousBatteryPlanTransport.ts';
import { batterySetupPreview } from './setupBatteryPriceSchedule.ts';
import { supportsTemperatureControlDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../../shared-domain/src/targetCapabilities.ts';
import { isHomeBatteryDeviceId, state } from './state.ts';
import type { SettingsUiPlanPayload } from '../../../contracts/src/settingsUi/plan.ts';
import { SETTINGS_UI_PLAN_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import type { SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import { getApiReadModel } from './homey.ts';
import { currentPricePeriod, resolveLiveSummarySignals } from './livePriceSignals.ts';
import { readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { isPriceOnlySetupJob, readSetupPriceBatteryConfig } from './setupPathFacts.ts';
import { currentMainPlan, isMainPriceOnly } from './operatingMode.ts';
import { resolveDisplayPlanDeviceSnapshot } from './planLiveData.ts';
import { parsePlanSnapshot } from './planSnapshotParse.ts';
import type { PlanSnapshot } from './planTypes.ts';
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

export const loadSetupPreview = async (): Promise<SetupPreview> => {
  const [plan, prices, batteries] = await Promise.allSettled([
    getApiReadModel<SettingsUiPlanPayload>(SETTINGS_UI_PLAN_PATH),
    isMainPriceOnly() ? getPricesReadModel() : Promise.resolve(null),
    loadBatteryPreviews(),
  ]);
  return {
    plan: plan.status === 'fulfilled' ? parsePlanSnapshot(plan.value.plan) : null,
    prices: prices.status === 'fulfilled' ? prices.value : null,
    batteries: batteries.status === 'fulfilled' ? batteries.value : new Map(),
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

export const previewStatuses = (preview: SetupPreview): Map<string, string> => {
  const plan = previewPlan(preview);
  if (!plan) return new Map();
  const statuses = new Map((plan.devices ?? []).map((device) => {
    const display = resolveDisplayPlanDeviceSnapshot(device, Date.now());
    const target = isMainPriceOnly() ? display.status.targetDetail ?? display.status.factText : null;
    const text = [display.status.label, target, display.status.reason?.text].filter(Boolean).join(' · ');
    return [device.id, text] as const;
  }));
  for (const id of preview.batteries.keys()) {
    statuses.set(id, batteryDecision(preview, id)?.text ?? 'Waiting for the battery price schedule.');
  }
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

export const canStartFromPreview = (preview: SetupPreview): boolean => {
  const plan = previewPlan(preview);
  if (!plan) return false;
  const decisions = plan.devices ?? [];
  const managed = readMainHomeManagedDevices();
  if (managed.state !== 'ready' || previewPrices(preview.prices, Date.now()) === null) return false;
  const configured = managed.devices.filter(isPriceOnlySetupJob);
  const available = new Set(decisions.filter((row) => row.available && row.status.kind !== 'unavailable')
    .map(({ id }) => id));
  return configured.length > 0 && configured.every(({ id }) => (
    isHomeBatteryDeviceId(id) ? batteryDecision(preview, id)?.ready === true : available.has(id)
  ));
};

export const readReviewTarget = (device: SettingsUiDeviceListItem, mode: string | null): string[] => {
  if (mode === null || !supportsTemperatureControlDevice(device)) return [];
  const saved = state.modeTargets[mode]?.[device.id];
  if (saved === undefined) return [];
  const target = normalizeTargetCapabilityValue({ target: getPrimaryTargetCapability(device.targets), value: saved });
  return [`Mode target: ${target} °C`];
};

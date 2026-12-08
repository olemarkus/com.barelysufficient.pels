import type { PriceSchemeSetting, SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import {
  CAPACITY_TARIFF, EXPORT_PRICE_ENABLED, EXPORT_SPOT_FACTOR, PRICE_MIN_DIFF_ORE, PRICE_SCHEME,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { resolveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { getSettingFresh, invalidateApiCache, invalidateSettingCache, setSetting } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { showToast, showToastError } from './toast.ts';
import { SETTINGS_UI_PRICES_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { crossesPriceUnitBoundary } from '../../../shared-domain/src/settings/exportPriceSchemeChange.ts';
import {
  applyExportSchemeChangePlan, resolveExportSchemeChangePlan,
} from './exportPriceSettings.ts';
import { readPriceSchemeInForce, savePriceScheme } from './priceSettingsPersistence.ts';
import type { PriceConfigState } from './priceConfigTypes.ts';
import { createSerializedAsyncRunner } from './deviceDetail/settingsWrite.ts';

type ConfirmDialog = HTMLElement & { open: boolean; returnValue: string; show: () => void };

const confirmPriceSourceChange = async (
  previous: PriceSchemeSetting, next: PriceSchemeSetting,
): Promise<boolean> => {
  if (previous !== 'sweden' || next === 'sweden') return true;
  const saved = resolveCapacityTariffSelection(await getSettingFresh(CAPACITY_TARIFF));
  if (saved?.kind !== 'peakHours') return true;
  const dialog = document.querySelector<ConfirmDialog>('#sweden-price-source-confirm');
  if (!dialog || dialog.open) return false;
  dialog.returnValue = '';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.show();
  });
};

const priceSourceCurrency = (
  scheme: PriceSchemeSetting, prices: SettingsUiPricesPayload | null,
): string | null => {
  if (scheme === 'homey') return prices?.homeyCurrency ?? null;
  if (scheme === 'powerhour') return prices?.powerhourCurrency ?? null;
  return null;
};

/** Clear the target before a tariff/source change can apply it to a different contract. */
export const saveWithoutPeakHoursTarget = async (write: () => Promise<void>): Promise<void> => {
  const saved = resolveCapacityTariffSelection(await getSettingFresh(CAPACITY_TARIFF));
  if (saved?.kind !== 'peakHours') { await write(); return; }
  await setSetting(CAPACITY_TARIFF, { kind: 'none' });
  try { await write(); } catch (error) {
    await setSetting(CAPACITY_TARIFF, saved)
      .catch((rollbackError) => (
        logSettingsError('Could not restore the peak hours target', rollbackError, 'priceConfig')
      ));
    throw error;
  }
};

type SourceChangeContext = {
  readConfig: () => PriceConfigState;
  patchConfig: (patch: Partial<PriceConfigState>) => void;
  readPrices: () => SettingsUiPricesPayload | null;
  savePriceSettings: () => Promise<void>;
  refresh: (previous: PriceSchemeSetting, next: PriceSchemeSetting) => Promise<void>;
  repaint: () => void;
  askForSuggestion: () => Promise<void>;
};

const AMOUNT_SAVE_ERROR = 'Failed to save price settings. If this keeps happening, send a diagnostics report.';

const restoreAmount = (key: string, value: number | boolean): Promise<void> => (
  setSetting(key, value).catch((error) => logSettingsError('Failed to restore a price setting', error, 'priceConfig'))
);

const commitPriceSource = async (next: PriceSchemeSetting): Promise<void> => {
  try {
    await savePriceScheme(next);
  } catch (error) {
    // The write can land before the bridge reports failure. Confirm its result
    // before restoring amounts or a target the previous source was using.
    const saved = await getSettingFresh(PRICE_SCHEME).catch(async (readError) => {
      await logSettingsError('Could not check the result of the price source write', readError, 'priceConfig');
      throw error;
    });
    if (saved !== next) throw error;
    invalidateSettingCache(PRICE_SCHEME);
  }
};

const saveSourceWithAmounts = async (
  ctx: SourceChangeContext, previous: PriceSchemeSetting, next: PriceSchemeSetting,
): Promise<string> => {
  const { exportPriceEnabled, exportSpotFactor, exportFixed, minDiffOre } = ctx.readConfig();
  const prices = ctx.readPrices();
  const currencies = { previous: priceSourceCurrency(previous, prices), next: priceSourceCurrency(next, prices) };
  const plan = previous === next ? 'none'
    : resolveExportSchemeChangePlan(previous, next, exportPriceEnabled, exportSpotFactor, exportFixed, currencies);
  const resetMinDiff = (next === 'sweden' || previous === 'sweden') && minDiffOre !== 0
    && crossesPriceUnitBoundary(previous, next, currencies);

  // The scheme write commits the new source. Leaving Sweden also removes its
  // tariff, so settle amounts that can be restored before committing the source.
  const save = () => commitPriceSource(next);
  try {
    const { patch, toast } = await applyExportSchemeChangePlan(plan);
    if (resetMinDiff) await setSetting(PRICE_MIN_DIFF_ORE, 0);
    if (previous === 'sweden' && next !== 'sweden') await saveWithoutPeakHoursTarget(save);
    else await save();
    ctx.patchConfig(resetMinDiff ? { ...patch, minDiffOre: 0 } : patch);
    return toast;
  } catch (error) {
    if (plan === 'disable_export') await restoreAmount(EXPORT_PRICE_ENABLED, exportPriceEnabled);
    if (plan === 'normalize_share') await restoreAmount(EXPORT_SPOT_FACTOR, exportSpotFactor);
    if (resetMinDiff) await restoreAmount(PRICE_MIN_DIFF_ORE, minDiffOre);
    throw error;
  }
};

const persistSourceChange = async (
  ctx: SourceChangeContext, previous: PriceSchemeSetting, next: PriceSchemeSetting,
): Promise<void> => {
  let toast: string;
  try {
    await ctx.savePriceSettings();
    toast = await saveSourceWithAmounts(ctx, previous, next);
  } catch (error) {
    if (ctx.readConfig().priceScheme === next) ctx.patchConfig({ priceScheme: previous });
    ctx.repaint();
    await logSettingsError('Failed to save price source', error, 'priceConfig');
    await showToastError(error, AMOUNT_SAVE_ERROR);
    return;
  }
  invalidateApiCache(SETTINGS_UI_PRICES_PATH);
  try {
    await ctx.refresh(previous, next);
    ctx.repaint();
    await showToast(toast, 'ok');
    await ctx.askForSuggestion();
  } catch (error) {
    ctx.repaint();
    await logSettingsError('Failed to refresh after saving the price source', error, 'priceConfig');
    await showToastError(error, 'Price source saved. Refresh prices to see the updated settings.');
  }
};

export const createPriceSourceChangeHandler = (ctx: SourceChangeContext) => {
  const serialize = createSerializedAsyncRunner();
  return (scheme: PriceSchemeSetting): Promise<void> => serialize(async () => {
    let previous: PriceSchemeSetting;
    try {
      previous = await readPriceSchemeInForce();
      if (!(await confirmPriceSourceChange(previous, scheme))) { ctx.repaint(); return; }
    } catch (error) {
      ctx.repaint();
      await showToastError(error, 'Could not check the saved price source or peak hours target.');
      return;
    }
    ctx.patchConfig({ priceScheme: scheme });
    ctx.repaint();
    await persistSourceChange(ctx, previous, scheme);
  });
};

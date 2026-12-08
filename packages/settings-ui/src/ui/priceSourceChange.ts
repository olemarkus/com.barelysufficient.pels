import type { PriceSchemeSetting, SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import { CAPACITY_TARIFF, PRICE_MIN_DIFF_ORE } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { resolveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { getSettingFresh, invalidateApiCache, setSetting } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { showToast, showToastError } from './toast.ts';
import { SETTINGS_UI_PRICES_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { crossesPriceUnitBoundary } from '../../../shared-domain/src/settings/exportPriceSchemeChange.ts';
import {
  applyExportSchemeChangePlan, recoverFromSchemeChangeFailure, resolveExportSchemeChangePlan,
} from './exportPriceSettings.ts';
import { readPriceSchemeInForce, savePriceScheme } from './priceSettingsPersistence.ts';
import type { PriceConfigState } from './priceConfigTypes.ts';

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
  refresh: () => Promise<void>;
  repaint: () => void;
  askForSuggestion: () => Promise<void>;
};

const AMOUNT_SAVE_ERROR = 'Failed to save price settings. If this keeps happening, send a diagnostics report.';

const readPreviousScheme = async (
  ctx: SourceChangeContext, next: PriceSchemeSetting, shown: PriceSchemeSetting,
): Promise<PriceSchemeSetting | null> => {
  try { return await readPriceSchemeInForce(); } catch (error) {
    if (ctx.readConfig().priceScheme === next) ctx.patchConfig({ priceScheme: shown });
    ctx.repaint();
    await logSettingsError('Failed to read the price source in force', error, 'priceConfig');
    await showToastError(error, AMOUNT_SAVE_ERROR);
    return null;
  }
};

const settleSourceAmounts = async (
  ctx: SourceChangeContext, previous: PriceSchemeSetting, next: PriceSchemeSetting,
): Promise<string> => {
  const { exportPriceEnabled, exportSpotFactor, exportFixed, minDiffOre } = ctx.readConfig();
  const prices = ctx.readPrices();
  const currencies = { previous: priceSourceCurrency(previous, prices), next: priceSourceCurrency(next, prices) };
  const plan = previous === next ? 'none'
    : resolveExportSchemeChangePlan(previous, next, exportPriceEnabled, exportSpotFactor, exportFixed, currencies);
  const { patch, toast } = await applyExportSchemeChangePlan(plan);
  ctx.patchConfig(patch);
  if ((next === 'sweden' || previous === 'sweden') && minDiffOre !== 0
    && crossesPriceUnitBoundary(previous, next, currencies)) {
    await setSetting(PRICE_MIN_DIFF_ORE, 0);
    ctx.patchConfig({ minDiffOre: 0 });
  }
  return toast;
};

const persistSourceChange = async (
  ctx: SourceChangeContext, previous: PriceSchemeSetting, scheme: PriceSchemeSetting,
): Promise<boolean> => {
  let schemePersisted = false;
  try {
    await ctx.savePriceSettings();
    const save = () => savePriceScheme(scheme);
    if (previous === 'sweden' && scheme !== 'sweden') await saveWithoutPeakHoursTarget(save);
    else await save();
    schemePersisted = true;
    invalidateApiCache(SETTINGS_UI_PRICES_PATH);
    const toast = await settleSourceAmounts(ctx, previous, scheme);
    await ctx.refresh();
    ctx.repaint();
    await showToast(toast, 'ok');
    return true;
  } catch (error) {
    const rolled = await recoverFromSchemeChangeFailure({
      scheme, currentScheme: ctx.readConfig().priceScheme, previousScheme: previous, schemePersisted,
    });
    if (rolled) ctx.patchConfig({ priceScheme: previous });
    ctx.repaint();
    await logSettingsError('Failed to save price scheme', error, 'priceConfig');
    await showToastError(error, AMOUNT_SAVE_ERROR);
    return false;
  }
};

export const createPriceSourceChangeHandler = (ctx: SourceChangeContext) => async (scheme: PriceSchemeSetting) => {
  const shown = ctx.readConfig().priceScheme;
  try {
    if (!(await confirmPriceSourceChange(shown, scheme))) { ctx.repaint(); return; }
  } catch (error) {
    await showToastError(error, 'Could not check the saved peak hours target.');
    ctx.repaint();
    return;
  }
  ctx.patchConfig({ priceScheme: scheme });
  ctx.repaint();
  const previous = await readPreviousScheme(ctx, scheme, shown);
  // Location advice cannot undo a successfully saved source.
  if (previous && await persistSourceChange(ctx, previous, scheme)) await ctx.askForSuggestion();
};

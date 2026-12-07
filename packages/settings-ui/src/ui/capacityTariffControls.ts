import type { CapacityTariffSelection, CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import {
  goteborgChargeableTargetKw,
  resolveCapacityTariffSelection,
} from '../../../shared-domain/src/settings/capacityTariff.ts';
import { formatTariffCoverage, formatTariffNextTransition } from './capacityTariffCopy.ts';
import {
  type MdButtonElement,
  type MdFilledSelectElement,
  type MdFilledTextFieldElement,
  settingsCapacityLimitInput,
  settingsCapacityMarginInput,
} from './dom.ts';
import { getHomeyTimezone, setSetting } from './homey.ts';
import { CAPACITY_TARIFF } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { showToast, showToastError } from './toast.ts';
import { formatHardCapKw } from './monthPeakHoldCopy.ts';

const tariff = document.querySelector<MdFilledSelectElement>('#settings-capacity-tariff');
const product = document.querySelector<MdFilledSelectElement>('#settings-capacity-tariff-product');
const target = document.querySelector<MdFilledTextFieldElement>('#settings-capacity-tariff-target');
const save = document.querySelector<MdButtonElement>('#settings-capacity-tariff-save');
const fields = document.getElementById('settings-capacity-tariff-fields');
const saveRow = document.getElementById('settings-capacity-tariff-save-row');
const readout = document.getElementById('settings-capacity-tariff-status');
const hint = document.getElementById('settings-capacity-tariff-hint');
const statusLabel = document.getElementById('settings-capacity-tariff-status-label');
const current = document.getElementById('settings-capacity-tariff-current');
const next = document.getElementById('settings-capacity-tariff-next');
const coverage = document.getElementById('settings-capacity-tariff-coverage');

let shownStatus: CapacityTariffStatus | undefined;
let statusFresh = false;
export const CAPACITY_TARIFF_STATUS_CHANGED = 'pels-capacity-tariff-status-changed';
let saving = false;

const selectionFromStatus = (status: CapacityTariffStatus): CapacityTariffSelection => (
  status.kind === 'goteborg' ? status.selection : status
);
export const getShownCapacityTariffStatus = (): CapacityTariffStatus | undefined => shownStatus;
export const isCapacityTariffStatusFresh = (): boolean => statusFresh;

const notifyStatusChange = (): void => {
  queueMicrotask(() => { document.dispatchEvent(new Event(CAPACITY_TARIFF_STATUS_CHANGED)); });
};

const showReadAvailability = (fresh: boolean): void => {
  statusFresh = fresh;
  if (hint) hint.textContent = fresh
    ? 'Choose a tariff to use a lower target during the hours when measured peaks are chargeable.'
    : 'Tariff status unavailable. Reopen Limits & safety to try again.';
  if (statusLabel) statusLabel.textContent = fresh ? 'Current effective target' : 'Last known effective target';
};

const selectionsEqual = (a: CapacityTariffSelection, b: CapacityTariffSelection): boolean => (
  a.kind === 'none' ? b.kind === 'none'
    : b.kind === 'goteborg' && a.productCode === b.productCode && a.chargeableLimitKw === b.chargeableLimitKw
);

const readDraft = (): CapacityTariffSelection | null => resolveCapacityTariffSelection({
  kind: tariff?.value,
  productCode: product?.value,
  chargeableLimitKw: Number(target?.value),
});

const repaintDraft = (): void => {
  const draft = readDraft();
  const dirty = shownStatus !== undefined
    && (draft === null || !selectionsEqual(draft, selectionFromStatus(shownStatus)));
  if (fields) fields.hidden = tariff?.value !== 'goteborg';
  if (saveRow) saveRow.hidden = !dirty;
  if (tariff) tariff.disabled = saving || shownStatus === undefined;
  if (product) product.disabled = saving;
  if (target) target.disabled = saving;
  if (save) save.disabled = saving || draft === null;
};

const resetDraft = (selection: CapacityTariffSelection): void => {
  if (tariff) tariff.value = selection.kind;
  if (product) product.value = selection.kind === 'goteborg' ? selection.productCode : 'unchosen';
  if (target) target.value = selection.kind === 'goteborg' ? String(selection.chargeableLimitKw) : '';
};

const paintReadout = (status: CapacityTariffStatus): void => {
  if (readout) readout.hidden = status.kind === 'none';
  if (status.kind === 'goteborg') {
    const timeZone = getHomeyTimezone();
    if (current) current.textContent = formatHardCapKw(status.currentLimitKw);
    if (next) next.textContent = formatTariffNextTransition(status, Date.now(), timeZone);
    if (coverage) coverage.textContent = formatTariffCoverage(status, timeZone);
  }
};

export const syncCapacityTariffStatus = (
  status: CapacityTariffStatus | undefined,
  confirmSelection = true,
): void => {
  if (status === undefined) {
    if (statusFresh) notifyStatusChange();
    showReadAvailability(false);
    return;
  }
  const newSelection = !shownStatus || !selectionsEqual(selectionFromStatus(status), selectionFromStatus(shownStatus));
  // A periodic status read may have started before a settings write. Only the
  // settings loader confirms a changed selection after the first accepted read.
  if (shownStatus && newSelection && !confirmSelection) return;
  const changed = !statusFresh || JSON.stringify(status) !== JSON.stringify(shownStatus);
  if (newSelection) resetDraft(selectionFromStatus(status));
  shownStatus = status;
  showReadAvailability(true);
  paintReadout(status);
  repaintDraft();
  if (changed) notifyStatusChange();
};

export const TARIFF_MARGIN_MESSAGE = 'Safety margin must be less than the effective target during chargeable hours.';

export const saveCapacityTariff = async (refresh: () => Promise<void>): Promise<void> => {
  const selection = readDraft();
  if (saving || shownStatus === undefined || selection === null
    || selectionsEqual(selection, selectionFromStatus(shownStatus))) return;
  const limit = Number(settingsCapacityLimitInput?.value);
  const margin = Number(settingsCapacityMarginInput?.value);
  if (selection.kind === 'goteborg' && Number.isFinite(limit) && Number.isFinite(margin)
    && margin >= goteborgChargeableTargetKw(limit, selection)) {
    await showToastError(new Error(TARIFF_MARGIN_MESSAGE), TARIFF_MARGIN_MESSAGE);
    return;
  }
  saving = true;
  repaintDraft();
  try {
    await setSetting(CAPACITY_TARIFF, selection);
    await refresh().catch(() => undefined);
    if (shownStatus && selectionsEqual(selection, selectionFromStatus(shownStatus))) {
      await showToast('Peak demand tariff saved.', 'ok');
    } else {
      await showToast('Tariff selection saved. Waiting for PELS to confirm.', 'default');
    }
  } catch (error) {
    await showToastError(error, 'Could not save the peak demand tariff.');
  } finally {
    saving = false;
    repaintDraft();
  }
};

export const initCapacityTariffControls = (refresh: () => Promise<void>): void => {
  tariff?.addEventListener('change', repaintDraft);
  product?.addEventListener('change', repaintDraft);
  target?.addEventListener('input', repaintDraft);
  save?.addEventListener('click', () => { void saveCapacityTariff(refresh); });
};

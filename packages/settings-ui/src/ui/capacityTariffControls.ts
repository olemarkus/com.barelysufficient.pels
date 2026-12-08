import type { CapacityTariffSelection, CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import {
  peakHoursTargetKw, resolveCapacityTariffSelection,
} from '../../../shared-domain/src/settings/capacityTariff.ts';
import { CAPACITY_TARIFF, MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { formatTariffCoverage, formatTariffNextTransition, resolveCapacityTariffNotice } from './capacityTariffCopy.ts';
import {
  type MdButtonElement, type MdFilledTextFieldElement, type MdSwitchElement,
  settingsCapacityEnabledInput, settingsCapacityLimitInput, settingsCapacityMarginInput,
} from './dom.ts';
import { getHomeyTimezone, setSetting } from './homey.ts';
import { showToast, showToastError } from './toast.ts';
import { formatHardCapKw } from './monthPeakHoldCopy.ts';
import { publishSetupPeakHoursTariffAvailable } from './setupPathFacts.ts';
import { getHomeScope, subscribeToHomeScope } from './homeScope.ts';
import { TARIFF_DRAFT_ERROR, trackSetupSave } from './setupJourneyState.ts';
import { state } from './state.ts';

const section = document.getElementById('settings-capacity-tariff-section');
const ordinaryLabel = document.getElementById('settings-capacity-limit-label');
const ordinaryHint = document.getElementById('settings-capacity-limit-hint');
const outsidePeakHint = document.getElementById('settings-capacity-outside-peak-hint');
const tariff = document.querySelector<MdSwitchElement>('#settings-capacity-tariff');
const target = document.querySelector<MdFilledTextFieldElement>('#settings-capacity-tariff-target');
const save = document.querySelector<MdButtonElement>('#settings-capacity-tariff-save');
const targetRow = document.getElementById('settings-capacity-tariff-target-row');
const saveRow = document.getElementById('settings-capacity-tariff-save-row');
const readout = document.getElementById('settings-capacity-tariff-status');
const hint = document.getElementById('settings-capacity-tariff-hint');
const statusLabel = document.getElementById('settings-capacity-tariff-status-label');
const current = document.getElementById('settings-capacity-tariff-current');
const next = document.getElementById('settings-capacity-tariff-next');
const peakHoursWindow = document.getElementById('settings-capacity-tariff-window');
const peakHours = document.getElementById('settings-capacity-tariff-peak-hours');
const coverage = document.getElementById('settings-capacity-tariff-coverage');
const listing = document.getElementById('settings-capacity-tariff-listing');

let enabled = false;
let peakLimitText = '';
let shownStatus: CapacityTariffStatus | undefined;
let statusFresh = false;
let saving = false;
let initialized = false;
export const CAPACITY_TARIFF_STATUS_CHANGED = 'pels-capacity-tariff-status-changed';
export const CAPACITY_TARIFF_DRAFT_CHANGED = 'pels-capacity-tariff-draft-changed';
export const TARIFF_MARGIN_MESSAGE = 'Safety margin must be less than the effective peak hours target.';

const selectionFromStatus = (status: CapacityTariffStatus): CapacityTariffSelection => (
  status.kind === 'peakHours' ? { kind: 'peakHours', peakLimitKw: status.selection.peakLimitKw } : { kind: 'none' }
);
export const getShownCapacityTariffStatus = (): CapacityTariffStatus | undefined => shownStatus;
export const isCapacityTariffStatusFresh = (): boolean => statusFresh;

const readDraft = (): CapacityTariffSelection | null => enabled
  ? resolveCapacityTariffSelection({ kind: 'peakHours', peakLimitKw: Number(peakLimitText) }) : { kind: 'none' };

const selectionsEqual = (left: CapacityTariffSelection, right: CapacityTariffSelection): boolean => (
  left.kind === 'none' ? right.kind === 'none' : right.kind === 'peakHours' && left.peakLimitKw === right.peakLimitKw
);

const draftDirty = (): boolean => {
  const draft = readDraft();
  return shownStatus !== undefined && (draft === null || !selectionsEqual(draft, selectionFromStatus(shownStatus)));
};

export const hasBlockingTariffDraft = (): boolean => (
  section?.hidden === false && settingsCapacityEnabledInput?.selected === true && draftDirty()
);

export const prepareTariffDraftForContinue = (): void => {
  if (hasBlockingTariffDraft()) throw new Error(TARIFF_DRAFT_ERROR);
};

const paintHint = (element: HTMLElement | null, message: string): void => {
  if (!element) return;
  if (element.textContent !== message) element.replaceChildren(message);
  element.toggleAttribute('hidden', !message);
};

const paintTargetLabel = (): void => {
  const split = section?.hidden === false && (enabled || shownStatus?.kind === 'peakHours');
  const label = split ? 'Outside peak hours target' : 'Target';
  if (ordinaryLabel) ordinaryLabel.textContent = label;
  if (ordinaryHint) ordinaryHint.hidden = split;
  if (outsidePeakHint) outsidePeakHint.hidden = !split;
  settingsCapacityLimitInput?.setAttribute('aria-label', label);
};

const paintPeakHoursWindow = (hidden: boolean): void => {
  const description = shownStatus && shownStatus.kind !== 'none' ? shownStatus.peakHoursDescription : null;
  if (peakHoursWindow) peakHoursWindow.hidden = hidden || !description;
  paintHint(peakHours, description ?? '');
};

const repaintDraft = (): void => {
  if (!section) return;
  const visible = shownStatus !== undefined && shownStatus.kind !== 'none';
  section.hidden = !visible || state.activePanel !== 'limits' || getHomeScope().selectedHomeId !== MAIN_HOME_ID;
  paintPeakHoursWindow(section.hidden);
  paintTargetLabel();
  if (tariff) {
    tariff.selected = enabled;
    tariff.disabled = saving || shownStatus === undefined || (!statusFresh && shownStatus.kind !== 'peakHours');
  }
  if (targetRow) targetRow.hidden = !enabled;
  if (target) target.disabled = saving;
  if (saveRow) saveRow.hidden = !draftDirty();
  if (save) save.disabled = saving || readDraft() === null;
};

const draftChanged = (): void => {
  repaintDraft();
  document.dispatchEvent(new Event(CAPACITY_TARIFF_DRAFT_CHANGED));
};

export const openPeakHoursTargetDraft = (): void => {
  if (shownStatus?.kind !== 'available' || !statusFresh || section?.hidden !== false
    || settingsCapacityEnabledInput?.selected !== true) return;
  enabled = true;
  draftChanged();
  target?.scrollIntoView({ block: 'center' });
  target?.focus({ preventScroll: true });
};

const resetDraft = (status: CapacityTariffStatus): void => {
  enabled = status.kind === 'peakHours';
  peakLimitText = status.kind === 'peakHours' ? String(status.selection.peakLimitKw) : '';
  if (target) target.value = peakLimitText;
};

const paintReadout = (status: CapacityTariffStatus, fresh: boolean): void => {
  if (readout) readout.hidden = status.kind !== 'peakHours';
  if (status.kind !== 'peakHours') return;
  const timeZone = getHomeyTimezone();
  if (statusLabel) statusLabel.textContent = fresh ? 'Current effective target' : 'Last known effective target';
  if (current) current.textContent = formatHardCapKw(status.currentLimitKw);
  if (next) next.textContent = formatTariffNextTransition(status, Date.now(), timeZone);
  paintHint(coverage, status.coverage.kind === 'covered' ? formatTariffCoverage(status, timeZone) : '');
  paintHint(listing, resolveCapacityTariffNotice(status, fresh)?.body ?? '');
};

const announceStatus = (): void => {
  queueMicrotask(() => { document.dispatchEvent(new Event(CAPACITY_TARIFF_STATUS_CHANGED)); });
};

const sameConfirmedSelection = (left: CapacityTariffStatus, right: CapacityTariffStatus): boolean => (
  left.kind === right.kind && (left.kind !== 'peakHours' || (right.kind === 'peakHours'
    && left.selection.companyOrgNo === right.selection.companyOrgNo
    && left.selection.tariffName === right.selection.tariffName
    && left.selection.peakLimitKw === right.selection.peakLimitKw))
);

export const syncCapacityTariffStatus = (status: CapacityTariffStatus | undefined, confirmSelection = true): void => {
  if (!status) {
    if (statusFresh) announceStatus();
    statusFresh = false;
    if (hint) hint.textContent = 'Tariff status unavailable. Reopen Limits & safety to try again.';
    if (shownStatus) paintReadout(shownStatus, false);
    repaintDraft();
    return;
  }
  const newSelection = !shownStatus || !sameConfirmedSelection(status, shownStatus);
  if (shownStatus && newSelection && !confirmSelection) return;
  const changed = !statusFresh || JSON.stringify(status) !== JSON.stringify(shownStatus);
  if (newSelection) resetDraft(status);
  shownStatus = status;
  statusFresh = true;
  if (hint) hint.textContent = 'Use a lower target during the peak hours of your selected Swedish tariff.';
  paintReadout(status, true);
  publishSetupPeakHoursTariffAvailable(status.kind === 'available');
  if (newSelection) draftChanged();
  else repaintDraft();
  if (changed) announceStatus();
};

const exceedsPeakTarget = (selection: CapacityTariffSelection): boolean => {
  if (selection.kind === 'none') return false;
  const limit = Number(settingsCapacityLimitInput?.value);
  const margin = Number(settingsCapacityMarginInput?.value);
  return Number.isFinite(limit) && Number.isFinite(margin) && margin >= peakHoursTargetKw(limit, selection);
};

export const saveCapacityTariff = async (refresh: () => Promise<void>): Promise<void> => {
  const selection = readDraft();
  if (saving || !section || section.hidden || !shownStatus || selection === null
    || (shownStatus.kind === 'available' && !statusFresh) || !draftDirty()) return;
  if (exceedsPeakTarget(selection)) {
    await showToastError(new Error(TARIFF_MARGIN_MESSAGE), TARIFF_MARGIN_MESSAGE);
    return;
  }
  saving = true;
  repaintDraft();
  try {
    await trackSetupSave(CAPACITY_TARIFF, () => setSetting(CAPACITY_TARIFF, selection));
    await refresh().catch(() => undefined);
    const confirmed = shownStatus && selectionsEqual(selection, selectionFromStatus(shownStatus));
    await showToast(confirmed ? 'Peak hours target saved.' : 'Peak hours target saved. Waiting for PELS to confirm.',
      confirmed ? 'ok' : 'default');
  } catch (error) {
    await showToastError(error, 'Could not save the peak hours target.');
  } finally {
    saving = false;
    repaintDraft();
  }
};

export const initCapacityTariffControls = (refresh: () => Promise<void>): void => {
  if (!section || initialized) return;
  initialized = true;
  tariff?.addEventListener('change', () => {
    if (saving) return;
    enabled = tariff.selected;
    draftChanged();
  });
  target?.addEventListener('input', () => {
    if (saving) return;
    peakLimitText = target.value;
    draftChanged();
  });
  save?.addEventListener('click', () => { void saveCapacityTariff(refresh); });
  document.addEventListener('pels:tab-shown', repaintDraft);
  subscribeToHomeScope(repaintDraft);
  repaintDraft();
};

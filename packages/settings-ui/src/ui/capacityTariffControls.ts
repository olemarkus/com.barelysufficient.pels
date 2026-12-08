import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import type {
  ActiveCapacityTariffSelection, CapacityTariffSelection, CapacityTariffStatus,
} from '../../../contracts/src/capacityTariff.ts';
import {
  peakHoursTargetKw,
  resolveCapacityTariffSelection,
} from '../../../shared-domain/src/settings/capacityTariff.ts';
import { formatTariffCoverage, formatTariffNextTransition, resolveCapacityTariffNotice } from './capacityTariffCopy.ts';
import {
  type MdButtonElement,
  type MdFilledSelectElement,
  type MdFilledTextFieldElement,
  type MdSwitchElement,
  settingsCapacityEnabledInput,
  settingsCapacityLimitInput,
  settingsCapacityMarginInput,
} from './dom.ts';
import { getHomeyTimezone, setSetting } from './homey.ts';
import { CAPACITY_TARIFF, MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { showToast, showToastError } from './toast.ts';
import { formatHardCapKw } from './monthPeakHoldCopy.ts';
import { readSetupMarket, onSetupPathChange } from './setupPathFacts.ts';
import { getHomeScope, isHomeScopeHealthy, subscribeToHomeScope } from './homeScope.ts';
import { state } from './state.ts';
import { TARIFF_DRAFT_ERROR } from './setupJourneyState.ts';
import { CapacityTariffDiscovery } from './capacityTariffDiscovery.ts';
import { paintTariffOptions, readTariffSelectValue } from './capacityTariffSelects.ts';

const section = document.getElementById('settings-capacity-tariff-section');
const ordinaryLabel = document.getElementById('settings-capacity-limit-label');
const ordinaryHint = document.getElementById('settings-capacity-limit-hint');
const outsidePeakHint = document.getElementById('settings-capacity-outside-peak-hint');
const tariff = document.querySelector<MdSwitchElement>('#settings-capacity-tariff');
const company = document.querySelector<MdFilledSelectElement>('#settings-capacity-tariff-company');
const tariffName = document.querySelector<MdFilledSelectElement>('#settings-capacity-tariff-name');
const target = document.querySelector<MdFilledTextFieldElement>('#settings-capacity-tariff-target');
const save = document.querySelector<MdButtonElement>('#settings-capacity-tariff-save');
const fields = document.getElementById('settings-capacity-tariff-fields');
const nameRow = document.getElementById('settings-capacity-tariff-name-row');
const targetRow = document.getElementById('settings-capacity-tariff-target-row');
const saveRow = document.getElementById('settings-capacity-tariff-save-row');
const readout = document.getElementById('settings-capacity-tariff-status');
const hint = document.getElementById('settings-capacity-tariff-hint');
const companyHint = document.getElementById('settings-capacity-tariff-company-hint');
const retryDirectory = document.querySelector<MdButtonElement>('#settings-capacity-tariff-company-retry');
const retryCompany = document.querySelector<MdButtonElement>('#settings-capacity-tariff-name-retry');
const nameHint = document.getElementById('settings-capacity-tariff-name-hint');
const statusLabel = document.getElementById('settings-capacity-tariff-status-label');
const current = document.getElementById('settings-capacity-tariff-current');
const next = document.getElementById('settings-capacity-tariff-next');
const peakHours = document.getElementById('settings-capacity-tariff-peak-hours');
const coverage = document.getElementById('settings-capacity-tariff-coverage');
const listing = document.getElementById('settings-capacity-tariff-listing');

type TariffDraft = {
  enabled: boolean;
  companyOrgNo: string;
  tariffName: string;
  peakLimitText: string;
};
const blankDraft = (): TariffDraft => ({ enabled: false, companyOrgNo: '', tariffName: '', peakLimitText: '' });
let draft = blankDraft();
let shownStatus: CapacityTariffStatus | undefined;
let statusFresh = false;
let saving = false;
let initialized = false;
let lastMarketIsSwedish: boolean | undefined;
let discovering = false;
const discovery = new CapacityTariffDiscovery(() => repaintDraft());
export const CAPACITY_TARIFF_STATUS_CHANGED = 'pels-capacity-tariff-status-changed';
export const CAPACITY_TARIFF_DRAFT_CHANGED = 'pels-capacity-tariff-draft-changed';

const selectionFromStatus = (status: CapacityTariffStatus): CapacityTariffSelection => (
  status.kind === 'peakHours' ? status.selection : status
);
export const getShownCapacityTariffStatus = (): CapacityTariffStatus | undefined => shownStatus;
export const isCapacityTariffStatusFresh = (): boolean => statusFresh;

const notifyStatusChange = (): void => {
  queueMicrotask(() => { document.dispatchEvent(new Event(CAPACITY_TARIFF_STATUS_CHANGED)); });
};

const showReadAvailability = (fresh: boolean): void => {
  statusFresh = fresh;
  if (hint) hint.textContent = fresh
    ? "Use a lower target during your grid tariff's peak hours."
    : 'Tariff status unavailable. Reopen Limits & safety to try again.';
  if (statusLabel) statusLabel.textContent = fresh ? 'Current effective target' : 'Last known effective target';
};

const sameIdentity = (a: ActiveCapacityTariffSelection, b: ActiveCapacityTariffSelection): boolean => (
  a.companyOrgNo === b.companyOrgNo && a.tariffName === b.tariffName
);
const selectionsEqual = (a: CapacityTariffSelection, b: CapacityTariffSelection): boolean => (
  a.kind === 'none' ? b.kind === 'none'
    : b.kind === 'peakHours' && sameIdentity(a, b) && a.peakLimitKw === b.peakLimitKw
);

const readDraft = (): CapacityTariffSelection | null => draft.enabled
  ? resolveCapacityTariffSelection({
    kind: 'peakHours', companyOrgNo: draft.companyOrgNo, tariffName: draft.tariffName,
    peakLimitKw: Number(draft.peakLimitText),
  })
  : { kind: 'none' };

const readSelectionForSave = (): CapacityTariffSelection | null => {
  const selection = readDraft();
  if (selection?.kind !== 'peakHours') return selection;
  // An already saved identity remains editable/removable during an outage. A
  // new identity must come from both of the currently successful catalogue reads.
  if (shownStatus?.kind === 'peakHours' && sameIdentity(selection, shownStatus.selection)) return selection;
  const directory = discovery.directory;
  const companyRead = discovery.company?.read;
  return discovering && directory.state === 'ready'
    && directory.value.companies.some((entry) => entry.companyOrgNo === selection.companyOrgNo)
    && companyRead?.state === 'ready' && companyRead.value.companyOrgNo === selection.companyOrgNo
    && companyRead.value.tariffs.some((entry) => entry.tariffName === selection.tariffName)
    ? selection : null;
};

const paintHint = (element: HTMLElement | null, message: string): void => {
  if (!element) return;
  if (element.textContent !== message) element.replaceChildren(message);
  element.toggleAttribute('hidden', message === '');
};

const directoryMessage = (): string => {
  const { state: readState, value } = discovery.directory;
  if (readState === 'loading') return 'Loading grid companies… You can wait or turn off Lower target in peak hours.';
  if (readState !== 'ready') return 'Grid company list unavailable.';
  if (value.companies.length === 0) return 'No grid companies are listed. Turn off Lower target in peak hours.';
  return '';
};

const companyMessage = (): string => {
  const read = discovery.company?.organization === draft.companyOrgNo ? discovery.company.read : null;
  if (read?.state === 'loading') return 'Loading tariffs… You can wait or turn off Lower target in peak hours.';
  if (read?.state !== 'ready') return 'Tariff list unavailable.';
  if (read.value.tariffs.length === 0) {
    return 'No tariff with peak hours is available for this grid company. '
      + 'Choose another grid company or turn off Lower target in peak hours.';
  }
  return '';
};

const paintCompanyOptions = (): void => {
  const entries = discovery.directory.value?.companies ?? [];
  paintTariffOptions(company, entries.map((entry) => ({ value: entry.companyOrgNo, label: entry.companyName })),
    { value: draft.companyOrgNo, label: `Selected grid company (${draft.companyOrgNo})` },
    'Choose a grid company', repaintDraft);
  if (company) {
    company.disabled = saving || !discovering || discovery.directory.state !== 'ready' || entries.length === 0;
  }
  if (retryDirectory) {
    retryDirectory.hidden = !discovering || discovery.directory.state !== 'unavailable';
    retryDirectory.disabled = saving;
  }
  paintHint(companyHint, directoryMessage());
};

const paintNameOptions = (): void => {
  const read = discovery.company?.organization === draft.companyOrgNo ? discovery.company.read : null;
  const entries = read?.value?.tariffs ?? [];
  paintTariffOptions(tariffName, entries.map((entry) => ({ value: entry.tariffName, label: entry.tariffName })),
    { value: draft.tariffName, label: draft.tariffName }, 'Choose a tariff', repaintDraft);
  if (tariffName) tariffName.disabled = saving || !discovering || read?.state !== 'ready' || entries.length === 0;
  if (retryCompany) {
    retryCompany.hidden = !discovering || read?.state !== 'unavailable';
    retryCompany.disabled = saving;
  }
  paintHint(nameHint, companyMessage());
};

const tariffDraftDirty = (): boolean => {
  const selection = readDraft();
  return shownStatus !== undefined
    && (selection === null || !selectionsEqual(selection, selectionFromStatus(shownStatus)));
};

type TariffDraftDisposition = 'none' | 'pending' | 'discardToOrdinary' | 'discardToSaved';

const catalogueBlocksDraft = (): boolean => {
  const directory = discovery.directory;
  if (directory.state === 'unavailable') return true;
  if (directory.state === 'ready' && (directory.value.companies.length === 0
    || (draft.companyOrgNo && !directory.value.companies.some((entry) => entry.companyOrgNo === draft.companyOrgNo)))) {
    return true;
  }
  const read = discovery.company?.organization === draft.companyOrgNo ? discovery.company.read : null;
  return read?.state === 'unavailable' || (read?.state === 'ready' && (read.value.tariffs.length === 0
    || (Boolean(draft.tariffName) && !read.value.tariffs.some((entry) => entry.tariffName === draft.tariffName))));
};

export const readCapacityTariffDraftDisposition = (): TariffDraftDisposition => {
  if (section?.hidden !== false || settingsCapacityEnabledInput?.selected !== true
    || !shownStatus || !tariffDraftDirty()) return 'none';
  // A saved identity remains editable through catalogue failures. Only a
  // blocked new or replacement identity may be discarded to continue setup.
  const sameSavedIdentity = shownStatus.kind === 'peakHours'
    && shownStatus.selection.companyOrgNo === draft.companyOrgNo
    && shownStatus.selection.tariffName === draft.tariffName;
  if (saving || !draft.enabled || sameSavedIdentity || !discovering || !catalogueBlocksDraft()) return 'pending';
  return shownStatus.kind === 'peakHours' ? 'discardToSaved' : 'discardToOrdinary';
};

export const hasBlockingTariffDraft = (): boolean => readCapacityTariffDraftDisposition() === 'pending';

export const formatTariffContinueLabel = (usualLabel: string): string => {
  const disposition = readCapacityTariffDraftDisposition();
  if (disposition === 'discardToOrdinary') return 'Continue with ordinary target';
  return disposition === 'discardToSaved' ? 'Continue with saved tariff' : usualLabel;
};

let lastDisposition: TariffDraftDisposition = 'none';
const notifyDraftChange = (): void => {
  const disposition = readCapacityTariffDraftDisposition();
  if (disposition === lastDisposition) return;
  lastDisposition = disposition;
  queueMicrotask(() => { document.dispatchEvent(new Event(CAPACITY_TARIFF_DRAFT_CHANGED)); });
};

const paintTargetLabel = (): void => {
  const splitTargets = section?.hidden === false && (draft.enabled || shownStatus?.kind === 'peakHours');
  const label = splitTargets ? 'Outside peak hours target' : 'Target';
  if (ordinaryLabel) ordinaryLabel.textContent = label;
  if (ordinaryHint) ordinaryHint.hidden = splitTargets;
  if (outsidePeakHint) outsidePeakHint.hidden = !splitTargets;
  settingsCapacityLimitInput?.setAttribute('aria-label', label);
};

function repaintDraft(): void {
  if (!section) return;
  const dirty = tariffDraftDirty();
  paintTargetLabel();
  if (tariff) {
    tariff.selected = draft.enabled;
    tariff.disabled = saving || shownStatus === undefined;
  }
  if (fields) fields.hidden = !draft.enabled;
  if (nameRow) nameRow.hidden = !draft.companyOrgNo;
  if (targetRow) targetRow.hidden = !draft.tariffName;
  if (target) target.disabled = saving;
  if (saveRow) saveRow.hidden = !dirty;
  if (save) save.disabled = saving || readSelectionForSave() === null;
  paintCompanyOptions();
  paintNameOptions();
  notifyDraftChange();
}

const resetDraft = (selection: CapacityTariffSelection): void => {
  draft = selection.kind === 'peakHours'
    ? {
      enabled: true, companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName,
      peakLimitText: String(selection.peakLimitKw),
    }
    : blankDraft();
  if (target) target.value = draft.peakLimitText;
};

/** Leave a blocked unsaved selection without changing the tariff in use. */
export const prepareTariffDraftForContinue = (): void => {
  const disposition = readCapacityTariffDraftDisposition();
  if (disposition === 'pending') throw new Error(TARIFF_DRAFT_ERROR);
  if (!shownStatus || disposition === 'none') return;
  const previousCompany = draft.companyOrgNo;
  resetDraft(selectionFromStatus(shownStatus));
  if (discovering && draft.enabled && previousCompany !== draft.companyOrgNo) {
    void discovery.loadCompany(draft.companyOrgNo);
  }
  syncChooserContext();
};

const isSwedishMarket = (market: SettingsUiHubMarketRead): boolean => (
  market.state === 'resolved' && market.country === 'SE'
);

/** Catalogue discovery is only a Main Limits-page concern, never a status poll or boot read. */
const syncChooserContext = (): void => {
  if (!section) return;
  const market = readSetupMarket();
  if (market.state === 'resolved') lastMarketIsSwedish = isSwedishMarket(market);
  const visible = lastMarketIsSwedish === true;
  const onMainLimits = state.activePanel === 'limits' && getHomeScope().selectedHomeId === MAIN_HOME_ID;
  section.hidden = !visible || !onMainLimits;
  const eligible = initialized && onMainLimits && isHomeScopeHealthy()
    && isSwedishMarket(market) && draft.enabled;
  if (eligible && !discovering) {
    discovering = true;
    void discovery.loadDirectory();
    void discovery.loadCompany(draft.companyOrgNo);
  } else if (!eligible && discovering) {
    discovering = false;
    discovery.suspend();
  }
  repaintDraft();
};

const paintReadout = (status: CapacityTariffStatus, fresh: boolean): void => {
  if (readout) readout.hidden = status.kind === 'none';
  if (status.kind === 'peakHours') {
    const timeZone = getHomeyTimezone();
    if (current) current.textContent = formatHardCapKw(status.currentLimitKw);
    if (next) next.textContent = formatTariffNextTransition(status, Date.now(), timeZone);
    paintHint(coverage, status.coverage.kind === 'covered' ? formatTariffCoverage(status, timeZone) : '');
    paintHint(peakHours, status.peakHoursDescription ?? '');
    paintHint(listing, resolveCapacityTariffNotice(status, fresh)?.body ?? '');
  }
};

export const syncCapacityTariffStatus = (
  status: CapacityTariffStatus | undefined,
  confirmSelection = true,
): void => {
  if (status === undefined) {
    if (statusFresh) notifyStatusChange();
    showReadAvailability(false);
    if (shownStatus) paintReadout(shownStatus, false);
    return;
  }
  const newSelection = !shownStatus || !selectionsEqual(selectionFromStatus(status), selectionFromStatus(shownStatus));
  // A periodic status read may have started before a settings write. Only the
  // settings loader confirms a changed selection after the first accepted read.
  if (shownStatus && newSelection && !confirmSelection) return;
  const changed = !statusFresh || JSON.stringify(status) !== JSON.stringify(shownStatus);
  const previousCompany = draft.companyOrgNo;
  if (newSelection) resetDraft(selectionFromStatus(status));
  shownStatus = status;
  showReadAvailability(true);
  paintReadout(status, true);
  if (discovering && previousCompany !== draft.companyOrgNo && draft.enabled) {
    void discovery.loadCompany(draft.companyOrgNo);
  }
  syncChooserContext();
  if (changed) notifyStatusChange();
};

export const TARIFF_MARGIN_MESSAGE = 'Safety margin must be less than the effective peak hours target.';

const exceedsPeakTarget = (selection: CapacityTariffSelection): boolean => {
  if (selection.kind === 'none') return false;
  const limit = Number(settingsCapacityLimitInput?.value);
  const margin = Number(settingsCapacityMarginInput?.value);
  return Number.isFinite(limit) && Number.isFinite(margin) && margin >= peakHoursTargetKw(limit, selection);
};

export const saveCapacityTariff = async (refresh: () => Promise<void>): Promise<void> => {
  const selection = readSelectionForSave();
  if (saving || !section || section.hidden || shownStatus === undefined || selection === null
    || selectionsEqual(selection, selectionFromStatus(shownStatus))) return;
  if (exceedsPeakTarget(selection)) {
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

const changeCompany = (): void => {
  const nextCompany = readTariffSelectValue(company);
  if (saving || draft.companyOrgNo === nextCompany) return;
  draft.companyOrgNo = nextCompany;
  draft.tariffName = '';
  if (discovering) void discovery.loadCompany(nextCompany);
  repaintDraft();
};

export const initCapacityTariffControls = (refresh: () => Promise<void>): void => {
  if (!section || initialized) return;
  initialized = true;
  tariff?.addEventListener('change', () => {
    if (saving) return;
    draft.enabled = tariff.selected;
    syncChooserContext();
  });
  company?.addEventListener('change', changeCompany);
  tariffName?.addEventListener('change', () => {
    if (saving) return;
    draft.tariffName = readTariffSelectValue(tariffName);
    repaintDraft();
  });
  target?.addEventListener('input', () => {
    if (saving) return;
    draft.peakLimitText = target.value;
    repaintDraft();
  });
  save?.addEventListener('click', () => { void saveCapacityTariff(refresh); });
  retryDirectory?.addEventListener('click', () => {
    if (discovering && !saving && discovery.directory.state === 'unavailable') void discovery.loadDirectory();
  });
  retryCompany?.addEventListener('click', () => {
    if (discovering && !saving && discovery.company?.organization === draft.companyOrgNo
      && discovery.company.read.state === 'unavailable') void discovery.loadCompany(draft.companyOrgNo);
  });
  document.addEventListener('pels:tab-shown', syncChooserContext);
  subscribeToHomeScope(syncChooserContext);
  onSetupPathChange(syncChooserContext);
  syncChooserContext();
};

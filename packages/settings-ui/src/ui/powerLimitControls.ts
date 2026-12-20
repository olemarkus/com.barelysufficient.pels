import { currentSetupJourney } from './setupJourneyState.ts';
import {
  isCapacityPeriodMinutes,
  resolveCapacityPeriodMinutes,
} from '../../../shared-domain/src/settings/capacityPeriod.ts';
import type {
  CapacityScalarSettings, MainFuse, PowerLimitSettings,
} from '../../../contracts/src/capacitySettings.ts';
import { resolveGridImportCeiling } from '../../../shared-domain/src/settings/mainFuse.ts';
import { usableCapacityKw } from '../../../shared-domain/src/capacityAllowance.ts';
import {
  formatGridImportTargetKw, gridImportTargetKw, isValidGridImportLimitKw,
} from '../../../shared-domain/src/settings/powerLimits.ts';
import {
  settingsGridImportEnabledInput,
  settingsGridImportLimitInput,
  settingsGridImportField,
  settingsGridImportHint,
  settingsCapacityEnabledInput,
  settingsCapacityFields,
  settingsCapacityLimitInput,
  settingsCapacityMarginInput,
  settingsCapacityPeriodSelect,
  settingsCapacityMonthlyPeak,
  settingsCapacityFollowMonthPeakRow,
  settingsCapacityFollowMonthPeakInput,
  settingsCapacityMarginAlert,
  settingsCapacityReactionHint,
  settingsCapacityReactionLabel,
  settingsCapacityReactionNote,
  settingsCapacityMonthlyPeakValue,
  settingsCapacityMonthlyPeakNote,
  settingsCapacityMonthlyPeakState,
  settingsCapacityChoice,
  settingsCapacityChoiceText,
  settingsCapacityKeepButton,
  type MdFilledTextFieldElement,
} from './dom.ts';
import { peakHoursTargetKw } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { TARIFF_SAFE_PACE_COPY } from './capacityTariffCopy.ts';
import type { CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import {
  getShownCapacityTariffStatus, isCapacityTariffStatusFresh, syncCapacityTariffStatus, TARIFF_MARGIN_MESSAGE,
} from './capacityTariffControls.ts';
import type { SettingsUiCapacityPeak } from '../../../contracts/src/settingsUi/power.ts';
import { capacityPeakNote, formatCapacityPeak, TRACKED_CAPACITY_PEAK_NOTE } from './capacityPeakRead.ts';
import {
  composeSafePaceSummaryCopy,
  formatHardCapKw,
  resolveMonthPeakReadout,
  type MonthPeakHold,
} from './monthPeakHoldCopy.ts';

// The scalars and month peak the form last showed: the safe-pace summary and
// the line under the month's peak read both, and each arrives on its own read.
let shownScalars: CapacityScalarSettings | null = null;
let shownCapacityPeak: SettingsUiCapacityPeak = { state: 'unavailable' };

const renderSafePaceSummary = (scalars: CapacityScalarSettings, hold: MonthPeakHold | null): void => {
  // The result row frames this as a ceiling derived from the saved settings,
  // not an absolute "safe pace now": that live value is the Overview hero's
  // job and can differ when today's daily budget is the tighter constraint.
  // The value element carries only the loud accent value so the two surfaces
  // never contradict. While this month's peak holds, the words around it say so.
  const tariff = getShownCapacityTariffStatus();
  const applied = tariff?.kind === 'peakHours';
  if (applied && !isCapacityTariffStatusFresh()) {
    if (settingsCapacityReactionLabel) settingsCapacityReactionLabel.textContent = 'Reduction threshold unavailable';
    if (settingsCapacityReactionHint) settingsCapacityReactionHint.textContent = '—';
    if (settingsCapacityReactionNote) settingsCapacityReactionNote.textContent = '';
    return;
  }
  const copy = applied ? TARIFF_SAFE_PACE_COPY : composeSafePaceSummaryCopy(hold);
  if (settingsCapacityReactionLabel) settingsCapacityReactionLabel.textContent = copy.label;
  if (settingsCapacityReactionNote) settingsCapacityReactionNote.textContent = copy.note;
  if (settingsCapacityReactionHint) {
    const limitKw = applied ? tariff.currentLimitKw : hold?.heldKw ?? scalars.limitKw;
    const reactionAt = usableCapacityKw(limitKw, scalars.marginKw).toFixed(1);
    settingsCapacityReactionHint.textContent = `${reactionAt} kW`;
  }
};

const renderMonthPeakHold = (): void => {
  if (shownScalars === null) return;
  const { limitKw, periodMinutes, followMonthPeak, capacityEnabled } = shownScalars;
  const tariffSelected = getShownCapacityTariffStatus()?.kind === 'peakHours';
  const { hold, stateLine } = resolveMonthPeakReadout(
    limitKw, periodMinutes, followMonthPeak && !tariffSelected, shownCapacityPeak,
  );
  renderSafePaceSummary(shownScalars, hold);
  // With Capacity limit off there is no hard cap for the peak to be above.
  const shownStateLine = capacityEnabled && !tariffSelected ? stateLine : null;
  if (settingsCapacityMonthlyPeakState) {
    settingsCapacityMonthlyPeakState.textContent = shownStateLine ?? '';
    settingsCapacityMonthlyPeakState.hidden = shownStateLine === null;
  }
};

/**
 * This month's highest completed quarter. An unavailable read is a no-op: the
 * last shown peak (or the template's "Peak unavailable") stays until a read
 * that knows the answer.
 */
export const syncMonthlyQuarterPeak = (peak: SettingsUiCapacityPeak): void => {
  if (peak.state === 'unavailable') return;
  shownCapacityPeak = peak;
  if (settingsCapacityMonthlyPeakValue) settingsCapacityMonthlyPeakValue.textContent = formatCapacityPeak(peak);
  if (settingsCapacityMonthlyPeakNote) {
    settingsCapacityMonthlyPeakNote.textContent = capacityPeakNote(peak, TRACKED_CAPACITY_PEAK_NOTE);
  }
  renderMonthPeakHold();
};

/**
 * Until the owner saves a hard cap, the field shows the built-in one, and the
 * form only saves a change: an owner happy with that number had no way to make
 * it theirs, and the Limits setup step stayed open. So while none is saved the
 * page says which number PELS runs on and offers to keep it.
 */
export const syncHardCapChoice = (configured: boolean, scalars: CapacityScalarSettings): void => {
  if (!settingsCapacityChoice) return;
  settingsCapacityChoice.hidden = configured;
  if (configured) return;
  const limit = formatHardCapKw(scalars.limitKw);
  if (settingsCapacityChoiceText) {
    // All three ways out, so the line never contradicts a setup step that
    // explains why this home can turn the limit off.
    const tariffSelected = getShownCapacityTariffStatus()?.kind === 'peakHours';
    const current = tariffSelected ? `Ordinary target is ${limit}.` : `PELS uses ${limit}.`;
    settingsCapacityChoiceText.textContent = `Not chosen yet. ${current} `
      + `Set the level you want to stay under, keep ${limit}, or turn off Peak demand target.`;
  }
  if (settingsCapacityKeepButton) settingsCapacityKeepButton.textContent = `Keep ${limit}`;
};

export const MARGIN_NOT_BELOW_LIMIT_MESSAGE
  = 'Safety margin must be less than the peak demand target. Lower the margin to continue.';

// Stays silent when either number is empty or non-finite so partially-typed
// values don't flash an error mid-edit.
export const getMarginVsLimitError = (limit: number, margin: number): string | null => {
  if (!Number.isFinite(limit) || limit <= 0) return null;
  if (!Number.isFinite(margin) || margin < 0) return null;
  if (margin >= limit) return MARGIN_NOT_BELOW_LIMIT_MESSAGE;
  return null;
};

export const renderMarginAlert = (message: string | null) => {
  if (!settingsCapacityMarginAlert) return;
  settingsCapacityMarginAlert.textContent = message ?? '';
  settingsCapacityMarginAlert.hidden = message === null;
};

const GRID_IMPORT_LIMIT_PROMPT = 'Enter a limit in kW to turn this on. PELS leaves a small automatic margin.';
const GRID_IMPORT_LIMIT_REJECTED = 'Enter a limit above 0 kW. PELS saves it once it is valid.';

export const refreshPowerLimitControls = (): void => {
  if (settingsCapacityFields) settingsCapacityFields.hidden = settingsCapacityEnabledInput?.selected === false;
  if (settingsGridImportField) settingsGridImportField.hidden = settingsGridImportEnabledInput?.selected !== true;
  const raw = settingsGridImportLimitInput?.value ?? '';
  const limit = Number.parseFloat(raw);
  const valid = isValidGridImportLimitKw(limit);
  // A typed value that is not a usable limit (0, negative) is named at the field,
  // where the owner is typing, rather than only in a toast after a failed save.
  const rejected = !valid && raw.trim() !== '';
  if (!settingsGridImportHint) return;
  settingsGridImportHint.classList.toggle('field__hint--alert', rejected);
  const promptText = rejected ? GRID_IMPORT_LIMIT_REJECTED : GRID_IMPORT_LIMIT_PROMPT;
  settingsGridImportHint.textContent = valid
    ? `PELS starts reducing loads near ${formatGridImportTargetKw(gridImportTargetKw(limit))}.`
    : promptText;
};

export const syncPowerLimitSwitches = (scalars: CapacityScalarSettings, preserveGridDraft = false): void => {
  if (settingsCapacityEnabledInput) settingsCapacityEnabledInput.selected = scalars.capacityEnabled;
  if (!preserveGridDraft && settingsGridImportEnabledInput) {
    settingsGridImportEnabledInput.selected = scalars.gridImportLimitKw !== null;
  }
  refreshPowerLimitControls();
};

export const syncCapacityLimitControls = (scalars: CapacityScalarSettings, preserveGridDraft = false): void => {
  const { limitKw, marginKw } = scalars;
  // The threshold first: the switch sync refreshes the hint from it.
  if (!preserveGridDraft && settingsGridImportLimitInput && scalars.gridImportLimitKw !== null) {
    settingsGridImportLimitInput.value = String(scalars.gridImportLimitKw);
  }
  syncPowerLimitSwitches(scalars, preserveGridDraft);
  // An independent period write or refresh must not erase a cap or margin the
  // owner is still editing in guided setup. A newly accepted value wins.
  const editingHardCap = currentSetupJourney() === 'hardCap';
  if (settingsCapacityLimitInput && (!editingHardCap || shownScalars?.limitKw !== limitKw)) {
    settingsCapacityLimitInput.value = String(limitKw);
  }
  if (settingsCapacityMarginInput && (!editingHardCap || shownScalars?.marginKw !== marginKw)) {
    settingsCapacityMarginInput.value = String(marginKw);
  }
  syncAveragingPolicy(scalars);
  shownScalars = scalars;
  renderMonthPeakHold();
  refreshLimitsValidationHints();
};

const syncAveragingPolicy = (scalars: CapacityScalarSettings): void => {
  const tariffSelected = getShownCapacityTariffStatus()?.kind === 'peakHours';
  const periodMinutes = tariffSelected ? 60 : scalars.periodMinutes;
  if (settingsCapacityPeriodSelect) {
    settingsCapacityPeriodSelect.value = String(periodMinutes);
    settingsCapacityPeriodSelect.disabled = tariffSelected;
  }
  const hint = document.getElementById('settings-capacity-period-hint');
  if (hint) hint.textContent = tariffSelected
    ? 'PELS uses hourly averages for peak-hours tariffs.'
    : 'Choose the period your grid tariff uses to measure peak power.';
  if (settingsCapacityMonthlyPeak) settingsCapacityMonthlyPeak.hidden = periodMinutes !== 15;
  syncFollowMonthPeakControl(scalars);
};

/** The period and reduction summary follow the current runtime tariff read. */
export const syncCapacityTariffReadout = (
  status: CapacityTariffStatus | undefined,
  confirmSelection = true,
): void => {
  const previouslySelected = getShownCapacityTariffStatus()?.kind === 'peakHours';
  syncCapacityTariffStatus(status, confirmSelection);
  const selected = getShownCapacityTariffStatus()?.kind === 'peakHours';
  if (shownScalars === null || (!previouslySelected && !selected)) return;
  if (previouslySelected !== selected) syncAveragingPolicy(shownScalars);
  renderMonthPeakHold();
  refreshLimitsValidationHints();
};

/** The month-peak switch, offered with the 15-minute period only. */
export const syncFollowMonthPeakControl = (scalars: CapacityScalarSettings): void => {
  const tariffSelected = getShownCapacityTariffStatus()?.kind === 'peakHours';
  if (settingsCapacityFollowMonthPeakRow) {
    settingsCapacityFollowMonthPeakRow.hidden = tariffSelected || scalars.periodMinutes !== 15;
  }
  if (settingsCapacityFollowMonthPeakInput) {
    settingsCapacityFollowMonthPeakInput.selected = !tariffSelected && scalars.followMonthPeak;
  }
};

export const refreshLimitsValidationHints = () => {
  const limit = Number.parseFloat(settingsCapacityLimitInput?.value ?? '');
  const margin = Number.parseFloat(settingsCapacityMarginInput?.value ?? '');
  const marginError = getMarginVsLimitError(limit, margin)
    ?? getTariffMarginError(limit, margin, shownScalars?.capacityTariff);
  renderMarginAlert(marginError);
  refreshPowerLimitControls();
};

const readNumberInput = (input: MdFilledTextFieldElement | null, label: string): number => {
  const value = parseFloat(input?.value ?? '');
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  return value;
};

const getTariffMarginError = (
  limitKw: number,
  marginKw: number,
  tariff: CapacityScalarSettings['capacityTariff'],
): string | null => (
  tariff !== undefined && marginKw >= peakHoursTargetKw(limitKw, tariff)
    ? TARIFF_MARGIN_MESSAGE : null
);

export const validatePowerLimitSettings = (settings: CapacityScalarSettings): void => {
  const { limitKw: limit, marginKw: margin, gridImportLimitKw, capacityEnabled } = settings;
  if (gridImportLimitKw !== null && !isValidGridImportLimitKw(gridImportLimitKw)) {
    throw new Error('Grid import limit must be positive.');
  }
  if (!capacityEnabled) return;
  // Validate limit: must be a finite positive number within reasonable bounds.
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('Peak demand target must be positive.');
  if (limit > 1000) throw new Error('Peak demand target cannot exceed 1000 kW.');

  // Validate margin: must be a finite non-negative number within reasonable bounds.
  if (!Number.isFinite(margin) || margin < 0) throw new Error('Safety margin must be non-negative.');
  const marginError = getMarginVsLimitError(limit, margin)
    ?? getTariffMarginError(limit, margin, settings.capacityTariff);
  if (marginError !== null) {
    renderMarginAlert(marginError);
    throw new Error(marginError);
  }
};

// Every reader below reads the switches the same way: Grid import limit is on only
// when its switch is selected.
const isGridImportSwitchOn = (): boolean => settingsGridImportEnabledInput?.selected === true;

/**
 * The Grid import limit switch is on but its field holds no usable limit yet:
 * saving now would fail, so the form waits for the owner to finish the value.
 */
export const isGridImportLimitIncomplete = (): boolean => (
  isGridImportSwitchOn()
  && !isValidGridImportLimitKw(Number.parseFloat(settingsGridImportLimitInput?.value ?? ''))
);


/** The safety margin the form holds for a save. */
export const readCapacityMarginForm = (): number => readNumberInput(settingsCapacityMarginInput, 'Safety margin');

export const readCapacityTargetForm = (): number => readNumberInput(settingsCapacityLimitInput, 'Peak demand target');

/** The Grid import limit the form holds for a save; `null` while its switch is off. */
export const readGridImportLimitForm = (): number | null => (
  isGridImportSwitchOn() ? readNumberInput(settingsGridImportLimitInput, 'Grid import limit') : null
);

/** The Limits form's settings for a save, under the fuse the form holds. */
export const readPowerLimitSettings = (fallback: CapacityScalarSettings, mainFuse: MainFuse): PowerLimitSettings => {
  const capacityEnabled = settingsCapacityEnabledInput?.selected ?? fallback.capacityEnabled;
  const gridImportLimitKw = readGridImportLimitForm();
  return {
    capacityEnabled,
    gridImportLimitKw,
    gridImportCeiling: resolveGridImportCeiling(gridImportLimitKw, mainFuse),
    limitKw: capacityEnabled ? readCapacityTargetForm() : fallback.limitKw,
    marginKw: capacityEnabled ? readCapacityMarginForm() : fallback.marginKw,
    periodMinutes: settingsCapacityPeriodSelect?.disabled
      ? fallback.periodMinutes
      : resolveCapacityPeriodMinutes(Number(settingsCapacityPeriodSelect?.value), fallback.periodMinutes),
  };
};

/**
 * What the Limits form shows right now, saved or not: which limits are switched
 * on, and each value, `null` while that value is not a valid number. A display
 * reads the switches here, so one unreadable value hides no limit and invents no
 * other: the Budget page's limits card shows the switched-on limits and renders an
 * unreadable value as unknown.
 */
export type PowerLimitFormView = {
  capacityEnabled: boolean;
  gridImportEnabled: boolean;
  limitKw: number | null;
  marginKw: number | null;
  gridImportLimitKw: number | null;
};

const readFiniteInput = (input: MdFilledTextFieldElement | null): number | null => {
  const value = Number.parseFloat(input?.value ?? '');
  return Number.isFinite(value) ? value : null;
};

/** The Limits form as `PowerLimitFormView`; `null` while the Capacity limit switch is not rendered. */
export const readPowerLimitFormView = (): PowerLimitFormView | null => {
  if (!settingsCapacityEnabledInput) return null;
  const gridImportLimitKw = readFiniteInput(settingsGridImportLimitInput);
  return {
    capacityEnabled: settingsCapacityEnabledInput.selected,
    gridImportEnabled: isGridImportSwitchOn(),
    limitKw: readFiniteInput(settingsCapacityLimitInput),
    marginKw: readFiniteInput(settingsCapacityMarginInput),
    gridImportLimitKw: gridImportLimitKw !== null && isValidGridImportLimitKw(gridImportLimitKw)
      ? gridImportLimitKw
      : null,
  };
};

/**
 * The Limits form's current values (saved or not) as power-limit settings, for a
 * surface that only computes from them and must not throw: the Budget page's
 * recommended daily maximum. `null` when the form cannot answer: the Capacity
 * limit switch is not rendered yet, or a value the settings carry is not a valid
 * number. Unlike `readPowerLimitSettings` it has no persisted fallback to fill in
 * with, so it never mixes saved values into the form's. `mainFuse` is the fuse
 * the form holds, which sets the grid import ceiling with the Grid import limit.
 */
export const readPowerLimitFormSettings = (mainFuse: MainFuse): PowerLimitSettings | null => {
  const view = readPowerLimitFormView();
  const periodMinutes = Number(settingsCapacityPeriodSelect?.value);
  if (view === null || view.limitKw === null || view.marginKw === null || !isCapacityPeriodMinutes(periodMinutes)) {
    return null;
  }
  if (view.gridImportEnabled && view.gridImportLimitKw === null) return null;
  const gridImportLimitKw = view.gridImportEnabled ? view.gridImportLimitKw : null;
  return {
    capacityEnabled: view.capacityEnabled,
    gridImportLimitKw,
    gridImportCeiling: resolveGridImportCeiling(gridImportLimitKw, mainFuse),
    limitKw: view.limitKw,
    marginKw: view.marginKw,
    periodMinutes,
  };
};

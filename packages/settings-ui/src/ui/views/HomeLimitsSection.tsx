import { chipToneForOutcome } from './components/chipTone.ts';
import { Chip } from './components/Chip.tsx';
import { render } from 'preact';
import {
  composeHomeLimitsSimulationNotice,
  HOME_LIMITS_CONTROL_HINT,
  HOME_LIMITS_CONTROL_LABEL,
  HOME_LIMITS_HARD_CAP_HINT,
  HOME_LIMITS_HARD_CAP_LABEL,
  HOME_LIMITS_MARGIN_LABEL,
  HOME_LIMITS_GLOBAL_SETTINGS_ELSEWHERE,
  FOLLOW_MONTH_PEAK_HINT,
  FOLLOW_MONTH_PEAK_LABEL,
  HOME_LIMITS_TRACKED_PEAK_NOTE,
} from '../homeLimitsCopy.ts';
import {
  composeHomeLimitsStateLine,
  formatHomeLimitsKw,
  HOME_LIMITS_STATUS_HARD_CAP_LABEL,
  HOME_LIMITS_STATUS_POWER_NOW_LABEL,
  HOME_LIMITS_STATUS_TITLE,
  resolveHomeLimitsPostureChip,
  type HomeLimitsStatus,
} from '../homeLimitsStatus.ts';
import { composeHomeScopedTitle } from '../homeScopeCopy.ts';
import { MdFilledSelect, MdSelectOption, MdSwitch, readSwitchSelected } from './materialWebJSX.tsx';
import type { CapacityPeriodMinutes } from '../../../../contracts/src/capacitySettings.ts';
import type { SettingsUiCapacityPeak } from '../../../../contracts/src/settingsUi/power.ts';
import { capacityPeakNote, formatCapacityPeak } from '../capacityPeakRead.ts';
import { composeSafePaceSummaryCopy, type MonthPeakReadout } from '../monthPeakHoldCopy.ts';
import { resolveCapacityPeriodMinutes } from '../../../../shared-domain/src/settings/capacityPeriod.ts';

// Per-home "Limits & safety" surface (multi-home U3). Progressive disclosure:
// this surface renders nothing at all unless a meter area is the selected home
// scope, so a single-home user sees the unchanged static Main-home form and
// nothing else. Which home is selected is the shell's business, not this
// panel's — the picker lives in the global scope bar (`homeScope.ts`), and the
// Main home's editor is the static form below this mount, kept byte-identical.
//
// All data + callbacks arrive as props (views/AGENTS.md); native input wrapped
// in `.field`, md-switch per the Material interop pattern. Rendered into
// `#home-limits-mount` above the static form by the homeLimits controller.

export type HomeLimitsEditorView = {
  /** The selected meter area's name — drives the simulation notice. */
  areaName: string;
  hardCapValue: string;
  marginValue: string;
  periodMinutes: CapacityPeriodMinutes;
  periodBusy: boolean;
  /** True = the area is only simulating (control OFF); the positive toggle is ON when false. */
  dryRun: boolean;
  /** True while a control-toggle write is in flight — disables the toggle (serialize). */
  controlBusy: boolean;
  /** Live margin-vs-cap alert (margin ≥ cap); null keeps the row quiet. */
  marginError: string | null;
  /** Computed "safe pace starts each period at" figure ("6.0 kW" / placeholder). */
  reactionKw: string;
  /** Highest completed 15-minute average in the current local month. */
  capacityPeak: SettingsUiCapacityPeak;
  /** This month's peak against the hard cap: the hold that sets `reactionKw`, and the line under the readout. */
  monthPeak: MonthPeakReadout;
  /** The month-peak switch, offered with the 15-minute period only. */
  followMonthPeak: boolean;
  /** True while a month-peak write is in flight; disables the switch. */
  followMonthPeakBusy: boolean;
  /** Resolved status blob for the card; null while the first read is in flight. */
  status: HomeLimitsStatus | null;
  onHardCapInput: (value: string) => void;
  onHardCapChange: () => void;
  onMarginInput: (value: string) => void;
  onMarginChange: () => void;
  onPeriodChange: (periodMinutes: CapacityPeriodMinutes) => void;
  /** Positive toggle: `controlEnabled` true = PELS controls this area (dry-run off). */
  onControlToggle: (controlEnabled: boolean) => void;
  onFollowMonthPeakToggle: (followMonthPeak: boolean) => void;
};

export type HomeLimitsSectionProps = {
  /**
   * null ⇒ the Main home is the selected scope (the static form is its
   * editor), or the selected area's scalars are still being read. Non-null ⇒
   * render the meter-area editor.
   */
  editor: HomeLimitsEditorView | null;
};

// The words around the figure name this month's peak while it holds.
const SafePaceResult = ({ editor }: { editor: HomeLimitsEditorView }) => {
  const copy = composeSafePaceSummaryCopy(editor.monthPeak.hold);
  return (
    <div class="settings-result" role="group" aria-labelledby="home-limits-reaction-label">
      <span class="settings-result__label" id="home-limits-reaction-label">{copy.label}</span>
      <strong class="settings-result__value" id="home-limits-reaction">{editor.reactionKw}</strong>
      <span class="settings-result__note" id="home-limits-reaction-note">{copy.note}</span>
    </div>
  );
};

const CapFields = ({ editor }: { editor: HomeLimitsEditorView }) => (
  <section class="settings-form-card home-limits__fields">
    <div class="field">
      <span class="field__label pels-text-settings-label" id="home-limits-period-label">Averaging period</span>
      <MdFilledSelect
        id="home-limits-period"
        aria-labelledby="home-limits-period-label"
        value={String(editor.periodMinutes)}
        disabled={editor.periodBusy}
        onChange={(event: Event) => {
          const value = Number((event.currentTarget as HTMLElement & { value: string }).value);
          editor.onPeriodChange(resolveCapacityPeriodMinutes(value, editor.periodMinutes));
        }}
      >
        <MdSelectOption value="60"><div slot="headline">Hourly average</div></MdSelectOption>
        <MdSelectOption value="15"><div slot="headline">15-minute average</div></MdSelectOption>
      </MdFilledSelect>
      <small class="field__hint">Choose the period this meter area’s grid tariff uses to measure peak power.</small>
    </div>
    <label class="field">
      <span class="field__label pels-text-settings-label">{HOME_LIMITS_HARD_CAP_LABEL}</span>
      <input
        id="home-limits-hard-cap"
        class="pels-input hy-nostyle"
        type="number"
        step="0.1"
        min="0"
        inputmode="decimal"
        autocomplete="off"
        value={editor.hardCapValue}
        onInput={(event: Event) => editor.onHardCapInput((event.currentTarget as HTMLInputElement).value)}
        onChange={() => editor.onHardCapChange()}
      />
      <small class="field__hint">{HOME_LIMITS_HARD_CAP_HINT}</small>
    </label>
    <label class="field">
      <span class="field__label pels-text-settings-label">{HOME_LIMITS_MARGIN_LABEL}</span>
      <input
        id="home-limits-margin"
        class="pels-input hy-nostyle"
        type="number"
        step="0.05"
        min="0"
        inputmode="decimal"
        autocomplete="off"
        value={editor.marginValue}
        onInput={(event: Event) => editor.onMarginInput((event.currentTarget as HTMLInputElement).value)}
        onChange={() => editor.onMarginChange()}
      />
      {editor.marginError !== null && (
        <small class="field__hint field__hint--alert" id="home-limits-margin-alert">{editor.marginError}</small>
      )}
    </label>
    <SafePaceResult editor={editor} />
    {editor.periodMinutes === 15 && (
      <div class="settings-result" role="group" aria-labelledby="home-limits-monthly-peak-label">
        <span class="settings-result__label" id="home-limits-monthly-peak-label">
          Highest completed quarter this month
        </span>
        <strong class="settings-result__value" id="home-limits-monthly-peak">
          {formatCapacityPeak(editor.capacityPeak)}
        </strong>
        <span class="settings-result__note" id="home-limits-monthly-peak-note">
          {capacityPeakNote(editor.capacityPeak, HOME_LIMITS_TRACKED_PEAK_NOTE)}
        </span>
        {editor.monthPeak.stateLine !== null && (
          <span class="settings-result__note" id="home-limits-monthly-peak-state">{editor.monthPeak.stateLine}</span>
        )}
      </div>
    )}
    {editor.periodMinutes === 15 && (
      <label class="md-switch-row" id="home-limits-follow-month-peak-row">
        <MdSwitch
          id="home-limits-follow-month-peak"
          aria-label={FOLLOW_MONTH_PEAK_LABEL}
          {...(editor.followMonthPeak ? { selected: true } : {})}
          {...(editor.followMonthPeakBusy ? { disabled: true } : {})}
          onChange={(event: Event) => editor.onFollowMonthPeakToggle(readSwitchSelected(event))}
        />
        <span class="md-switch-row__content">
          <span class="md-switch-row__label pels-text-settings-label">{FOLLOW_MONTH_PEAK_LABEL}</span>
          <small class="field__hint">{FOLLOW_MONTH_PEAK_HINT}</small>
        </span>
      </label>
    )}
  </section>
);

// Positive activation toggle: ON (green md-switch) = PELS controls/limits this
// meter area (dry-run off), matching the "Active" status chip; OFF = simulating.
// The switch is disabled while a write is in flight so a rapid second toggle
// can't race the first or be lost (the controller serialises the write).
const SimulationCard = ({ editor }: { editor: HomeLimitsEditorView }) => (
  <section class="settings-form-card home-limits__simulation">
    <label class="md-switch-row" id="home-limits-simulation-row">
      <MdSwitch
        id="home-limits-simulation-switch"
        aria-label={HOME_LIMITS_CONTROL_LABEL}
        {...(!editor.dryRun ? { selected: true } : {})}
        {...(editor.controlBusy ? { disabled: true } : {})}
        onChange={(event: Event) => editor.onControlToggle(readSwitchSelected(event))}
      />
      <span class="md-switch-row__content">
        <span class="md-switch-row__label pels-text-settings-label">{HOME_LIMITS_CONTROL_LABEL}</span>
        <small class="field__hint">{HOME_LIMITS_CONTROL_HINT}</small>
      </span>
    </label>
    {editor.dryRun && (
      <div class="pels-notice-warning home-limits__sim-notice" id="home-limits-sim-notice">
        {composeHomeLimitsSimulationNotice(editor.areaName)}
      </div>
    )}
  </section>
);

// `Power now` is the canonical whole-home hero label. Reading it unqualified on
// a scoped page, next to an Overview that shows the same words for the whole
// house, is the confusion the scoped title prevents — so the card names its
// home too.
const StatusCard = ({ status, areaName }: {
  status: HomeLimitsStatus;
  areaName: string;
}) => {
  const chip = resolveHomeLimitsPostureChip(status);
  const stateLineToneClass = status.hasStatus && status.posture === 'active' && status.shortfall
    ? 'home-limits__status-line field__hint--alert'
    : 'home-limits__status-line muted';
  const stateLine = composeHomeLimitsStateLine(status);
  return (
    <section class="settings-form-card home-limits__status" id="home-limits-status">
      <div class="home-limits__status-head">
        <h3 class="pels-text-card-title">{composeHomeScopedTitle(HOME_LIMITS_STATUS_TITLE, areaName)}</h3>
        <Chip tone={chipToneForOutcome(chip.tone)} id="home-limits-status-chip">{chip.label}</Chip>
      </div>
      <div class="deadline-hero-stats">
        <div class="deadline-hero-stats__pair">
          <span class="deadline-hero-stats__label">{HOME_LIMITS_STATUS_POWER_NOW_LABEL}</span>
          <p class="deadline-hero-stats__value" id="home-limits-status-power">
            {formatHomeLimitsKw(status.powerNowKw)}
          </p>
        </div>
        <div class="deadline-hero-stats__pair">
          <span class="deadline-hero-stats__label">{HOME_LIMITS_STATUS_HARD_CAP_LABEL}</span>
          <p class="deadline-hero-stats__value" id="home-limits-status-cap">
            {formatHomeLimitsKw(status.hardCapKw)}
          </p>
        </div>
      </div>
      <small class={stateLineToneClass} id="home-limits-status-line">{stateLine}</small>
    </section>
  );
};

const HomeLimitsSectionView = ({ editor }: HomeLimitsSectionProps) => {
  if (editor === null) return null;
  return (
    <div class="home-limits">
      <CapFields editor={editor} />
      <SimulationCard editor={editor} />
      {editor.status !== null && (
        <StatusCard status={editor.status} areaName={editor.areaName} />
      )}
      {/* Stands in for the app-global Power source / Whole-home meter card the
          controller hides in area scope, so those settings are accounted for
          rather than silently absent. Carded like every sibling: bare
          instructional prose at the foot of a card stack reads as leftover
          text rather than part of the page. */}
      <section class="settings-form-card home-limits__global-note">
        <p class="muted" id="home-limits-global-note">{HOME_LIMITS_GLOBAL_SETTINGS_ELSEWHERE}</p>
      </section>
    </div>
  );
};

export const renderHomeLimitsSection = (
  surface: HTMLElement,
  props: HomeLimitsSectionProps,
): void => {
  render(<HomeLimitsSectionView {...props} />, surface);
};

import { PriceOnlyBatteryForm } from './PriceOnlyBatteryForm.tsx';
import { useState } from 'preact/hooks';
import type {
  BatteryEfficiencyMeasurement, ContinuousBatteryExportDecision, ContinuousBatteryPlanConfig, ContinuousBatteryPlanRead,
} from '../../../../contracts/src/continuousBatteryPlan.ts';
import type { BatteryEnergyPlanPeriod } from '../../../../contracts/src/batteryPlan.ts';
import {
  EXPORT_CEILING_MAX_KW, EXPORT_CEILING_MIN_KW, UNITLESS_PRICE_UNIT, isBatteryPlanUnitSettled,
  parseContinuousBatteryPlanConfig,
} from '../../../../shared-domain/src/settings/continuousBatteryPlan.ts';
import { getDateKeyInTimeZone, shiftDateKey } from '../../../../shared-domain/src/utils/dateUtils.ts';
import { formatDayFirstInTimeZone, formatTimeInTimeZone } from '../zonedDateFormat.ts';
import { MdDecimalField, MdFilledButton, MdFilledTextField, MdOutlinedButton, MdSwitch, MdTextButton, readSwitchSelected } from './materialWebJSX.tsx';

export type ContinuousBatteryPlanProps = {
  read: ContinuousBatteryPlanRead;
  efficiency: BatteryEfficiencyMeasurement;
  /** Other batteries with the plan on. */
  otherEnabledPlans: number;
  /**
   * The saved settings the form edits: the read's own config, or what was just
   * saved while the plan for it is still loading.
   */
  config: ContinuousBatteryPlanConfig;
  /** The unit the prices are in now, or `null` until prices have been read. */
  priceUnit: string | null;
  timeZone: string;
  blockedReason: string;
  simulation?: boolean;
  busy: boolean;
  error: string;
  previewAvailable: boolean;
  onSave: (config: ContinuousBatteryPlanConfig) => Promise<boolean>;
  onRefresh: () => Promise<void>;
};

type Draft = {
  enabled: boolean; capacity: string; reserve: string; efficiency: string; wear: string;
  sell: boolean; exportCeiling: string; holdDischargeDuringEvCharging: boolean;
};
const draftFrom = (config: ContinuousBatteryPlanConfig): Draft => ({
  enabled: config.enabled,
  capacity: String(config.usableCapacityKWh),
  reserve: String(config.minimumReservePercent),
  efficiency: String(Math.round(config.roundTripEfficiency * 100)),
  wear: isBatteryPlanUnitSettled(config) ? String(config.wearCostPerKWh) : '0',
  holdDischargeDuringEvCharging: config.holdDischargeDuringEvCharging === true,
  sell: config.exportPolicy.kind === 'price_export',
  exportCeiling: config.exportPolicy.kind === 'price_export' ? String(config.exportPolicy.netExportCeilingKW) : '',
});

export const readBatteryPlanDraft = (
  draft: Draft,
  priceUnit: string,
  savedExportPolicy?: ContinuousBatteryPlanConfig['exportPolicy'],
): ContinuousBatteryPlanConfig | null => {
  if ([draft.capacity, draft.reserve, draft.efficiency, draft.wear].some(value => value.trim() === '')) return null;
  if (!savedExportPolicy && draft.sell && draft.exportCeiling.trim() === '') return null;
  const config = {
    enabled: draft.enabled,
    usableCapacityKWh: Number(draft.capacity),
    minimumReservePercent: Number(draft.reserve),
    roundTripEfficiency: Number(draft.efficiency) / 100,
    wearCostPerKWh: Number(draft.wear),
    priceUnit,
    ...(draft.holdDischargeDuringEvCharging ? { holdDischargeDuringEvCharging: true as const } : {}),
    exportPolicy: savedExportPolicy ?? (draft.sell
      ? { kind: 'price_export', netExportCeilingKW: Number(draft.exportCeiling) }
      : { kind: 'household_only' }),
  };
  return parseContinuousBatteryPlanConfig(config);
};

/**
 * The saved plan with planning off. The minimum reserve is the battery's one
 * floor, used also while PELS covers the house without a plan, so it is saved
 * from the draft; every other field keeps its saved value.
 */
const readDisabledBatteryPlanDraft = (
  draft: Draft,
  saved: ContinuousBatteryPlanConfig,
): ContinuousBatteryPlanConfig | null => (
  draft.reserve.trim() === '' ? null
    : parseContinuousBatteryPlanConfig({ ...saved, enabled: false, minimumReservePercent: Number(draft.reserve) })
);

/**
 * The wear field's label in the unit the prices are in. Prices without a
 * currency (Flow) read as per kWh in the owner's own price unit.
 */
const wearAllowanceLabel = (unit: string | null): string => {
  if (unit === null || unit.trim().toLowerCase() === UNITLESS_PRICE_UNIT) return 'Wear allowance (per kWh)';
  return `Wear allowance (${unit.toLowerCase().includes('/kwh') ? unit : `${unit}/kWh`})`;
};

type WaitingReason = Extract<ContinuousBatteryPlanRead, { status: 'waiting' }>['reason'];
const WAITING_COPY: Record<WaitingReason, string> = {
  settings_unavailable: 'Battery plan settings could not be read. Try again.',
  battery_unavailable: 'Waiting for the battery’s power and charge level.',
  prices_unavailable: 'Waiting for electricity prices.',
  forecast_unavailable: 'Waiting for a solar forecast.',
  solar_scope_shared: 'Solar production includes another meter area. PELS needs a forecast for the Main home to plan this battery.',
  background_unavailable: 'Waiting for a household consumption forecast.',
  control_unavailable: 'PELS cannot currently control this battery.',
  smart_tasks_planning: 'Waiting for smart tasks to finish planning.',
  horizon_infeasible: 'The available power cannot cover this plan. PELS continues normal power-limit control.',
  price_unit_changed: 'The electricity price unit changed. Review the wear allowance and save the battery plan.',
};

const REASON_COPY: Record<BatteryEnergyPlanPeriod['reason'], string> = {
  charge_grid: 'Charge from grid',
  store_solar: 'Store solar',
  supply_house: 'Supply the house',
  hold_energy: 'Keep energy for later',
  export_energy: 'Sell to grid',
};

/** Shown while other batteries also have the plan on: they plan together, in priority order. */
export const BATTERY_PLAN_ORDER_LINE = 'PELS schedules your batteries together. The battery highest in your priority list plans first, and each next battery covers what the others leave. In each planned period the batteries either charge or supply.';

/** The money unit of a price unit such as `EUR/kWh`: what an estimated cost reduction is counted in. */
const moneyUnitOf = (priceUnit: string): string => priceUnit.replace(/\s*\/\s*kwh$/i, '').trim();

/** Shown while forecast solar has no export price: the plan treats that export as worth nothing. */
export const UNPRICED_SOLAR_EXPORT_LINE = 'No export price is set, so the plan counts solar sent to the grid as worth 0 and stores what the battery can take. Set an export price under Electricity prices.';

/** What the selling choice decided for the plan shown. */
export const batteryPlanSellingLine = (decision: ContinuousBatteryExportDecision, priceUnit: string): string => {
  switch (decision.kind) {
    case 'selling': {
      const money = priceUnit.trim().toLowerCase() === UNITLESS_PRICE_UNIT ? '' : ` ${moneyUnitOf(priceUnit)}`;
      return `Selling is planned. Estimated ${decision.estimatedSavings.toFixed(2)}${money} lower electricity cost than keeping the energy for your home over this plan.`;
    }
    case 'kept_household': return 'Selling would not lower your cost in this plan, so PELS keeps the energy for your home.';
    case 'waiting': return decision.reason === 'export_prices_incomplete'
      ? 'Selling waits for an export price for every hour of the plan. PELS keeps planning for your home.'
      : 'This plan is too large to compare with selling. PELS keeps planning for your home.';
  }
};

/**
 * While this battery sells within a stricter export limit another battery's
 * owner set, the limit the sale uses; otherwise nothing.
 */
export const batteryPlanSharedLimitLine = (
  decision: ContinuousBatteryExportDecision,
  config: ContinuousBatteryPlanConfig,
): string | null => {
  if (decision.kind !== 'selling' || config.exportPolicy.kind !== 'price_export') return null;
  if (decision.netExportCeilingKW >= config.exportPolicy.netExportCeilingKW) return null;
  return `Selling stays within ${Number(decision.netExportCeilingKW.toFixed(1))} kW at your meter, the lowest export limit set on your batteries.`;
};

/** Calendar-day labels follow the Homey's zone, including 23/25-hour DST days. */
export const batteryPlanTimeLabel = (timestamp: number, generatedAtMs: number, timeZone: string): string => {
  const date = new Date(timestamp);
  const dateKey = getDateKeyInTimeZone(date, timeZone);
  const todayKey = getDateKeyInTimeZone(new Date(generatedAtMs), timeZone);
  let day = formatDayFirstInTimeZone(date, { weekday: 'short', day: 'numeric', month: 'short' }, timeZone);
  if (dateKey === todayKey) day = 'Today';
  else if (dateKey === shiftDateKey(todayKey, 1)) day = 'Tomorrow';
  const time = formatTimeInTimeZone(date, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, timeZone);
  return `${day} ${time}`;
};

type PlanWindow = { startsAtMs: number; endsAtMs: number; reason: BatteryEnergyPlanPeriod['reason']; energyAfterKWh: number };

/** Consecutive periods with the same job read as one window; power may vary within it. */
export const batteryPlanWindows = (periods: readonly BatteryEnergyPlanPeriod[]): PlanWindow[] => {
  const windows: PlanWindow[] = [];
  for (const period of periods) {
    const previous = windows.at(-1);
    if (previous && previous.reason === period.reason && previous.endsAtMs === period.startsAtMs) {
      previous.endsAtMs = period.startsAtMs + period.durationMs;
      previous.energyAfterKWh = period.energyAfterKWh;
    } else {
      windows.push({ startsAtMs: period.startsAtMs, endsAtMs: period.startsAtMs + period.durationMs,
        reason: period.reason, energyAfterKWh: period.energyAfterKWh });
    }
  }
  return windows;
};

type BatteryLevelChartProps = {
  periods: readonly BatteryEnergyPlanPeriod[];
  config: ContinuousBatteryPlanConfig;
  generatedAtMs: number;
  timeZone: string;
};

function BatteryLevelChart(props: BatteryLevelChartProps) {
  const first = props.periods[0];
  const last = props.periods.at(-1);
  if (!first || !last) return null;
  const endMs = last.startsAtMs + last.durationMs;
  const duration = endMs - first.startsAtMs;
  const x = (atMs: number) => ((atMs - first.startsAtMs) / duration) * 1000;
  const y = (energy: number) => 100 - (energy / props.config.usableCapacityKWh) * 100;
  const points = [{ atMs: first.startsAtMs, energy: first.energyBeforeKWh }, ...props.periods.map(period => ({
    atMs: period.startsAtMs + period.durationMs, energy: period.energyAfterKWh,
  }))];
  return <figure class="battery-plan-chart">
    <figcaption class="field__hint">Expected battery level</figcaption>
    <div class="battery-plan-chart__plot">
      <div class="battery-plan-chart__axis field__hint" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label={`Expected battery level, with a ${props.config.minimumReservePercent}% minimum reserve`}>
        <path class="battery-plan-chart__grid" d="M0 0H1000 M0 50H1000 M0 100H1000" />
        <path class="battery-plan-chart__reserve" d={`M0 ${100 - props.config.minimumReservePercent}H1000`} />
        <polyline class="battery-plan-chart__line" points={points.map(point => `${x(point.atMs)},${y(point.energy)}`).join(' ')} />
      </svg>
      <div class="battery-plan-chart__times field__hint"><span>{batteryPlanTimeLabel(first.startsAtMs, props.generatedAtMs, props.timeZone)}</span><span>{batteryPlanTimeLabel(endMs, props.generatedAtMs, props.timeZone)}</span></div>
    </div>
    <p class="field__hint">Reserve line: {props.config.minimumReservePercent}%. The plan changes with prices, forecasts and actual charge level.</p>
  </figure>;
}

function BatteryPlanPreview(props: Pick<ContinuousBatteryPlanProps, 'read' | 'timeZone'>) {
  const { read, timeZone } = props;
  if (read.status === 'price_only') return null;
  if (read.status === 'disabled') return <p class="field__hint">Continuous planning is off. PELS still uses the battery for power limits and solar sharing when its controls allow it.</p>;
  if (read.status === 'waiting') return <p class="field__hint" role="status">{WAITING_COPY[read.reason]}</p>;
  const windows = batteryPlanWindows(read.plan.periods);
  const nextCharge = windows.find(window => window.reason === 'charge_grid' || window.reason === 'store_solar');
  const summary = nextCharge
    ? `Planned: ${Math.round(nextCharge.energyAfterKWh / read.config.usableCapacityKWh * 100)}% by ${batteryPlanTimeLabel(nextCharge.endsAtMs, read.generatedAtMs, timeZone)}`
    : 'Keeping stored energy for the periods where it lowers your bill.';
  return <div class="battery-plan-preview">
    <h4 class="pels-text-settings-label">Battery plan</h4><p class="pels-text-status-line">{summary}</p>
    {read.unpricedSolarExport
      && <p class="field__hint" role="status">{UNPRICED_SOLAR_EXPORT_LINE}</p>}
    {'exportDecision' in read
      && <p class="field__hint" role="status">{batteryPlanSellingLine(read.exportDecision, read.priceUnit)}</p>}
    {'exportDecision' in read && batteryPlanSharedLimitLine(read.exportDecision, read.config)
      && <p class="field__hint">{batteryPlanSharedLimitLine(read.exportDecision, read.config)}</p>}
    <BatteryLevelChart periods={read.plan.periods} config={read.config} generatedAtMs={read.generatedAtMs} timeZone={timeZone} />
    <ol class="battery-plan-windows">{windows.map(window => <li key={window.startsAtMs}>
      <span class="field__hint">{batteryPlanTimeLabel(window.startsAtMs, read.generatedAtMs, timeZone)} – {batteryPlanTimeLabel(window.endsAtMs, read.generatedAtMs, timeZone)}</span>
      <span>{REASON_COPY[window.reason]}</span>
      <span class="field__hint">Expected {Math.round(window.energyAfterKWh / read.config.usableCapacityKWh * 100)}% charged at the end</span>
    </li>)}</ol>
    <p class="field__hint">Charging shares available power with your devices and smart tasks. Your minimum reserve and power limits still apply.</p>
  </div>;
}

/** The measured-efficiency line beside the efficiency field: the owner's measurement and the field's draft value. */
type MeasuredEfficiencyProps = {
  efficiency: BatteryEfficiencyMeasurement;
  draft: string;
  busy: boolean;
  onUse: (value: string) => void;
};

/** What PELS measured beside the efficiency field; Use fills the field, and Save stores it like any edit. */
function MeasuredEfficiency(props: MeasuredEfficiencyProps) {
  const { efficiency } = props;
  if (efficiency.status === 'unavailable') return null;
  if (efficiency.status === 'measuring') {
    return <p class="field__hint battery-plan-measured">PELS is measuring this battery’s round-trip efficiency: {efficiency.cycles} of {efficiency.cyclesNeeded} full charge cycles so far.</p>;
  }
  const percent = String(Math.round(efficiency.roundTripEfficiency * 100));
  return <div class="battery-plan-measured">
    <p class="field__hint">Measured round-trip efficiency: {percent}% over the last {efficiency.cycles} full charge cycles.</p>
    {props.draft.trim() !== percent && <MdTextButton disabled={props.busy} onClick={() => props.onUse(percent)}>Use {percent}%</MdTextButton>}
  </div>;
}

const canSaveBatteryPlan = (config: ContinuousBatteryPlanConfig | null, enableBlocked: boolean, busy: boolean): boolean => (
  !busy && config !== null && (!config.enabled || !enableBlocked)
);

function BatteryExportFields({ sell, exportCeiling, busy, update }: Pick<Draft, 'sell' | 'exportCeiling'> & {
  busy: boolean;
  update: (key: 'sell' | 'exportCeiling', value: boolean | string) => void;
}) {
  return <>
    <label class="md-switch-row">
      <span class="md-switch-row__content"><span class="md-switch-row__label pels-text-settings-label">Sell stored energy when profitable</span></span>
      <MdSwitch aria-label="Sell stored energy when profitable" selected={sell} disabled={busy}
        onChange={(event: Event) => update('sell', readSwitchSelected(event))} />
    </label>
    <p class="field__hint">PELS compares selling with keeping the energy for your home, after losses and wear, and sells only when that lowers your electricity cost. Stored solar can then go to the grid in the evening, when export pays more than at midday. Your minimum reserve stays. Selling needs an export price, set under Electricity prices.</p>
    {sell && <>
      <div class="form-grid battery-plan-fields">
        <MdDecimalField id="device-detail-battery-plan-export-ceiling" label="Export limit at your meter (kW)"
          min={String(EXPORT_CEILING_MIN_KW)} max={String(EXPORT_CEILING_MAX_KW)} step="0.1" value={exportCeiling} disabled={busy}
          onInput={(event: Event) => update('exportCeiling', (event.currentTarget as HTMLInputElement).value)} />
      </div>
      <p class="field__hint">The most power the house may send to the grid while the battery sells, measured at your main meter. Use what your grid connection and contract allow.</p>
    </>}
  </>;
}

export function ContinuousBatteryPlanView(props: ContinuousBatteryPlanProps) {
  if (props.read.status === 'price_only') return <PriceOnlyBatteryForm {...props} schedule={props.read.schedule} />;
  return <MeteredBatteryPlanForm {...props} />;
}

function MeteredBatteryPlanForm(props: ContinuousBatteryPlanProps) {
  const [form, setForm] = useState(() => ({ savedConfig: props.config, draft: draftFrom(props.config), dirty: false }));
  // A config snapshot and its edits move together. An after-paint effect that
  // captured a clean form could otherwise overwrite an edit made just after
  // loading. New plan reads update clean forms and preserve dirty drafts.
  let currentForm = form;
  if (form.savedConfig !== props.config) {
    currentForm = { savedConfig: props.config, draft: form.dirty ? form.draft : draftFrom(props.config), dirty: form.dirty };
    setForm(currentForm);
  }
  const { draft, dirty } = currentForm;
  const update = <K extends keyof Draft,>(key: K, value: Draft[K]) => setForm(current => ({
    ...current, draft: { ...current.draft, [key]: value }, dirty: true,
  }));
  const unit = props.priceUnit;
  const showExportSettings = draft.enabled && props.read.exportUnsupported !== true;
  const savedExportPolicy = props.read.exportUnsupported ? props.config.exportPolicy : undefined;
  const config = draft.enabled ? (unit === null ? null : readBatteryPlanDraft(draft, unit, savedExportPolicy))
    : readDisabledBatteryPlanDraft(draft, props.config);
  const changedUnit = draft.enabled && unit !== null && isBatteryPlanUnitSettled(props.config)
    && props.config.priceUnit.trim().toLowerCase() !== unit.trim().toLowerCase();
  const enableBlocked = props.blockedReason !== '' || unit === null;
  const canSave = canSaveBatteryPlan(config, enableBlocked, props.busy);
  const wearLabel = wearAllowanceLabel(unit);
  return <div class="continuous-battery-plan">
    <label class="md-switch-row">
      <span class="md-switch-row__content"><span class="md-switch-row__label pels-text-settings-label">Plan charging with PELS</span></span>
      <MdSwitch aria-label="Plan charging with PELS" selected={draft.enabled} disabled={props.busy || (enableBlocked && !draft.enabled)}
        onChange={(event: Event) => update('enabled', readSwitchSelected(event))} />
    </label>
    <p class="field__hint">PELS uses prices to plan charging and household supply. With planning off, PELS stores spare solar and otherwise uses the battery for your home, down to the minimum reserve. Changes apply when you save.</p>
    {props.blockedReason && <p class="field__hint" role="status">{props.blockedReason}</p>}
    {unit === null && <p class="field__hint" role="status">Waiting for the electricity price unit.</p>}
    {changedUnit && <p class="field__hint" role="status">The electricity price unit changed from {props.config.priceUnit} to {unit}. Review the wear allowance and save the battery plan.</p>}
    {props.error && <p class="field__hint field__hint--alert" role="alert">{props.error}</p>}
    <div class="form-grid battery-plan-fields">
      {draft.enabled && <MdDecimalField id="device-detail-battery-plan-capacity" label="Usable capacity (kWh)" min="0.1" max="500" step="0.1" value={draft.capacity} disabled={props.busy}
        onInput={(event: Event) => update('capacity', (event.currentTarget as HTMLInputElement).value)} />}
      <MdFilledTextField id="device-detail-battery-plan-reserve" label="Minimum reserve (%)" type="number" min="0" max="95" step="1" value={draft.reserve} disabled={props.busy}
        onInput={(event: Event) => update('reserve', (event.currentTarget as HTMLInputElement).value)} />
    </div>
    {draft.enabled && <p class="field__hint">Check usable capacity against your battery’s specification before saving. PELS also respects the battery’s own limits.</p>}
    {draft.enabled && props.otherEnabledPlans > 0 && <p class="field__hint">{BATTERY_PLAN_ORDER_LINE}</p>}
    {draft.enabled && <label class="md-switch-row">
      <span class="md-switch-row__content">
        <span class="md-switch-row__label pels-text-settings-label">Pause scheduled discharge for EV charging</span>
        <small class="field__hint">Applies during EV Smart tasks and while a managed charger reports charging power. The battery can still charge and help hold your home’s power limits.</small>
      </span>
      <MdSwitch aria-label="Pause scheduled discharge for EV charging" selected={draft.holdDischargeDuringEvCharging}
        disabled={props.busy} onChange={(event: Event) => update('holdDischargeDuringEvCharging', readSwitchSelected(event))} />
    </label>}
    {showExportSettings && <BatteryExportFields sell={draft.sell} exportCeiling={draft.exportCeiling}
      busy={props.busy} update={update} />}
    {draft.enabled && <details class="battery-plan-advanced"><summary>Losses and battery wear</summary>
      <div class="form-grid battery-plan-fields">
        <MdFilledTextField id="device-detail-battery-plan-efficiency" label="Round-trip efficiency (%)" type="number" min="50" max="100" step="1" value={draft.efficiency} disabled={props.busy}
          onInput={(event: Event) => update('efficiency', (event.currentTarget as HTMLInputElement).value)} />
        <MdDecimalField id="device-detail-battery-plan-wear" label={wearLabel} min="0" max="1000" step="any" value={draft.wear} disabled={props.busy}
          onInput={(event: Event) => update('wear', (event.currentTarget as HTMLInputElement).value)} />
      </div>
      <MeasuredEfficiency efficiency={props.efficiency} draft={draft.efficiency} busy={props.busy}
        onUse={value => update('efficiency', value)} />
      <p class="field__hint">Wear is an allowance per kWh supplied from the battery, in the same units as your electricity prices. 0 ignores battery wear.</p>
    </details>}
    {config === null && <p class="field__hint field__hint--alert" role="alert">Enter capacity from 0.1 to 500 kWh, reserve from 0% to 95%, efficiency from 50% to 100%, and wear from 0 to 1000{showExportSettings && draft.sell ? `, and an export limit from ${EXPORT_CEILING_MIN_KW} to ${EXPORT_CEILING_MAX_KW} kW` : ''}.</p>}
    <div class="form__actions"><MdFilledButton disabled={!canSave || !dirty} onClick={async () => {
      if (config && await props.onSave({ ...config, ...(props.config.priceOnly ? { priceOnly: props.config.priceOnly } : {}) })) setForm(current => ({ ...current, draft: draftFrom(config), dirty: false }));
    }}>{props.busy ? 'Saving…' : 'Save battery plan'}</MdFilledButton>
      <MdOutlinedButton disabled={props.busy} onClick={props.onRefresh}>Refresh plan</MdOutlinedButton>
    </div>
    <div aria-live="polite">
      {props.previewAvailable ? <BatteryPlanPreview read={props.read} timeZone={props.timeZone} />
        : <p class="field__hint">Refresh plan to load the updated battery plan.</p>}
    </div>
  </div>;
}

export function ContinuousBatteryPlanLoading(props: { failed: boolean; onRetry: () => Promise<void> }) {
  return <div class="continuous-battery-plan"><p class="field__hint" role={props.failed ? 'alert' : 'status'}>{props.failed
    ? 'Battery planning could not be loaded. Try again.' : 'Loading battery plan…'}</p>
    {props.failed && <MdOutlinedButton onClick={props.onRetry}>Try again</MdOutlinedButton>}
  </div>;
}

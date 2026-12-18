import { useState } from 'preact/hooks';
import type { ContinuousBatteryPlanConfig } from '../../../../contracts/src/continuousBatteryPlan.ts';
import type { BatteryChargeDeadline, BatteryPriceScheduleRead } from '../../../../contracts/src/batteryPriceSchedule.ts';
import { scheduleInstant } from '../../../../shared-domain/src/scheduleTime.ts';
import { parseContinuousBatteryPlanConfig } from '../../../../shared-domain/src/settings/continuousBatteryPlan.ts';
import { getDateKeyInTimeZone, shiftDateKey } from '../../../../shared-domain/src/utils/dateUtils.ts';
import { formatTimeInTimeZone } from '../zonedDateFormat.ts';
import type { ContinuousBatteryPlanProps } from './ContinuousBatteryPlan.tsx';
import { MdDecimalField, MdFilledButton, MdFilledTextField, MdSwitch, readSwitchSelected } from './materialWebJSX.tsx';

import { batteryPriceScheduleText } from '../../../../shared-domain/src/batteryPriceScheduleText.ts';


function formFromConfig(config: ContinuousBatteryPlanConfig, timeZone: string) {
  const target = config.priceOnly?.chargeTarget;
  const once = target?.readyBy.kind === 'once' ? new Date(target.readyBy.atMs) : undefined;
  return {
    enabled: config.priceOnly !== undefined, target: !!target, trade: !!config.priceOnly?.trade,
    daily: target?.readyBy.kind === 'daily', percent: String(target?.percent ?? 80),
    day: once ? getDateKeyInTimeZone(once, timeZone) : shiftDateKey(getDateKeyInTimeZone(new Date(), timeZone), 1),
    time: target?.readyBy.kind === 'daily' ? target.readyBy.localTime
      : once ? formatTimeInTimeZone(once, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, timeZone) : '07:00',
    capacity: String(config.usableCapacityKWh), reserve: String(config.minimumReservePercent),
    efficiency: String(config.roundTripEfficiency * 100), wear: String(config.wearCostPerKWh),
    output: String(config.priceOnly?.trade?.maximumOutputKW ?? ''),
  };
}

function readyByFromForm(form: ReturnType<typeof formFromConfig>, timeZone: string): BatteryChargeDeadline | undefined {
  if (form.daily) return { kind: 'daily', localTime: form.time };
  if (!/^\d{4}-\d\d-\d\d$/.test(form.day) || !/^\d\d:\d\d$/.test(form.time)) return undefined;
  const atMs = scheduleInstant(form.day, form.time, timeZone);
  return atMs !== undefined && atMs > Date.now() ? { kind: 'once', atMs } : undefined;
}

function configFromForm(form: ReturnType<typeof formFromConfig>, props: ContinuousBatteryPlanProps) {
  const { config, timeZone, priceUnit } = props;
  if (!form.enabled) return parseContinuousBatteryPlanConfig({ ...config, priceOnly: undefined });
  if (props.blockedReason || !priceUnit || [form.capacity, form.reserve, form.efficiency, form.wear].some(v => v.trim() === '')) return null;
  const readyBy = form.target ? readyByFromForm(form, timeZone) : undefined;
  if (form.target && !readyBy) return null;
  return parseContinuousBatteryPlanConfig({ ...config, usableCapacityKWh: Number(form.capacity),
        minimumReservePercent: Number(form.reserve), roundTripEfficiency: Number(form.efficiency) / 100,
        wearCostPerKWh: Number(form.wear), priceUnit,
        priceOnly: { ...(readyBy ? { chargeTarget: { percent: Number(form.percent), readyBy } } : {}),
          ...(form.trade ? { trade: { maximumOutputKW: Number(form.output) } } : {}) } });
}

export function PriceOnlyBatteryForm(props: ContinuousBatteryPlanProps & { schedule: BatteryPriceScheduleRead }) {
  const { config, schedule, timeZone } = props;
  const [form, setForm] = useState(() => formFromConfig(config, timeZone));
  const toggle = (key: 'enabled'|'target'|'trade'|'daily', label: string, unavailable = false) =>
    <label class="md-switch-row"><span class="md-switch-row__label pels-text-settings-label">{label}</span>
      <MdSwitch aria-label={label} selected={form[key]} disabled={props.busy || (unavailable && !form[key])}
        onChange={(event: Event) => setForm({ ...form, [key]: readSwitchSelected(event) })} /></label>;
  const field = (key: 'percent'|'day'|'time'|'capacity'|'reserve'|'efficiency'|'wear'|'output',
    label: string, type = 'number') => {
    const Field = type === 'number' ? MdDecimalField : MdFilledTextField;
    return <Field label={label} type={type} value={form[key]} disabled={props.busy}
      onInput={(e: Event) => setForm({ ...form, [key]: (e.currentTarget as HTMLInputElement).value })} />;
  };
  const draft = configFromForm(form, props);
  return <div class="continuous-battery-plan">
    {toggle('enabled', 'Battery price scheduling', !!props.blockedReason || !props.priceUnit)}
    {props.simulation && <p class="field__hint">You can save the schedule in Simulation mode. PELS sends commands when you start managing.</p>}
    {props.blockedReason && <p class="field__hint" role="status">{props.blockedReason}</p>}
    {!props.priceUnit && <p class="field__hint">Waiting for the electricity price unit.</p>}
    {form.enabled && <>
      <p class="field__hint">{schedule.followsHome
        ? 'Between schedules the battery can follow the home’s demand above the reserve.'
        : 'Between schedules PELS holds the battery idle.'}</p>
      {toggle('target', 'Charge to a target', !schedule.canCharge)}
      {!schedule.canCharge && <p class="field__hint">{batteryPriceScheduleText.charge_not_supported}</p>}
      {form.target && <>{field('percent', 'Target charge (%)')}{toggle('daily', 'Repeat every day')}
        {!form.daily && field('day', 'Ready on', 'date')}{field('time', 'Ready by', 'time')}</>}
      {toggle('trade', 'Trade stored energy', !schedule.canTrade)}
      {form.trade && <>{field('output', 'Maximum battery AC output (kW)')}
        <p class="field__hint">PELS can discharge into your home or the grid up to this battery output.</p></>}
      <div class="form-grid battery-plan-fields">
        {field('capacity', 'Usable capacity (kWh)')}{field('reserve', 'Minimum reserve (%)')}
        {field('efficiency', 'Round-trip efficiency (%)')}{field('wear', `Wear cost per kWh (${props.priceUnit ?? 'price units'})`)}
      </div>
    </>}
    <p class="field__hint" role="status">{batteryPriceScheduleText[schedule.state]}</p>
    {props.error && <p role="alert">{props.error}</p>}
    <MdFilledButton disabled={props.busy || !draft} onClick={() => { if (draft) void props.onSave(draft); }}>Save</MdFilledButton>
  </div>;
}

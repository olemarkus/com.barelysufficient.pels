import type { HomeyDeviceLike } from '../utils/types';
import { normalizeStateOfChargePercent } from './stateOfChargePercent';
import { asUnknownRecord, type UnknownRecord } from '../../packages/shared-domain/src/recordGuards';

export type LiveDevicePowerWatts = Record<string, number>;

const toFiniteNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

const hasUsableEnergyMetadata = (value: unknown): boolean => {
  const energy = asUnknownRecord(value);
  if (energy === null) return false;
  const approximation = asUnknownRecord(energy.approximation);
  const usageOnW = toFiniteNumber(approximation?.usageOn);
  const usageOffW = toFiniteNumber(approximation?.usageOff);
  const usageConstantW = toFiniteNumber(approximation?.usageConstant);
  if (usageOnW !== null && usageOffW !== null && usageOnW - usageOffW > 0) return true;
  if (usageOnW !== null && usageOnW > 0) return true;
  if (usageConstantW !== null && usageConstantW >= 0) return true;
  const energyW = toFiniteNumber(energy.W);
  return energyW !== null && energyW >= 0;
};

/**
 * The owner's "Energy used when on" / "Energy used when off" from the device's
 * Advanced settings in Homey, as the watts PELS can control: the on/off delta
 * when both are set and the delta is positive, otherwise the on value. `null`
 * when neither describes a draw.
 */
export const resolveSettingsEnergyWatts = (device: HomeyDeviceLike): number | null => {
  const settings = asUnknownRecord(device.settings);
  if (settings === null) return null;
  const usageOnW = toFiniteNumber(settings.energy_value_on);
  const usageOffW = toFiniteNumber(settings.energy_value_off);
  if (usageOnW !== null && usageOffW !== null) {
    const controllableDeltaW = Math.max(0, usageOnW - usageOffW);
    if (controllableDeltaW > 0) return controllableDeltaW;
  }
  return usageOnW !== null && usageOnW > 0 ? usageOnW : null;
};

const isDevicePowerCapability = (id: string): boolean => id === 'measure_power' || id === 'meter_power';

/**
 * Whether Homey Energy's figure for this device is only the owner's "Energy used
 * when on/off" settings, and they describe no draw ("Energy used when on" is 0
 * or unset, as `resolveSettingsEnergyWatts` reads them). Homey cannot clear those fields once set, so 0 is how
 * an owner says the device has no known draw. Homey still reports a figure for
 * it (`energyObj.W`, and the live report), but that figure is not a power
 * reading: it says nothing about the device. A device with its own meter (or a
 * metering socket, which the parse lends it as `measure_power`) is unaffected,
 * and settings that describe a draw stay a legitimate Homey Energy source.
 *
 * The one rule every Homey Energy path applies: the device figure
 * (`readHomeyEnergyDeviceWatts`), structural support
 * (`hasPotentialHomeyEnergyEstimate`), and the parse's live and retained readings.
 */
export const hasHomeyEnergySettingsWithoutDraw = (device: HomeyDeviceLike): boolean => {
  if (device.capabilities.some(isDevicePowerCapability)) return false;
  const settings = asUnknownRecord(device.settings);
  if (settings === null) return false;
  const configured = toFiniteNumber(settings.energy_value_on) !== null
    || toFiniteNumber(settings.energy_value_off) !== null;
  return configured && resolveSettingsEnergyWatts(device) === null;
};

// Structural support only: Homey can describe the device's load, from its
// Energy metadata or from the owner's Energy settings. This is what keeps an
// owner's managed/price choices for the device; it is never a measured reading
// and never admits the device to power limiting by itself — that takes a real
// per-device power reading. Settings that describe no draw are no support.
export const hasPotentialHomeyEnergyEstimate = (device: HomeyDeviceLike): boolean => (
  !hasHomeyEnergySettingsWithoutDraw(device) && (
    hasUsableEnergyMetadata(device.energyObj)
    || hasUsableEnergyMetadata(device.energy)
    || resolveSettingsEnergyWatts(device) !== null
  )
);

/**
 * Net grid power (W) for an explicitly selected whole-home meter, resolved
 * from the same `manager/energy/live` payload. A device marked "Tracks total
 * home energy consumption" in Homey Energy appears as a `cumulative` item
 * carrying its real device id (and NOT as a `device` item); every other
 * power-reporting device appears as a `device` item. So the selection matches
 * `deviceId` across BOTH item types. Negative watts pass through (export —
 * net semantics). Returns `null` when the
 * id is absent or its reading is non-finite — it NEVER falls back to the first
 * cumulative item, because a silent fallback would mask a wrong or missing
 * selection with another meter's data.
 */
export const extractLiveMeterPowerWatts = (liveReport: unknown, deviceId: string): number | null => {
  const report = asUnknownRecord(liveReport);
  if (!report || !Array.isArray(report.items)) return null;
  for (const rawItem of report.items) {
    const item = asUnknownRecord(rawItem);
    if (!item || (item.type !== 'cumulative' && item.type !== 'device')) continue;
    if (item.id !== deviceId) continue;
    const values = asUnknownRecord(item.values);
    const watts = toFiniteNumber(values?.W);
    if (watts !== null) return watts;
  }
  return null;
};

export type LiveMeterItemType = 'cumulative' | 'device';
export type LiveMeterItem = { id: string; type: LiveMeterItemType };

/**
 * The pickable whole-home meters, resolved from the SAME `manager/energy/live`
 * payload the reader consumes — the authoritative "what can PELS actually read"
 * set, not a capability/class guess over the full device list. Every
 * `cumulative` or `device` item that carries an id is a meter a selection can
 * resolve via `extractLiveMeterPowerWatts` (which matches BOTH types), so this
 * lists exactly those. Order and duplicates from the report are preserved-then-
 * deduped by id (first wins). An item without an id is malformed and dropped
 * here, at the parse: nothing PELS reads can name it. Names are NOT carried
 * here — the report has none;
 * the adapter joins id→name from the device list.
 */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export const extractLiveMeterItems = (liveReport: unknown): LiveMeterItem[] => {
  const report = asUnknownRecord(liveReport);
  if (!report || !Array.isArray(report.items)) return [];
  const seen = new Set<string>();
  const items: LiveMeterItem[] = [];
  for (const rawItem of report.items) {
    const item = asUnknownRecord(rawItem);
    if (!item || (item.type !== 'cumulative' && item.type !== 'device')) continue;
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : null;
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, type: item.type });
  }
  return items;
};
/* eslint-enable functional/immutable-data */

/**
 * The parsed shape of one `manager/energy/live` payload: a record carrying an
 * `items` array. That is the ONE shape gate for the live report — anything
 * else (an empty 2xx body resolving `undefined`, a string, a record with no
 * `items`) is a malformed read the adapter reports as `unavailable`, never as
 * a measurement that happens to contain nothing.
 */
export type LiveEnergyReport = UnknownRecord & { readonly items: readonly unknown[] };

export const asLiveEnergyReport = (value: unknown): LiveEnergyReport | null => {
  const report = asUnknownRecord(value);
  return report !== null && Array.isArray(report.items) ? (report as LiveEnergyReport) : null;
};

/**
 * Gross PV generation resolved from a parsed live report: `+`-only watts when
 * the report carries a finite generation signal, `none` when it carries no
 * generator at all, `unavailable` when it carries a generation signal whose
 * every reading is malformed. Homey always emits the `totalGenerated`
 * aggregate, and encodes "nothing generates" as `{ W: null }` — that is the
 * ordinary no-PV home, so a null aggregate is no signal, never a malformed one.
 * Absence is a state, not a `null`, and each state is only ever the answer for
 * a report that parsed — so no consumer has to tell "no generator" apart from
 * a read that failed, and a junk reading stays the no-op the root guide
 * requires (the last good reading carries forward) instead of becoming a fresh
 * "producing nothing".
 */
export type LiveGeneration =
  | { readonly state: 'measured'; readonly watts: number }
  | { readonly state: 'none' }
  | { readonly state: 'unavailable' };

/**
 * PELS's whole-home `cumulative.W` is NET grid power (consumption minus
 * generation); to recover the authoritative whole-home *actual consumption*
 * (`net + generation`) for the managed/unmanaged split, accounting needs the
 * production term. Source per the solar plan: the top-level `totalGenerated.W`
 * aggregate, falling back to the `generator`-type item. Generation is `+`-only;
 * this never feeds the hard-cap import path.
 */
export const resolveLiveGeneration = (report: LiveEnergyReport): LiveGeneration => {
  const topLevelW = asUnknownRecord(report.totalGenerated)?.W;
  const topLevelWatts = toFiniteNumber(topLevelW);
  if (topLevelWatts !== null) return { state: 'measured', watts: Math.max(0, topLevelWatts) };
  let signalPresent = topLevelW !== null && topLevelW !== undefined;
  for (const rawItem of report.items) {
    const item = asUnknownRecord(rawItem);
    if (!item || item.type !== 'generator') continue;
    signalPresent = true;
    const watts = toFiniteNumber(asUnknownRecord(item.values)?.W);
    if (watts !== null) return { state: 'measured', watts: Math.max(0, watts) };
  }
  return signalPresent ? { state: 'unavailable' } : { state: 'none' };
};

/**
 * Read-only home-battery aggregate resolved from the parsed device list.
 *
 * Battery SoC is per-DEVICE (unlike `homePowerW`/`generationW`, which come from
 * the whole-home energy report), so this reads the home-battery devices directly.
 *
 * TWO SEPARATE CONCERNS — role membership vs emission:
 *   - `batteryDeviceIds` = EVERY role-detected battery, INCLUDING offline ones.
 *     This is the authoritative role-membership set that makes a battery resolve
 *     `managed: true, controllable: false` consistently across the deviceId-only
 *     resolution consumers (`resolveManagedState`/`isCapacityControlEnabled`).
 *     Offline batteries stay in the set so a managed battery keeps being re-read
 *     and recovers when back online.
 *   - The emitted aggregate (`batterySoc`/`batteryPowerW`/`batteryDeviceCount`) =
 *     only AVAILABLE (`available !== false`) batteries with VALID caps. Homey
 *     retains an offline device's last `measure_battery`/`measure_power`, so an
 *     offline battery's caps are stale and must never surface as fresh.
 *
 * BOUNDARY VALIDATION — every emitted number is validated external input:
 *   - `measure_battery` → finite AND in range [0,100] (`normalizeStateOfChargePercent`,
 *     the repo's codified SoC rule); a driver bug returning -5/150 is rejected.
 *   - `measure_power` → finite signed watts (`+` charging / `−` discharging); no
 *     range bound by design.
 *   A malformed `capabilitiesObj`, a missing/null cap value, or a non-record device
 *   all resolve to "this battery has no valid reading", never a fabricated number.
 *
 * Aggregation is ALL-OR-NULL per field: SUM the powers / mean the SoCs only when
 * EVERY available battery contributes a valid value, else `null`. A partial subset
 * is never silently summed/meaned (a dropped term could understate the total and
 * flip its sign), and one invalid/out-of-range battery suppresses that field.
 *
 * READ-ONLY: surfaced for awareness only. It NEVER feeds the hard-cap import path —
 * capacity/shed/restore stay on net grid `cumulative.W`. The planner tracks the
 * battery but never sheds / price-optimizes / surplus-absorbs / starvation-tracks it
 * (a battery is `managed: true, controllable: false` and non-temperature, so the
 * existing planner gates keep it inert). It is commanded only through the
 * actuator's storage intents (`lib/ports/storageCommand.ts`).
 */
export type BatteryStateAggregate = {
  /** Mean SoC (%, 0–100) across available battery devices, or `null` when absent. */
  batterySoc: number | null;
  /** Summed signed power (W); `+` charging / `−` discharging, or `null` when absent. */
  batteryPowerW: number | null;
  /** Number of AVAILABLE home-battery devices contributing to the aggregate (0 when none). */
  batteryDeviceCount: number;
  /**
   * IDs of every role-detected home-battery device (INCLUDING offline ones). The
   * authoritative role-membership set: a device in this set resolves
   * non-controllable, its Managed from the owner's battery-control setting, and
   * stays in the runtime snapshot whatever that setting says.
   */
  batteryDeviceIds: string[];
};

/**
 * Role detection ONLY — by class or the canonical `homeBattery` energy role.
 * Deliberately availability-agnostic: an offline battery is still a home battery.
 * Whether it is AVAILABLE gates EMISSION, not membership (see `extractBatteryState`).
 *
 * This is the SINGLE rule that makes a device a home battery, applied
 * STRUCTURALLY from the device object during PARSE (on every parse path — full
 * refresh AND realtime `device.update`):
 *   - `resolveDeviceClassKey` (managerHelpers) normalizes a detected battery to the
 *     'battery' class-key, so it survives identity and every `deviceClassKey ===
 *     'battery'` snapshot-survival gate fires — detection and survival use this one
 *     predicate, so an energy-role-only battery is detected, stamped, AND survives.
 *   - `resolveParsedDeviceSettings` (managerParseDevice) stamps `controllable: false`
 *     directly from the device — independent of any async id set,
 *     so there is no window where a present battery resolves `controllable: true`.
 * The deviceId-only `resolveManagedState`/`isCapacityControlEnabled` consumers
 * (autocomplete, shortfall-hint) agree via the transport's battery-id set
 * (`BatteryStateProducer`, kept non-empty for a present battery); the planner reads
 * the structural snapshot stamp (`toPlanDevice`), never the settings-derived flags.
 */
export const isHomeBatteryDevice = (device: HomeyDeviceLike): boolean => (
  device.class === 'battery'
  // Check `energyObj` and `energy` INDEPENDENTLY: a present-but-incomplete
  // `energyObj` (e.g. `{}`) must not short-circuit away the `energy.homeBattery`
  // signal. Either declaring the canonical role marks a home battery.
  || asUnknownRecord(device.energyObj)?.homeBattery === true
  || asUnknownRecord(device.energy)?.homeBattery === true
);

/**
 * Role detection for a PV / solar device — strictly by `class === 'solarpanel'`, the
 * canonical signal. Unlike the battery, there is NO `solarPanel` energy flag.
 *
 * Deliberately NOT keyed on the `meterPowerExportedCapability` energy property: a generic
 * BIDIRECTIONAL meter (a grid / P1 import+export meter, class 'sensor'/'other') also
 * declares an exported-energy capability, and the repo already treats such export-capable
 * meters as ordinary bidirectional gear, not generators (see
 * `lib/weather/meterKwhBackfill.ts`). Using the export property as the IDENTITY gate
 * would mis-classify a grid meter as observe-only solar — wrongly excluding its real
 * consumption from the per-device buckets and emitting a false `solar_production_observed`.
 * The export property may legitimately LOCATE the production capability ON an
 * already-confirmed solar device, but it must never decide the role.
 *
 * Mirrors `isHomeBatteryDevice`'s availability-agnostic intent: an offline solar device
 * is still a solar device (whether it is AVAILABLE gates EMISSION, not membership — see
 * `extractSolarProductionState`).
 *
 * This is the SINGLE rule that makes a solar device a tracked, never-commanded device: its
 * class key ('solarpanel') carries the `isBatteryOrSolar` type flag through the same parse
 * seams the battery uses (class-key normalization, the structural managed/controllable stamp,
 * the managed-filter exemption, and the flow-card guard).
 */
export const isSolarPanelDevice = (device: HomeyDeviceLike): boolean => (
  device.class === 'solarpanel'
);

const readCapabilityValue = (device: HomeyDeviceLike, capabilityId: string): unknown => {
  const caps = asUnknownRecord(device.capabilitiesObj);
  const capability = asUnknownRecord(caps?.[capabilityId]);
  if (!capability || !Object.prototype.hasOwnProperty.call(capability, 'value')) return undefined;
  return capability.value;
};

// Per-battery SoC, validated at the boundary: a finite number IN RANGE [0,100],
// else `null` (mirrors `normalizeStateOfChargePercent`, the repo's codified SoC
// boundary rule). `null` makes the all-or-null aggregate drop, so one bad battery
// suppresses the SoC emission.
const readBatterySoc = (device: HomeyDeviceLike): number | null => (
  normalizeStateOfChargePercent(readCapabilityValue(device, 'measure_battery')) ?? null
);

// Per-battery power: finite signed watts, else `null`. No range bound — `+`
// charging / `−` discharging is unbounded by design.
const readBatteryPowerW = (device: HomeyDeviceLike): number | null => (
  toFiniteNumber(readCapabilityValue(device, 'measure_power'))
);

// Aggregate a per-battery field ALL-OR-NULL across the included batteries: reduce
// only when EVERY battery has a valid value. A partial subset is `null` (absent),
// never a silently understated sum/mean — a missing/invalid term must not drop a
// charging contribution and flip the reported direction.
const aggregateAllOrNull = (
  values: readonly (number | null)[],
  reduce: (present: readonly number[]) => number,
): number | null => (
  values.length > 0 && values.every((value) => value !== null)
    ? reduce(values)
    : null
);

export const extractBatteryState = (
  devices: readonly HomeyDeviceLike[], deviceOnlyIds?: ReadonlySet<string>,
): BatteryStateAggregate => {
  // ID SET: every role-detected battery, INCLUDING offline ones.
  const batteries = devices.filter(isHomeBatteryDevice);
  const batteryDeviceIds = batteries.map((device) => device.id);

  // EMISSION SET: only AVAILABLE batteries contribute to the surfaced aggregate —
  // an offline device's retained caps are stale and must never be emitted.
  const availableBatteries = batteries.filter((device) => (
    device.available !== false && !deviceOnlyIds?.has(device.id)
  ));
  if (availableBatteries.length === 0) {
    return { batterySoc: null, batteryPowerW: null, batteryDeviceCount: 0, batteryDeviceIds };
  }
  const batterySoc = aggregateAllOrNull(
    availableBatteries.map(readBatterySoc),
    (present) => present.reduce((sum, soc) => sum + soc, 0) / present.length,
  );
  const batteryPowerW = aggregateAllOrNull(
    availableBatteries.map(readBatteryPowerW),
    (present) => present.reduce((sum, power) => sum + power, 0),
  );
  return { batterySoc, batteryPowerW, batteryDeviceCount: availableBatteries.length, batteryDeviceIds };
};

/**
 * Read-only per-device PV production aggregate resolved from the parsed device list.
 *
 * Mirrors `extractBatteryState`'s two-concern shape (role membership vs emission) but
 * for solar:
 *   - `solarDeviceIds` = EVERY role-detected solar device, INCLUDING offline ones —
 *     the authoritative role-membership set that makes a solar device resolve
 *     `managed: true, controllable: false` consistently across the deviceId-only
 *     resolution consumers.
 *   - The emitted `productionW` = summed `measure_power` across only AVAILABLE solar
 *     devices, ALL-OR-NULL: emitted only when EVERY available solar device has a valid
 *     reading, else `null` (a dropped term would understate production). A solarpanel's
 *     `measure_power` is POSITIVE when generating; production can't be negative, so a
 *     noisy negative sample is floored to 0 per device.
 *
 * READ-ONLY telemetry: this NEVER feeds the hard-cap import path NOR the whole-home
 * generation aggregate (`resolveLiveGeneration`, which grosses up the
 * managed/unmanaged split from the SEPARATE `totalGenerated.W` energy report) — feeding
 * per-device PV here would double-count. It is surfaced purely as the
 * `solar_production_observed` event for a future consumer (savings-viz / per-inverter
 * display).
 */
export type SolarProductionAggregate = {
  /** Summed PV production (W, ≥ 0) across available solar devices, or `null` when absent. */
  productionW: number | null;
  /** Number of AVAILABLE solar devices contributing to the aggregate (0 when none). */
  solarDeviceCount: number;
  /**
   * IDs of every role-detected solar device (INCLUDING offline ones). The authoritative
   * role-membership set: a device in this set resolves managed + non-controllable.
   */
  solarDeviceIds: string[];
};

// Per-solar production: finite watts floored at 0 (production is non-negative), else
// `null`. `null` makes the all-or-null aggregate drop, so one unreadable inverter
// suppresses the production emission rather than understating the total.
const readSolarProductionW = (device: HomeyDeviceLike): number | null => {
  const value = toFiniteNumber(readCapabilityValue(device, 'measure_power'));
  return value === null ? null : Math.max(0, value);
};

export const extractSolarProductionState = (
  devices: readonly HomeyDeviceLike[],
): SolarProductionAggregate => {
  // ID SET: every role-detected solar device, INCLUDING offline ones.
  const solarDevices = devices.filter(isSolarPanelDevice);
  const solarDeviceIds = solarDevices.map((device) => device.id);

  // EMISSION SET: only AVAILABLE solar devices contribute to the surfaced aggregate —
  // an offline device's retained `measure_power` is stale and must never be emitted.
  const availableSolar = solarDevices.filter((device) => device.available !== false);
  if (availableSolar.length === 0) {
    return { productionW: null, solarDeviceCount: 0, solarDeviceIds };
  }
  const productionW = aggregateAllOrNull(
    availableSolar.map(readSolarProductionW),
    (present) => present.reduce((sum, watts) => sum + watts, 0),
  );
  return { productionW, solarDeviceCount: availableSolar.length, solarDeviceIds };
};

/**
 * The device's own Homey Energy figure (`energyObj.W` on the device read): the
 * same watts the live report lists for it, whichever zone it sits in. The live
 * report without `?zone=` lists only the devices placed directly in the top
 * zone, so a device in a room reaches PELS only through this. A metered
 * device's figure is its `measure_power`; an unmetered one's is Homey's own
 * figure from its "Energy used when on/off" settings, unless they describe no
 * draw (`hasHomeyEnergySettingsWithoutDraw`). A whole-home meter
 * (`cumulative`) and a producer (`generator`) are not device draws, as in the
 * live report, and a negative figure is not a draw either.
 */
export const readHomeyEnergyDeviceWatts = (device: HomeyDeviceLike): number | null => {
  const energy = asUnknownRecord(device.energyObj);
  if (energy === null || energy.cumulative === true || energy.generator === true) return null;
  if (hasHomeyEnergySettingsWithoutDraw(device)) return null;
  const watts = toFiniteNumber(energy.W);
  return watts !== null && watts >= 0 ? watts : null;
};

export const extractLivePowerWattsByDeviceId = (liveReport: unknown): LiveDevicePowerWatts => {
  const report = asUnknownRecord(liveReport);
  if (!report || !Array.isArray(report.items)) return {};
  return Object.fromEntries(
    report.items.flatMap((rawItem) => {
      const item = asUnknownRecord(rawItem);
      if (!item || item.type !== 'device') return [];
      const deviceId = typeof item.id === 'string' ? item.id : null;
      if (!deviceId) return [];
      const values = asUnknownRecord(item.values);
      const watts = values?.W;
      if (typeof watts !== 'number' || !Number.isFinite(watts) || watts < 0) return [];
      return [[deviceId, watts] as const];
    }),
  );
};

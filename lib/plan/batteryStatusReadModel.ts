/**
 * The overview card of a home battery: what it is doing now, in owner terms.
 * A battery is not a load the shed/restore lanes limit, so it does not go
 * through `buildDeviceStatus`. Its state word is what the battery itself
 * reports doing, and its reason line is why PELS holds it (the storage relief
 * stage's `storageHold` on the plan device):
 *
 * - **Supplying** / **Charging**: the battery's own reading, PELS holding it.
 *   The word follows the observed sign, never the plan: a battery PELS has
 *   just asked to supply that still charges reads Charging until it turns.
 * - **Limited · Charging**: PELS caps its charge at its place in the priority
 *   order, with the load's `Limited` word; the reason line says how much more
 *   charge its own mode would take.
 * - **Selling to grid**: PELS holds it to sell stored energy (`plan_export`),
 *   the battery reports discharging (`DIRECTION_MIN_W` or more), and the plan
 *   cycle's measured Main reading shows export (`resolveMainExportEvidence`).
 *   Solar export alone never produces it, a discharging battery the house still
 *   uses up reads Supplying, and an unread selling hold has stepped to 0 W
 *   (`plan_wait`), so it never reads as selling.
 * - **Not following**: a battery PELS can drive that left a setpoint
 *   unanswered says so in its reason line, whatever its hold but Power-limit
 *   control off (PELS asks it nothing then), until it answers one: through
 *   the back-off, where PELS holds nothing and its word is Own mode, and the
 *   re-probe after it. Where its app reports running a mode of
 *   its own, the line names it (`HomeBatteryControlMode`).
 * - **Own mode**: it runs the mode chosen in its own app. With its Power-limit
 *   control off, the reason line says so: PELS never takes it over, and its
 *   own app is in charge. One PELS cannot drive says PELS can only watch it,
 *   and why: its app refused PELS's claim, or gives Homey no power setting.
 *
 * Power is shown without a sign: the state word gives the direction. Below
 * `DIRECTION_MIN_W` either way the battery is doing nothing worth naming, so
 * no power is shown. The wording is canonical in `notes/ui-terminology.md`
 * § "Home battery".
 */
import { batteryPriceScheduleText } from '../../packages/shared-domain/src/batteryPriceScheduleText';
import type { DeviceStatus } from '../../packages/contracts/src/deviceStatus';
import type { SettingsUiPlanHomeBattery } from '../../packages/contracts/src/settingsUi/plan';
import { displayStateLabel, displayStateTone } from '../../packages/shared-domain/src/planCardGrammar';
import { resolveBatteryUndrivableLine } from '../../packages/shared-domain/src/batteryControlCopy';
import type { HomeBatteryCardRead } from '../observer/observedDeviceStateProjection';
import type { PlanMeta, StorageHold } from './planTypes';
import { MAIN_HOME_ID, type HomeId } from '../utils/settingsKeys';

export type HomeBatteryCard = Extract<HomeBatteryCardRead, { kind: 'battery' }>;
type MeteredStorageHold = Exclude<StorageHold, { kind: 'price_schedule' }>;
type StorageHoldKind = MeteredStorageHold['kind'];
type Direction = 'supplying' | 'charging' | 'waiting';

/**
 * Whether the Main meter measured export in the plan cycle this card belongs
 * to (`resolveMainExportEvidence`).
 */
export type MainExportEvidence = { exporting: boolean };

/** Below this measured whole-home export, kW, the meter shows no export worth a battery state. */
const MAIN_EXPORT_MIN_KW = 0.05;

/**
 * The plan cycle's own Main-meter evidence: the build's measured whole-home
 * reading at or beyond `MAIN_EXPORT_MIN_KW` of export. The carried reading of an
 * unmeasured build is no evidence.
 */
export const resolveMainExportEvidence = (meta: PlanMeta): MainExportEvidence => (
  { exporting: meta.powerIsMeasured && meta.totalKw <= -MAIN_EXPORT_MIN_KW }
);
/** The holds of a battery PELS does not hold: it runs its own mode. */
type OwnModeHoldKind = 'none' | 'power_limit_off';
const isOwnModeHold = (hold: StorageHold): hold is Extract<StorageHold, { kind: OwnModeHoldKind }> => (
  hold.kind === 'none' || hold.kind === 'power_limit_off'
);

const NO_BATTERY_CARD: HomeBatteryCardRead = { kind: 'none' };

/**
 * A home battery's card facts as one home's overview reads them. PELS controls
 * a home battery only in the Main home, so only Main's overview shows one: a
 * battery a meter area owns is telemetry for that area and reads as no
 * battery there (the device list hides it the same way).
 */
export function readHomeBatteryCardForHome(
  homeId: HomeId,
  readCard: (deviceId: string) => HomeBatteryCardRead,
  deviceId: string,
): HomeBatteryCardRead {
  return homeId === MAIN_HOME_ID ? readCard(deviceId) : NO_BATTERY_CARD;
}

/** Below this the battery is neither charging nor supplying in any way worth naming, W. */
const DIRECTION_MIN_W = 50;

export const BATTERY_STATE_LABELS = {
  supplying: 'Supplying',
  selling: 'Selling to grid',
  charging: 'Charging',
  own_mode: 'Own mode',
  waiting: 'Waiting',
} as const;

/** The state word while PELS caps the battery's charge: the load's `Limited`, and what it limits. */
export const BATTERY_CHARGE_LIMITED_LABEL = `${displayStateLabel('held')} · ${BATTERY_STATE_LABELS.charging}`;

export const BATTERY_REASON_LINES = {
  relief: 'Holding your limit so your devices keep running',
  charge_limit: 'Waiting to charge faster',
  none: 'Waiting for PELS to take control',
  power_limit_off: 'PELS control is off: set its mode in its own app',
  plan_charge: 'Buying cheap electricity for later',
  plan_solar: 'Storing solar for later household use',
  plan_supply: 'Using stored energy while power is expensive',
  plan_export: 'Selling stored energy while export pays more',
  plan_wait: 'Keeping stored energy for later',
  plan_hold_for_ev: 'Pausing scheduled discharge for EV charging',
  cover_house: "Covering your home's use",
} as const satisfies Record<StorageHoldKind, string>;

/**
 * What PELS would have a battery do, in Simulation mode, where it sends
 * nothing: the battery keeps its own mode, so only the reason line names the
 * hold, hypothetically (`notes/ui-terminology.md`).
 */
export const BATTERY_SIMULATED_REASON_LINES = {
  relief: 'Would hold your limit so your devices keep running',
  charge_limit: 'Would charge slower to hold your limit',
  plan_charge: 'Would buy cheap electricity for later',
  plan_solar: 'Would store solar for later household use',
  plan_supply: 'Would use stored energy while power is expensive',
  plan_export: 'Would sell stored energy while export pays more',
  plan_wait: 'Would keep stored energy for later',
  plan_hold_for_ev: 'Would pause scheduled discharge for EV charging',
  cover_house: "Would cover your home's use",
} as const satisfies Record<Exclude<StorageHoldKind, OwnModeHoldKind>, string>;

const SIMULATION_TAG = ' (simulation)';

/** The reason line of a battery that left PELS's last setpoint unanswered (`HomeBatteryDelivery`). */
export const BATTERY_NOT_FOLLOWING_REASON_LINE = "Did not follow PELS's request: trying again later";

/** The same, while its app reports running a mode of its own, named as the app names it. */
export const batteryOwnControlModeReasonLine = (mode: string): string => (
  `Did not follow PELS's request: its app runs ${mode}`
);

const resolveNotFollowingLine = (battery: HomeBatteryCard): string | null => {
  if (battery.delivery.kind !== 'not_following') return null;
  const { controlMode } = battery.delivery;
  return controlMode.kind === 'own'
    ? batteryOwnControlModeReasonLine(controlMode.mode)
    : BATTERY_NOT_FOLLOWING_REASON_LINE;
};

/** Below this, the charge a cap holds back is not worth naming, kW. */
const HELD_BACK_MIN_KW = 0.05;

/** The direction a held battery is meant to go, named while its own reading shows none. */
const INTENDED_DIRECTION = {
  relief: 'supplying',
  charge_limit: 'charging',
  plan_charge: 'charging',
  plan_solar: 'charging',
  plan_supply: 'supplying',
  plan_export: 'supplying',
  plan_wait: 'waiting',
  plan_hold_for_ev: 'waiting',
  cover_house: 'waiting',
} as const satisfies Record<Exclude<StorageHoldKind, OwnModeHoldKind>, Direction>;

/** What the battery itself reports doing, or `null` when it reports too little to name. */
const resolveObservedDirection = (battery: HomeBatteryCard): Direction | null => {
  if (battery.power.kind !== 'observed') return null;
  const { signedW } = battery.power;
  if (signedW >= DIRECTION_MIN_W) return 'charging';
  return signedW <= -DIRECTION_MIN_W ? 'supplying' : null;
};

const priceScheduleActivity = (controlled: boolean, dryRun: boolean, direction: Direction | null) => {
  if (!controlled) return 'own_mode';
  return direction ?? (dryRun ? 'own_mode' : 'waiting');
};

/**
 * The battery's activity and power as the card and the hero name them. A held
 * battery's word is its observed direction; one that reports none yet keeps
 * the word for what PELS holds it to do, with no power. Power is present only
 * with an observed direction. An unavailable battery holds nothing: its card
 * says Unavailable, so the hero must not name it supplying. In simulation PELS
 * holds nothing either: the battery is in its own mode, named by what it reports.
 */
export function buildSettingsUiPlanHomeBattery(
  battery: HomeBatteryCard,
  hold: StorageHold,
  available: boolean,
  mainExport: MainExportEvidence,
  dryRun: boolean,
): SettingsUiPlanHomeBattery {
  const direction = resolveObservedDirection(battery);
  const power: SettingsUiPlanHomeBattery['power'] = direction !== null && battery.power.kind === 'observed'
    ? { kind: 'observed', kw: Math.abs(battery.power.signedW) / 1000 }
    : { kind: 'absent' };
  if (hold.kind === 'price_schedule') {
    return { activity: priceScheduleActivity(hold.controlled, dryRun, direction), power, holdsLimit: false };
  }
  if (dryRun) return buildSimulatedHomeBattery(hold, available, direction, power);
  // Only a battery PELS holds for relief that is supplying holds the limit: a
  // surplus or capped hold, or a battery in its own mode, discharges for
  // reasons of its own.
  // A capped charge holds nothing: only a discharge for the limit does.
  const holdsLimit = available && hold.kind === 'relief' && direction === 'supplying';
  if (isOwnModeHold(hold)) return { activity: 'own_mode', power, holdsLimit };
  if (hold.kind === 'plan_export' && direction === 'supplying' && mainExport.exporting) {
    return { activity: 'selling', power, holdsLimit };
  }
  return { activity: direction ?? INTENDED_DIRECTION[hold.kind], power, holdsLimit };
}

/**
 * In simulation PELS holds nothing: the battery is in its own mode, named by
 * what it reports, and one PELS would leave alone reads `Own mode` as under
 * live control. A battery PELS would discharge for the limit carries what it
 * would supply, for the hero to name hypothetically.
 */
const buildSimulatedHomeBattery = (
  hold: MeteredStorageHold,
  available: boolean,
  direction: Direction | null,
  power: SettingsUiPlanHomeBattery['power'],
): SettingsUiPlanHomeBattery => {
  const activity = isOwnModeHold(hold) ? 'own_mode' : direction ?? 'own_mode';
  const wouldSupply = available && hold.kind === 'relief' && hold.exportPhase === undefined && hold.supplyKw > 0;
  return { activity, power, holdsLimit: false, ...(wouldSupply ? { wouldSupplyKw: hold.supplyKw } : {}) };
};

const resolveFactText = (battery: HomeBatteryCard, hold: StorageHold): string | null => {
  const ownMode = isOwnModeHold(hold) || (hold.kind === 'price_schedule' && !hold.controlled);
  const parts = [
    battery.level.kind === 'observed' ? `${Math.round(battery.level.percent)} % charged` : null,
    ownMode ? resolveObservedDirection(battery) : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
};

const resolveReason = (battery: HomeBatteryCard, hold: StorageHold, dryRun: boolean): DeviceStatus['reason'] => {
  if (hold.kind === 'price_schedule') {
    const response = hold.controlled && !dryRun ? resolveNotFollowingLine(battery) : null;
    return { text: response ?? batteryPriceScheduleText[hold.state] };
  }
  return resolveMeteredReason(battery, hold, dryRun);
};

const resolveMeteredReason = (
  battery: HomeBatteryCard, hold: MeteredStorageHold, dryRun: boolean,
): DeviceStatus['reason'] => {
  // A battery PELS cannot drive says why: its app refused control, or gives
  // Homey no power setting. The same line its device page and device-list
  // row show in place of a Power-limit control.
  const ownMode = isOwnModeHold(hold);
  const undrivableLine = ownMode ? resolveBatteryUndrivableLine(battery.control) : null;
  if (undrivableLine !== null) return { text: undrivableLine };
  // Simulation sends nothing, so nothing goes unanswered. With its Power-limit
  // control off PELS sends it nothing either, so it is never asked again.
  const notFollowingLine = dryRun || hold.kind === 'power_limit_off' ? null : resolveNotFollowingLine(battery);
  if (notFollowingLine !== null) return { text: notFollowingLine };
  if (ownMode) {
    // One PELS is only simulating has nothing more to say than its own reading.
    if (dryRun) return null;
  } else if (dryRun) {
    return { text: `${resolveSimulatedLine(hold)}${SIMULATION_TAG}` };
  }
  if ((hold.kind === 'relief' || hold.kind === 'charge_limit') && hold.exportPhase !== undefined) {
    return { text: `Discharging less so ${hold.exportPhase} stays under your main fuse` };
  }
  if (hold.kind === 'charge_limit' && hold.heldBackKw >= HELD_BACK_MIN_KW) {
    return { text: `${BATTERY_REASON_LINES.charge_limit} · ${hold.heldBackKw.toFixed(1)} kW more needed` };
  }
  return { text: BATTERY_REASON_LINES[hold.kind] };
};

const resolveSimulatedLine = (hold: Exclude<MeteredStorageHold, { kind: OwnModeHoldKind }>): string => (
  (hold.kind === 'relief' || hold.kind === 'charge_limit') && hold.exportPhase !== undefined
    ? `Would discharge less so ${hold.exportPhase} stays under your main fuse`
    : BATTERY_SIMULATED_REASON_LINES[hold.kind]
);

export function buildHomeBatteryStatus(
  battery: HomeBatteryCard,
  hold: StorageHold,
  available: boolean,
  dryRun: boolean,
  mainExport: MainExportEvidence,
): DeviceStatus {
  const common = {
    cardKind: 'binary' as const,
    powerVariant: 'live' as const,
    factText: resolveFactText(battery, hold),
    reading: battery.level.kind === 'observed' ? { kind: 'battery' as const, percent: battery.level.percent } : null,
    rail: null,
    limited: false,
    wouldLimit: false,
    canEaseOff: false,
    controlOffDrawing: false,
    holdCause: null,
  };
  if (!available) {
    return {
      ...common,
      kind: 'unavailable',
      tone: displayStateTone('unavailable'),
      label: displayStateLabel('unavailable'),
      powerText: null,
      reason: null,
    };
  }
  const { activity, power } = buildSettingsUiPlanHomeBattery(battery, hold, available, mainExport, dryRun);
  if (hold.kind === 'charge_limit' && !dryRun) {
    return {
      ...common,
      kind: 'held',
      tone: displayStateTone('held'),
      label: BATTERY_CHARGE_LIMITED_LABEL,
      limited: true,
      powerText: power.kind === 'observed' && activity === 'charging' ? `${power.kw.toFixed(1)} kW` : null,
      reason: resolveReason(battery, hold, dryRun),
    };
  }
  const kind = activity === 'own_mode' || activity === 'waiting' ? 'idle' : 'active';
  return {
    ...common,
    kind,
    tone: displayStateTone(kind),
    label: BATTERY_STATE_LABELS[activity],
    powerText: power.kind === 'observed' ? `${power.kw.toFixed(1)} kW` : null,
    reason: resolveReason(battery, hold, dryRun),
  };
}

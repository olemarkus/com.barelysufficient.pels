import {
  resolveDisplayStateKind,
  resolveIntentStateKind,
  resolveRawPlanStateKind,
  shouldDisplayExternalOffReason,
} from '../../packages/shared-domain/src/planCardGrammar';
import {
  PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS,
  type PlanStateKind,
} from '../../packages/shared-domain/src/planStateLabels';
import { resolveHeldCardReasonLine } from './planCardReasonLine';
import type { SettingsUiPlanDeviceStarvation } from '../../packages/contracts/src/settingsUi/plan';
import type { DeviceOverviewSnapshot } from '../../packages/contracts/src/deviceOverview';
import type { DeviceStatus } from '../../packages/contracts/src/deviceStatus';
import type { IdleClassification } from '../../packages/contracts/src/idleClassification';
import type { ManualTemperatureHold, PriceTargetShift } from '../../packages/planner-types/src/temperatureSetpoints';
import type { DeviceStatusInput } from './deviceStatusInput';
import { formatDeviceReasonUserFacing, PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';

type TemperatureDevice = DeviceOverviewSnapshot & {
  stateKind?: PlanStateKind;
  starvation?: SettingsUiPlanDeviceStarvation;
  priceTargetShift: PriceTargetShift;
  /** The observer's diagnosis of a device not drawing, when it has one. */
  idleClassification?: IdleClassification;
};

// Shown when a surplus-absorb lift raised this device's setpoint to self-consume solar
// export — explains why the room is warmer than the user's own target. Plain language
// (no "self-consume"/"export" jargon); consistent with the "Use solar surplus" control.
export const TEMPERATURE_SURPLUS_REASON = 'Raised to use your solar power';

// Binary sibling of TEMPERATURE_SURPLUS_REASON: shown on a "Run on solar surplus"
// dump load's card while PELS has turned it ON to soak exported solar. The held
// counterpart ("Waiting for solar surplus") renders through the reason pipeline
// (`awaitingSolarSurplus` → PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS); only the
// active line needs a dedicated string because an active device carries no hold
// reason. Kept in this module (the surplus card-text family) per the PR-7 ruling —
// no separate binary card-text module.
export const BINARY_SURPLUS_ACTIVE_REASON = 'On to use your solar power';

// A surplus run is a benign, user-opted-in posture — surface it ONLY while the
// device is actively running (`kind === 'active'`), mirroring
// `resolveSurplusAbsorbReason` below: the claim "PELS turned this on to use your
// solar" must never sit on an off/held/manual/unavailable card.
//
// Serves BOTH non-temperature modalities. The name is historical (the dump load
// came first) but the question it asks — is a surplus posture the reason this
// device is running right now — is the same for a stepped device tracking its
// surplus, and `surplusAbsorbActive` is set for both. A tracking device is only
// stamped active while parked above its off rung, so a device waiting for sun
// falls through to the hold reason instead, exactly as a dump load does.
export const resolveBinarySurplusReasonLine = (
  device: Pick<DeviceOverviewSnapshot, 'surplusAbsorbActive'>,
  kind: string,
): string | null => (
  device.surplusAbsorbActive === true && kind === 'active'
    ? BINARY_SURPLUS_ACTIVE_REASON
    : null
);

// ─── Temperature line ─────────────────────────────────────────────────────────

export const formatTemperatureTarget = (target: number): string => String(Number(target.toFixed(1)));

// When PELS writes the planned setpoint, by what holds the device now.
export function resolvePlannedTargetTiming(device: DeviceStatusInput, planned: string, source: string): string {
  if (device.execution.targetCommandFailing) {
    const requested = formatTemperatureTarget(device.execution.targetCommandFailing.desired);
    return `PELS will retry setting ${requested} °C${source} automatically.`;
  }
  if (device.execution.targetProgress !== 'undriven') return `PELS is setting ${planned}${source}.`;
  if (device.reason.code === PLAN_REASON_CODES.deferredObjectiveAvoid) {
    return `PELS sets ${planned} when the Smart task runs.`;
  }
  if (device.reason.code === PLAN_REASON_CODES.externalOffHold) {
    return `PELS sets ${planned} when the device is turned on${source}.`;
  }
  return `PELS sets ${planned} when it resumes the device${source}.`;
}

/**
 * The target half of a temperature fact line. One value when the device sits
 * where PELS wants it (`target 22 °C`). When they differ, both, each labelled:
 * `set to 28 °C → planned 22 °C`, the device's own setpoint and the one PELS
 * will write the next time it writes to the device. The labels are what tell an
 * owner which side is which; a bare arrow read as a change in progress, or as
 * before and after.
 */
export const formatTemperatureTargetPair = (currentTarget: number, plannedTarget: number): string => {
  const planned = `${formatTemperatureTarget(plannedTarget)} °C`;
  return currentTarget !== plannedTarget
    ? `set to ${formatTemperatureTarget(currentTarget)} °C → planned ${planned}`
    : `target ${planned}`;
};

export const resolveTemperatureLine = (device: TemperatureDevice): string | null => {
  // The atomic facet is complete when present, so the line either renders in
  // full or not at all — the old "sensor unavailable" partial state is
  // unrepresentable (a device without a sensor reading has no facet and is not
  // a temperature card).
  if (!device.temperature) return null;
  // Middle-dot separator for the data line — em-dash is reserved for status
  // copy (see notes/ui-terminology.md § "Core principle").
  const { currentTemperature, currentTarget, plannedTarget } = device.temperature;
  return `${currentTemperature.toFixed(1)} °C · ${formatTemperatureTargetPair(currentTarget, plannedTarget)}`;
};

// ─── Reason line ─────────────────────────────────────────────────────────────

function formatManualTemperatureHold(hold: ManualTemperatureHold, targetKept: boolean): string {
  const temperature = `${formatTemperatureTarget(hold.targetC)} °C`;
  const target = targetKept ? `Kept at ${temperature}` : `Manual target ${temperature}`;
  const change = hold.releasesOnPriceLevelChange ? 'the price level or mode changes' : 'the mode changes';
  return `${target} until ${change}.`;
}

/** Preserve the device's limiting reason and name the manual target beside it. */
export function withManualTemperatureHoldReason(
  device: DeviceStatusInput, reason: DeviceStatus['reason'], dryRun: boolean,
): DeviceStatus['reason'] {
  const { manualTemperatureHold: hold, temperature, execution } = device;
  if (!hold || !temperature || !execution.available) return reason;
  const targetKept = !dryRun && temperature.currentTarget === hold.targetC
    && temperature.plannedTarget === hold.targetC;
  const holdText = formatManualTemperatureHold(hold, targetKept);
  if (reason === null) return { text: holdText };
  const separator = /[.!?]$/u.test(reason.text) ? ' ' : '. ';
  const addition = `${separator}${holdText}`;
  const { countdown } = reason;
  return {
    ...reason,
    text: reason.text + addition,
    ...(countdown?.kind === 'in_text' ? { countdown: { ...countdown, suffix: countdown.suffix + addition } } : {}),
  };
}

// The held-card line itself lives in `planCardReasonLine.ts`, shared with the
// stepped and generic cards. This module only decides WHEN a temperature card
// shows one (the intent-kind and temperature-evidence gates below).

// A surplus-absorb raise is a benign, user-opted-in boost — surface it ONLY while the device
// is actively running (`kind === 'active'`), the one state where "PELS is running this hotter
// to use your solar" is true. Gating on `active` (rather than excluding held/resuming) keeps
// the line off an off/idle, manual (uncontrolled), or unavailable (offline) card, where the
// claim would contradict the visible "Off · 0.0 kW" state. Extracted so the parent resolver
// stays under the SonarJS / ESLint complexity caps.
const resolveSurplusAbsorbReason = (device: TemperatureDevice, kind: string): string | null => (
  device.surplusAbsorbActive === true && kind === 'active'
    ? TEMPERATURE_SURPLUS_REASON
    : null
);

/**
 * Why the target sits off the mode's own while a price level moves it: the
 * card shows 25 °C above a mode row saying 21 °C during a cheap hour, and this
 * is the line that connects them. Running, or idle at that target with its
 * output on; a held card says what holds it, and an Off card says nothing about
 * a target. The device's own diagnosis wins: "Not drawing power" or a setpoint
 * cap is what the owner needs to read in exactly these hours, since a cheap-hour
 * raise above a heater's own cap is what produces the cap. `raised` and
 * `lowered` are the target's own number, so a cooling unit on a cheap hour reads
 * "Lowered while power is cheap".
 */
export const resolvePriceTargetReason = (
  device: Pick<TemperatureDevice, 'priceTargetShift' | 'currentState' | 'idleClassification'>,
  kind: string,
): string | null => {
  const shift = device.priceTargetShift;
  if (shift.kind !== 'shifted') return null;
  if (device.idleClassification !== undefined && device.idleClassification !== 'near_target_idle') return null;
  if (kind !== 'active' && (kind !== 'idle' || device.currentState === 'off')) return null;
  return `${shift.direction === 'raised' ? 'Raised' : 'Lowered'} while power is ${shift.priceLevel}`;
};

// Plan-INTENT kind (raw + the idle→held upgrade): a hold/wait reason means
// the plan is holding the device back even when the planner marked it
// inactive, so the reason line renders for those cards too. Simulation only
// changes the state word, never whether the reason renders. Extracted so the
// parent resolver stays under the complexity cap.
const resolveTemperatureIntentKind = (device: TemperatureDevice, reasonCode: string) => (
  resolveIntentStateKind({
    // Same precomputed-kind check as the card views (resolveRawPlanStateKind)
    // so the reason line can never desync from the displayed state word on a
    // snapshot that already carries a producer-resolved `stateKind`.
    kind: resolveRawPlanStateKind(device),
    reasonCode,
    starved: device.starvation?.isStarved === true,
  })
);

const resolveHeldLine = (
  device: TemperatureDevice,
): string => resolveHeldCardReasonLine(device.reason, device.starvation);

const resolveTemperaturePlanReasonLine = (device: TemperatureDevice): string | null => {
  const reasonCode = (device.reason as { code?: string } | undefined)?.code ?? '';
  const kind = resolveTemperatureIntentKind(device, reasonCode);

  // A temperature card can be binary-commanded while retaining observational
  // temperature facts. It deliberately has no planned temperature, so answer
  // before the temperature-evidence gate below.
  if (kind === 'held' && device.shedAction === 'turn_off') return resolveHeldLine(device);
  // PELS is not sending this device a turn-on (`getInactiveReason`): a failed
  // start waiting for its retry, say. That is a binary fact too, and the card
  // gives the same line an on/off card does.
  if (reasonCode === PLAN_REASON_CODES.inactive) return formatDeviceReasonUserFacing(device.reason);

  if (!device.temperature) return null;

  const surplusReason = resolveSurplusAbsorbReason(device, kind);
  if (surplusReason !== null) return surplusReason;
  const priceReason = resolvePriceTargetReason(device, kind);
  if (priceReason !== null) return priceReason;

  if (kind !== 'held' && kind !== 'resuming') return null;
  // The card's bold state word already says "Resuming" (2026-07 card
  // grammar) — a reason line repeating it was pure duplication.
  if (kind === 'resuming') return null;
  return resolveHeldLine(device);
};

// This reason explains a binary OFF fact rather than a temperature decision,
// so it must survive even when temperature evidence is absent. Generic cards
// already format the same reason through `formatDeviceReasonUserFacing`;
// keeping it here gives temperature cards the same one-line explanation.
export const resolveTemperatureReasonLine = (
  device: TemperatureDevice,
  dryRun = false,
): string | null => {
  const reasonCode = (device.reason as { code?: string } | undefined)?.code;
  const displayKind = resolveDisplayStateKind({
    kind: resolveRawPlanStateKind(device),
    reasonCode,
    starved: device.starvation?.isStarved === true,
    dryRun,
    currentState: device.currentState,
  });
  return shouldDisplayExternalOffReason(displayKind, reasonCode)
    ? PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS
    : resolveTemperaturePlanReasonLine(device);
};

import { state, hasActiveDeadlineObjective } from '../state.ts';
import { RESPECT_EXTERNAL_OFF_DEVICES } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { createSerializedAsyncRunner, writeFreshSetting } from './settingsWrite.ts';
import { readLastResortSetup } from '../devicePowerSetup.ts';
import { resolveDeviceDetailControlState, usesLastResortControls } from './controlState.ts';
import { showToast } from '../toast.ts';
import { supportsTemperatureDevice, type SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { isUnknownRecord } from '../../../../shared-domain/src/recordGuards.ts';

/**
 * "Leave off until turned on again" — the per-device opt-in that makes an
 * outside-off action win over PELS's plan until the device is turned on again.
 *
 * Shown only for devices PELS can actually switch: the runtime gate is
 * binary-capability-only, so offering it for a temperature-only device would be
 * a switch that silently does nothing. Ordinary power limiting and last-resort
 * control both honor this hold. An existing opt-in can always be removed.
 *
 * THE GATE IS NOT ABOUT DETECTION, and it does not make the hold safe with Flows.
 * Detection is plan-independent (`lib/observer/externalOffHoldDetection.ts`), so an
 * outside OFF is recorded whatever the control state — including one a Flow
 * sends. That is why the gate was once removed to let a Flow-booked device (the
 * cheap-hour recipe keeps Power-limit control off by default) opt in while
 * control was off, and why that was reverted: the recipe's closing Flow turns
 * the device off, which arms the hold, and its opening Flow only turns
 * Power-limit control back on, which does not start the device again. Letting
 * the switch advertise that pattern steered owners into a device that never
 * restarts. The owner docs now say a Flow's OFF counts (`docs/configuration.md`).
 *
 * ON/OFF ONLY. The hold says nothing about a thermostat's setpoint: PELS keeps
 * writing the temperature it would write anyway unless the owner selected
 * "Keep the new temperature" (`notes/temperature-ownership.md`). A temperature
 * device gets a second hint saying so, because an owner who tests the hold
 * assumes PELS has taken its hands off the device entirely — one did, and
 * reported the setpoint "being restored" as a bug.
 *
 * NOT FOR A CHARGING-ACTIVITY AXIS. A charger whose binary axis reports whether
 * the car charges now (`controlAdapter.binaryAxis`) turns it off when the car
 * pauses by itself too, so the runtime never starts a hold there from an
 * outside stop (`lib/observer/externalOffHoldDetection.ts`). The switch is not
 * offered for it; an existing opt-in stays visible, with a hint, so it can be
 * removed. Such an opt-in still holds the charger off when PELS releases its
 * own solar-surplus posture, so the hint names only the stop it cannot see.
 */

// Queried here rather than in `dom.ts` because these elements have exactly
// one consumer (this module) and `dom.ts` sits at its 500-line ceiling — the
// same reason `capacity.ts` and `power.ts` hold their own refs.
const q = <T extends Element>(id: string): T | null => document.querySelector<T>(id);
const rowEl = q<HTMLElement>('#device-detail-respect-external-off-row');
const toggleEl = q<HTMLElement & { selected: boolean; disabled: boolean }>(
  '#device-detail-respect-external-off',
);
const powerLimitHintEl = q<HTMLElement>('#device-detail-respect-external-off-power-limit-hint');
const smartTaskHintEl = q<HTMLElement>('#device-detail-respect-external-off-smart-task-hint');
const temperatureHintEl = q<HTMLElement>('#device-detail-respect-external-off-temperature-hint');
const chargingActivityHintEl = q<HTMLElement>('#device-detail-respect-external-off-charging-activity-hint');

const runSerializedRespectExternalOffWrite = createSerializedAsyncRunner();

/**
 * Strict whole-map read: `null` for anything the runtime would reject, so the
 * caller falls back to its last-known map rather than persisting a corrupt read.
 */
const readStrictBooleanMap = (value: unknown): Record<string, boolean> | null => {
  if (!isUnknownRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) return null;
  return Object.fromEntries(entries);
};

const hasActiveSmartTask = (deviceId: string): boolean => hasActiveDeadlineObjective(deviceId);

/**
 * Power-limit-off is the more fundamental blocker, so its hint wins when both
 * apply. The smart-task hint is a WARNING, not a blocker: an explicit off action
 * is meant to beat a smart task, so the switch stays usable and the hint just
 * makes the deadline consequence visible.
 */
const applyRespectExternalOffDisabledState = (
  deviceId: string,
  isManaged: boolean,
  optedIn: boolean,
  canSwitch: boolean,
  lastResort: boolean,
): void => {
  const powerLimitOff = !canSwitch;
  if (toggleEl) {
    // An already-opted-in device stays TOGGLEABLE whatever the current blockers.
    // Otherwise a device that stops qualifying — power metadata disappears,
    // native wiring becomes required, Managed switched off — leaves the user no
    // way to remove the opt-in, and PELS silently starts honouring it again if
    // the device later qualifies. Same escape-hatch rule that keeps the row visible.
    toggleEl.disabled = !optedIn && (powerLimitOff || !isManaged);
  }
  if (powerLimitHintEl) {
    powerLimitHintEl.hidden = !powerLimitOff || !isManaged;
    powerLimitHintEl.textContent = lastResort
      ? 'Set up last-resort control or add a power reading to use this setting.'
      : 'Turn on Power-limit control above first. This setting applies when PELS controls whether the device runs.';
  }
  if (smartTaskHintEl) {
    smartTaskHintEl.hidden = lastResort || !hasActiveSmartTask(deviceId);
  }
};

/**
 * An on/off switch and an ordinary or last-resort grant let PELS act on this
 * preference. The row stays visible after opt-in so the owner can clear it
 * if the device stops qualifying.
 */
const reportsChargingActivity = (device: SettingsUiDeviceDetailItem | null): boolean => (
  device?.controlAdapter?.binaryAxis === 'charging_activity'
);

const hasSwitchingPermission = (device: SettingsUiDeviceDetailItem | null, lastResort: boolean): boolean => {
  if (device?.binaryControllable !== true || reportsChargingActivity(device)) return false;
  return lastResort
    ? readLastResortSetup(device.id)?.maximumW !== undefined
    : state.controllableMap[device.id] === true;
};

export const syncRespectExternalOffRow = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  if (!rowEl || !toggleEl) return;
  const controlState = resolveDeviceDetailControlState(device, deviceId ?? '');
  const optedIn = deviceId !== null && state.respectExternalOffMap[deviceId] === true;
  const lastResort = usesLastResortControls(device);
  const canSwitch = hasSwitchingPermission(device, lastResort);
  const showRow = deviceId !== null && (canSwitch || optedIn);
  rowEl.hidden = !showRow;
  if (!showRow || deviceId === null) {
    toggleEl.selected = false;
    toggleEl.disabled = true;
    for (const hint of [powerLimitHintEl, smartTaskHintEl, temperatureHintEl, chargingActivityHintEl]) {
      if (hint) hint.hidden = true;
    }
    return;
  }
  toggleEl.selected = optedIn;
  if (temperatureHintEl) {
    // A static capability fact, not a blocker: the row is the same for a plain
    // switch and a thermostat, and only the thermostat's owner needs telling
    // that this switch does not stop PELS setting the temperature.
    temperatureHintEl.hidden = !supportsTemperatureDevice(device);
  }
  const chargingActivity = reportsChargingActivity(device);
  if (chargingActivityHintEl) chargingActivityHintEl.hidden = !chargingActivity;
  applyRespectExternalOffDisabledState(deviceId, controlState.isManaged, optedIn, canSwitch, lastResort);
  // The power-limit hint names a blocker the owner can clear; this one has none.
  if (chargingActivity && powerLimitHintEl) powerLimitHintEl.hidden = true;
};

type RespectExternalOffHandlerDeps = {
  getCurrentDetailDeviceId: () => string | null;
  refreshSharedDeviceViews: () => void;
  refreshOpenDeviceDetail: () => void;
};

export const initRespectExternalOffHandler = ({
  getCurrentDetailDeviceId,
  refreshSharedDeviceViews,
  refreshOpenDeviceDetail,
}: RespectExternalOffHandlerDeps): void => {
  toggleEl?.addEventListener('change', () => {
    const deviceId = getCurrentDetailDeviceId();
    if (!deviceId || !toggleEl) return;

    const nextChecked = toggleEl.selected;
    // Serialized like the other multi-edit detail settings: two quick toggles on
    // a slow bridge would otherwise both read the same pre-write map and write
    // independent copies, and the later completion would silently drop the
    // other device's opt-in.
    void runSerializedRespectExternalOffWrite(async () => writeFreshSetting<Record<string, boolean>>({
      key: RESPECT_EXTERNAL_OFF_DEVICES,
      context: 'device detail',
      logMessage: 'Failed to update leave-off-until-turned-on device',
      toastMessage: 'Failed to update "Leave off until turned on again".',
      // Use the live map as the fallback so a transient null SDK read does not
      // erase every other device's opt-in.
      fallbackValue: state.respectExternalOffMap,
      // Strict, not shape-only. The RUNTIME reader validates the whole map with
      // `isBooleanMap` and, on a malformed value, keeps its own last-good map —
      // so treating a corrupt read as authoritative here would write a map that
      // silently drops opt-ins the runtime is still honouring. Returning `null`
      // makes `writeFreshSetting` mutate the fallback snapshot instead.
      readFresh: readStrictBooleanMap,
      mutate: (currentMap) => {
        // `true` is the only meaningful value — opting out deletes the key — so
        // this also keeps the stored blob sparse and repairs any stale `false`.
        const nextMap = Object.fromEntries(
          Object.entries(currentMap).filter(([id, value]) => value === true && id !== deviceId),
        );
        if (nextChecked) nextMap[deviceId] = true;
        return nextMap;
      },
      commit: (nextMap) => {
        state.respectExternalOffMap = nextMap;
        refreshSharedDeviceViews();
        refreshOpenDeviceDetail();
        // Turning the setting off releases any hold the runtime is currently
        // honouring, which is not otherwise visible on this screen — say so, so
        // the user knows the device is manageable again.
        if (!nextChecked) void showToast('PELS may now resume this device when power is available.');
      },
      rollback: refreshOpenDeviceDetail,
    }));
  });
};

import { supportsTemperatureAdjustments, temperatureAdjustmentGateHint } from './temperaturePolicy.ts';
import { POWER_READING_REMEDY } from '../deviceControlAvailability.ts';
import {
  deviceDetailDumpLoadOpt,
  deviceDetailDumpLoadPowerLimitHint,
  deviceDetailDumpLoadRow,
  deviceDetailSurplusDelta,
  deviceDetailSurplusGateHint,
  deviceDetailSurplusOpt,
  deviceDetailSurplusSection,
  deviceDetailSurplusTemperature,
  deviceDetailSurplusFields,
  deviceDetailSurplusTrackRow,
  deviceDetailSolarPendingHint,
} from '../dom.ts';
import {
  supportsPowerDevice,
  supportsTemperatureDevice,
  type SettingsUiDeviceDetailItem,
} from '../deviceUtils.ts';
import { isEvDevice } from '../../../../shared-domain/src/commandableNow.ts';
import { DEFAULT_SURPLUS_LIFT_C } from '../../../../shared-domain/src/settings/priceOptimization.ts';
import { findLatestDevice,
  resolveManagedState,
  state,
  defaultPriceOptimizationConfig } from '../state.ts';
import { savePriceOptimizationPatch, SURPLUS_ONLY_PRICE_OPTIMIZATION_CONFIG } from './priceOptimizationPatch.ts';
import { resolveDeviceDetailControlMode } from '../deviceKind.ts';
import { isPriceOnlyDevice } from '../operatingMode.ts';
import { resolveDeviceDetailControlState } from './controlState.ts';
import { isSurplusOptedIn, solarSetupMissingFor, surplusControlVisibleFor } from './solarAvailability.ts';

const SURPLUS_SAVE_FAILED = 'Failed to save solar surplus settings';

const parseSurplusDeltaInput = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseFloat(value || '');
  // Raise-only and bounded; a non-finite, negative, or wild value snaps to the default.
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 20) return fallback;
  return parsed;
};

const readSurplusInputs = (): { surplusWilling: boolean; surplusDelta: number } => ({
  surplusWilling: deviceDetailSurplusOpt?.selected || false,
  surplusDelta: parseSurplusDeltaInput(deviceDetailSurplusDelta?.value, DEFAULT_SURPLUS_LIFT_C),
});

export const setDeviceDetailSurplusValues = (deviceId: string) => {
  const config = state.priceOptimizationSettings[deviceId];
  if (deviceDetailSurplusDelta) {
    deviceDetailSurplusDelta.value = (config?.surplusDelta ?? DEFAULT_SURPLUS_LIFT_C).toString();
  }
};

// Why the solar lift cannot apply right now, while it may: the switch is
// disabled and, if it is on, its boost field is too. Only a device without a
// temperature target hides the block.
const resolveSurplusGateHint = (
  canControlTemperature: boolean,
  disabledHint: string,
  isManaged: boolean,
): string | null => {
  if (!canControlTemperature) {
    return disabledHint;
  }
  if (!isManaged) return 'Turn on Managed by PELS in Setup to use solar surplus.';
  return null;
};

/**
 * The Solar surplus card holds every solar switch the page offers: Use solar
 * surplus on a temperature device, Run on solar surplus on an on/off device,
 * Match solar surplus on a stepped or continuous one (an EV charger keeps that
 * one in its Charging card), and the note on what the home still needs for
 * them. Runs after those rows are synced; the card shows while any of
 * them does.
 */
export const updateSurplusSectionVisibility = (device: SettingsUiDeviceDetailItem | null) => {
  if (!deviceDetailSurplusSection || !deviceDetailSurplusOpt) return;
  const temperatureShown = syncSurplusTemperatureBlock(device);
  const rowShown = [deviceDetailDumpLoadRow, deviceDetailSurplusTrackRow, deviceDetailSolarPendingHint]
    .some((row) => row !== null && !row.hidden && deviceDetailSurplusSection?.contains(row));
  deviceDetailSurplusSection.style.display = temperatureShown || rowShown ? 'block' : 'none';
};

// The temperature lift: its switch, explanation and boost field. Shown only for
// a temperature device. Returns whether it shows.
const syncSurplusTemperatureBlock = (device: SettingsUiDeviceDetailItem | null): boolean => {
  if (!deviceDetailSurplusOpt) return false;
  const offered = device ? surplusControlVisibleFor(device.id) : false;
  const applicable = supportsTemperatureDevice(device) && (offered || deviceDetailSurplusOpt.selected);
  if (deviceDetailSurplusTemperature) deviceDetailSurplusTemperature.hidden = !applicable;
  if (!applicable) return false;
  const isManaged = device ? resolveManagedState(device.id) : false;
  // The surplus lift reaches only a device with a power reading
  // (`lib/plan/planSurplusAbsorb.ts`), unlike its mode target and price shift.
  const supportsPower = supportsPowerDevice(device);
  const gateHint = resolveSurplusGateHint(
    supportsPower && supportsTemperatureAdjustments(device),
    supportsPower
      ? temperatureAdjustmentGateHint(device)
      : `Solar surplus needs a power reading: ${POWER_READING_REMEDY}.`,
    isManaged,
  );
  // The boost field is Use solar surplus's setting: hidden while it is off.
  if (deviceDetailSurplusFields) deviceDetailSurplusFields.hidden = !deviceDetailSurplusOpt.selected;
  if (deviceDetailSurplusDelta) deviceDetailSurplusDelta.disabled = gateHint !== null;
  if (deviceDetailSurplusGateHint) {
    deviceDetailSurplusGateHint.textContent = gateHint ?? '';
    deviceDetailSurplusGateHint.hidden = gateHint === null;
  }
  return true;
};

export const initDeviceDetailSurplusOptHandlers = (params: {
  getCurrentDetailDeviceId: () => string | null;
}) => {
  const autoSaveSurplus = async () => {
    const deviceId = params.getCurrentDetailDeviceId();
    if (!deviceId) return;
    const device = findLatestDevice(deviceId);
    if (!supportsTemperatureAdjustments(device)) return;

    const { surplusWilling, surplusDelta } = readSurplusInputs();
    const saved = await savePriceOptimizationPatch(
      deviceId,
      { surplusWilling, surplusDelta },
      defaultPriceOptimizationConfig,
      SURPLUS_SAVE_FAILED,
      () => {
        if (params.getCurrentDetailDeviceId() !== deviceId) return;
        setDeviceDetailSurplusValues(deviceId);
        const restored = state.priceOptimizationSettings[deviceId];
        if (deviceDetailSurplusOpt) deviceDetailSurplusOpt.selected = restored?.surplusWilling ?? false;
      },
    );
    // Only re-bind if the user is still on this device's panel — a late save for
    // device A must not rewrite device B's open panel (mirrors priceOpt). Re-binds
    // the delta input to the saved (snapped) value so an out-of-range entry doesn't
    // leave the field showing a number we didn't persist, and re-evaluates the
    // section's visibility against the current switch state.
    if (saved && params.getCurrentDetailDeviceId() === deviceId) {
      setDeviceDetailSurplusValues(deviceId);
      updateSurplusSectionVisibility(findLatestDevice(deviceId));
    }
  };

  // The boost field follows the switch at once, before the save resolves.
  deviceDetailSurplusOpt?.addEventListener('change', () => {
    const deviceId = params.getCurrentDetailDeviceId();
    updateSurplusSectionVisibility(deviceId ? findLatestDevice(deviceId) : null);
  });
  deviceDetailSurplusOpt?.addEventListener('change', autoSaveSurplus);
  deviceDetailSurplusDelta?.addEventListener('change', autoSaveSurplus);
  initDeviceDetailDumpLoadHandlers(params);
};

// ─── "Run on solar surplus" — binary dump-load posture ────────────────────────
//
// The SAME `surplusWilling` opt-in, disambiguated by modality: on a plain binary
// (on/off) device it means "PELS keeps this device off and turns it on while the
// home exports enough solar to cover it" (`surplusDelta` is ignored). Gate
// mirrors the runtime candidacy (`resolveSurplusOnlyPosture`): managed +
// power-limit-controllable binary device, not temperature, not stepped, not EV —
// and, unlike the temperature sections above, ALSO `canManageDevice` from day
// one (gating the device-detail Price-response + Solar-surplus sections on
// `canManageDevice` is fixed here for the new section; the pre-existing
// temperature gating is deliberately left unchanged in this PR).

// Device-shape candidacy WITHOUT the solar-presence gate: managed,
// power-limit-controllable binary device, not temperature/stepped/EV. Mirrors the
// runtime `resolveSurplusOnlyPosture` (which likewise never checks solar presence —
// solar is a UI-offer concern, not a runtime one).
export const isDumpLoadDeviceShape = (
  device: SettingsUiDeviceDetailItem | null,
  controlState: ReturnType<typeof resolveDeviceDetailControlState>,
): boolean => {
  if (!device) return false;
  if (!controlState.canManageDevice || !controlState.isManaged) return false;
  // A thermostat whose temperature control is disabled is still a temperature
  // device, not a solar dump load: the opt-in only authorizes capacity on/off.
  if (supportsTemperatureDevice(device)) return false;
  // Binary modality mirrors the runtime discriminant: capability presence.
  if (device.binaryControllable !== true) return false;
  if (isEvDevice(device)) return false;
  // Stepped / continuous / EV-preset control modes are stepped-load territory —
  // the dump-load posture is for plain on/off loads only.
  if (resolveDeviceDetailControlMode(device) !== 'default') return false;
  return true;
};

// The dump-load posture only takes effect when PELS actually controls the device's
// on/off — in a metered home, runtime `toPlanDevice` gates `surplusOnly` on `isCapacityControlEnabled`
// = managed AND power-limit-controllable. Mirror the controllable half here
// (managed is already in `isDumpLoadDeviceShape`) so the toggle never silently
// does nothing: with Power-limit control off, the saved `surplusWilling` is
// ignored at runtime. Without a whole-home meter there is no Power-limit
// control to turn on, and the solar switch itself is the grant.
export const allowsSolarControl = (deviceId: string): boolean => (
  isPriceOnlyDevice(deviceId) || state.controllableMap[deviceId] === true
);

/**
 * Sync the "Run on solar surplus" row for the open device, shown for the right
 * kind of device. The switch reflects the persisted `surplusWilling`, and is disabled — with a
 * visible "why" hint — while the device's Power-limit control is off (the
 * posture would be inert at runtime; recourse is right above in the same
 * cluster). A Smart task does not lock it: between the periods the task books,
 * the device keeps running on surplus (owner ruling 2026-11-17).
 * While the home still needs something for solar, the note under it says that first.
 */
const applyDumpLoadDisabledState = (deviceId: string): void => {
  const solarMissing = solarSetupMissingFor(deviceId);
  const powerLimitOff = !allowsSolarControl(deviceId);
  if (deviceDetailDumpLoadOpt) deviceDetailDumpLoadOpt.disabled = solarMissing || powerLimitOff;
  if (deviceDetailDumpLoadPowerLimitHint) {
    deviceDetailDumpLoadPowerLimitHint.hidden = solarMissing || !powerLimitOff;
  }
};

const hideDumpLoadRow = (): void => {
  if (deviceDetailDumpLoadOpt) {
    deviceDetailDumpLoadOpt.selected = false;
    deviceDetailDumpLoadOpt.disabled = true;
  }
  if (deviceDetailDumpLoadPowerLimitHint) deviceDetailDumpLoadPowerLimitHint.hidden = true;
};

export const setDeviceDetailDumpLoadControl = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
) => {
  if (!deviceDetailDumpLoadRow || !deviceDetailDumpLoadOpt) return;
  const controlState = resolveDeviceDetailControlState(device, deviceId ?? '');
  const shape = deviceId !== null && isDumpLoadDeviceShape(device, controlState);
  const showRow = shape && surplusControlVisibleFor(deviceId);
  deviceDetailDumpLoadRow.hidden = !showRow;
  if (!showRow || !deviceId) {
    hideDumpLoadRow();
    return;
  }
  deviceDetailDumpLoadOpt.selected = isSurplusOptedIn(deviceId);
  applyDumpLoadDisabledState(deviceId);
};

const initDeviceDetailDumpLoadHandlers = (params: {
  getCurrentDetailDeviceId: () => string | null;
}) => {
  const autoSaveDumpLoad = async () => {
    const deviceId = params.getCurrentDetailDeviceId();
    if (!deviceId || !deviceDetailDumpLoadOpt) return;
    const device = findLatestDevice(deviceId);
    const controlState = resolveDeviceDetailControlState(device, deviceId);
    // Shape-only (not the solar-offer gate): a user opting OUT while the solar
    // device has disappeared must still be able to save — the escape hatch would
    // be dead otherwise (`resolveSurplusControlAvailable` would reject the opt-out).
    if (!isDumpLoadDeviceShape(device, controlState)) return;

    // An existing entry keeps its other fields and only flips `surplusWilling`,
    // the one field a dump load reads.
    const rebind = (): void => {
      if (params.getCurrentDetailDeviceId() === deviceId) {
        setDeviceDetailDumpLoadControl(deviceId, findLatestDevice(deviceId));
      }
    };
    if (await savePriceOptimizationPatch(
      deviceId,
      { surplusWilling: deviceDetailDumpLoadOpt.selected },
      SURPLUS_ONLY_PRICE_OPTIMIZATION_CONFIG,
      SURPLUS_SAVE_FAILED,
      rebind,
    )) rebind();
  };

  deviceDetailDumpLoadOpt?.addEventListener('change', autoSaveDumpLoad);
};

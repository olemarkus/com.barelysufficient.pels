import { isPriceOnlyDevice } from '../operatingMode.ts';
import { notifySetupPathChange } from '../setupPathFacts.ts';
import { manualTemperaturePowerHint } from './temperaturePolicy.ts';
import { confirmTemperatureControlChange, turnsOffTemperatureAdjustments } from './temperatureControlConfirmation.ts';
import { TEMPERATURE_CONTROL_MODES } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import {
  blocksTemperatureSmartTasks,
  isTemperatureControlMode,
  readTemperatureControlModes,
  resolveTemperatureControlMode,
  temperatureControlDisabledDevices,
  type TemperatureControlMode,
  type TemperatureControlModes,
} from '../../../../shared-domain/src/settings/temperatureControl.ts';
import { findLatestDevice, state, hasActiveDeadlineObjective } from '../state.ts';
import { supportsTemperatureDevice, type SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import type { MdFilledSelectElement } from '../dom.ts';
import { createSerializedAsyncRunner, writeFreshSetting } from './settingsWrite.ts';

const rowEl = document.querySelector<HTMLElement>('#device-detail-temperature-control-disabled-row');
const selectEl = document.querySelector<MdFilledSelectElement>('#device-detail-temperature-control-disabled');
const hintEl = document.querySelector<HTMLElement>('#device-detail-temperature-control-hint');
const powerHintEl = document.querySelector<HTMLElement>('#device-detail-temperature-control-power-hint');
const smartTaskHintEl = document.querySelector<HTMLElement>(
  '#device-detail-temperature-control-disabled-smart-task-hint',
);
const runSerializedWrite = createSerializedAsyncRunner();
const pendingSelections = new Map<string, TemperatureControlMode>();

const HINTS: Record<TemperatureControlMode, string> = {
  mode: 'PELS uses the current mode’s target and adjusts it for prices and power limits. '
    + 'If the temperature changes elsewhere, PELS returns it to this target.',
  external: 'PELS keeps new temperature settings. Other power controls work if this device has them. '
    + 'If PELS has changed the target, it stays there until you adjust it. '
    + 'With this choice the device cannot take a Smart task.',
  update_mode: 'Temperature changes on the device, in Homey, or from another app or Flow '
    + 'are saved as this device’s target in the current mode. PELS uses saved targets when modes change. '
    + 'Price and solar temperature adjustments are not applied. '
    + 'While a Smart task controls this device, a change made outside PELS is not saved.',
  hold_until_change: 'PELS keeps temperature changes made on the device, in Homey, or from another app or Flow. '
    + 'Normal control resumes when the price level or mode changes.',
};

const temperatureHint = (deviceId: string, selected: TemperatureControlMode): string => {
  if (isPriceOnlyDevice(deviceId) && selected === 'mode') {
    return 'PELS adjusts the mode target for prices. If the temperature changes elsewhere, it returns to this target.';
  }
  return HINTS[selected];
};

const syncPowerHint = (device: SettingsUiDeviceDetailItem, selected: TemperatureControlMode): void => {
  if (!powerHintEl) return;
  powerHintEl.hidden = selected === 'mode';
  if (selected !== 'mode') powerHintEl.textContent = manualTemperaturePowerHint(device, selected);
};

export const syncTemperatureControlDisabledRow = (device: SettingsUiDeviceDetailItem | null): void => {
  if (!rowEl || !selectEl) return;
  rowEl.hidden = !supportsTemperatureDevice(device);
  if (device === null || rowEl.hidden) return;
  const { id } = device;
  const selected = pendingSelections.get(id)
    ?? resolveTemperatureControlMode(state.temperatureControlModes, state.temperatureControlDisabledMap, id);
  selectEl.value = selected;
  selectEl.disabled = pendingSelections.has(id);
  const hasTask = hasActiveDeadlineObjective(id);
  for (const option of selectEl.querySelectorAll<HTMLElement>('md-select-option')) {
    const value = option.getAttribute('value');
    option.toggleAttribute('disabled', hasTask && isTemperatureControlMode(value) && value !== selected
      && blocksTemperatureSmartTasks(value));
  }
  syncPowerHint(device, selected);
  if (hintEl) hintEl.textContent = temperatureHint(id, selected);
  if (smartTaskHintEl) smartTaskHintEl.hidden = !hasTask || blocksTemperatureSmartTasks(selected);
};

type HandlerDeps = {
  getCurrentDetailDeviceId: () => string | null;
  refreshSharedDeviceViews: () => void;
  refreshOpenDeviceDetail: () => void;
};

export const initTemperatureControlDisabledHandler = (deps: HandlerDeps): void => {
  const saveSelection = (deviceId: string, next: TemperatureControlMode): void => {
    pendingSelections.set(deviceId, next);
    deps.refreshOpenDeviceDetail();
    void runSerializedWrite(async () => writeFreshSetting<TemperatureControlModes>({
      key: TEMPERATURE_CONTROL_MODES,
      context: 'device detail',
      logMessage: 'Failed to update temperature control',
      toastMessage: 'Failed to save how PELS handles temperature.',
      fallbackValue: state.temperatureControlModes,
      readFresh: readTemperatureControlModes,
      mutate: (current) => ({ ...current, [deviceId]: next }),
      commit: (modes) => {
        pendingSelections.delete(deviceId);
        state.temperatureControlModes = modes;
        state.temperatureControlDisabledMap = temperatureControlDisabledDevices(
          modes, state.temperatureControlDisabledMap,
        );
        notifySetupPathChange();
        deps.refreshSharedDeviceViews();
        deps.refreshOpenDeviceDetail();
      },
      rollback: () => {
        pendingSelections.delete(deviceId);
        deps.refreshOpenDeviceDetail();
      },
    }));
  };
  selectEl?.addEventListener('change', async () => {
    const deviceId = deps.getCurrentDetailDeviceId();
    const next = readTemperatureControlModes({ selected: selectEl.value })?.selected;
    if (!deviceId || !next || (blocksTemperatureSmartTasks(next) && hasActiveDeadlineObjective(deviceId))) {
      deps.refreshOpenDeviceDetail();
      return;
    }
    const previous = resolveTemperatureControlMode(
      state.temperatureControlModes, state.temperatureControlDisabledMap, deviceId,
    );
    if (next === previous) return;
    // Keep the saved selection and its effective controls visible until confirmed.
    deps.refreshOpenDeviceDetail();
    const device = findLatestDevice(deviceId);
    if (!device) return;
    if (!turnsOffTemperatureAdjustments(previous) && turnsOffTemperatureAdjustments(next)
      && !await confirmTemperatureControlChange(device, next)) return;
    if (deps.getCurrentDetailDeviceId() !== deviceId
      || (blocksTemperatureSmartTasks(next) && hasActiveDeadlineObjective(deviceId))
      || resolveTemperatureControlMode(state.temperatureControlModes, state.temperatureControlDisabledMap, deviceId)
        !== previous) return;
    saveSelection(deviceId, next);
  });
};

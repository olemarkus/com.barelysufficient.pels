import { isLastResortConfigured } from './devicePowerSetup.ts';
import { currentSetupJourney } from './setupJourneyState.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import {
  getPrimaryTargetCapability,
  normalizeTargetCapabilityValue,
} from '../../../shared-domain/src/targetCapabilities.ts';
import { getTargetCapabilityStep } from './targetCapabilityStep.ts';
import {
  modeSelect,
  priorityList,
  priorityEmpty,
  priorityBatteryNote,
  modeNewInput,
} from './dom.ts';
import {
  closeModeNameEditor,
  initModeEditor,
} from './modeEditor.ts';
import { getSetting, setSetting } from './homey.ts';
import {
  MAIN_HOME_ID,
  CAPACITY_PRIORITIES,
  MODE_DEVICE_TARGETS,
  OPERATING_MODE_SETTING,
  homeScopedSettingsKey,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { showToast, showToastError } from './toast.ts';
import { resolveManagedState, state } from './state.ts';
import { chargingPriorityGroup, orderModePriorityDevices, rankDisplayedModePriorities } from './modePriorityDisplay.ts';
import { renderPriorityBatteryNote } from './deviceDetail/batterySection.ts';
import { createDragHandle } from './components.ts';
import { logSettingsError } from './logging.ts';
import { DEFAULT_MODE_NAME, resolveModeName } from '../../../shared-domain/src/modeLabels.ts';
import { ModePriorityCatalog, readModePriorityCatalog } from '../../../shared-domain/src/settings/modePriorities.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { debouncedSetSetting } from './utils.ts';
import { getHomeIdForUiDevice, getHomeScope } from './homeScope.ts';
import {
  applyModeCatalog,
  captureModeCatalog,
  isModeMutationLocked,
  persistModeRename,
  serializeModeCatalogWrite,
  type ModeCatalogDraft,
  withModeMutationLock,
} from './modeRename.ts';
import { applyCurrentModeRename, refreshCurrentModes } from './currentModes.ts';
import { assertWritableModeDeviceTargets, readModeCatalogPair } from './modeCatalogMaps.ts';
import {
  readBooleanSettingMap, readModeAliases, readModeSettings,
  applyTemperatureControlSettings, applyDeviceStartPolicySettings, applyBatteryControlSettings,
  readStrictBooleanSettingMap, applyDevicePhaseSettings, type ModeSettingsRead,
} from './modeSettingsRead.ts';
import { markDecimalField } from './decimalField.ts';
import { EMPTY_MODE_COPY, prepareModeHomeLoad, showModeCatalogUnavailable } from './modeLoadSurface.ts';
import { savePriorities } from './modePrioritySave.ts';
import { getPriorityRows, initPriorityDrag } from './modePriorityDrag.ts';

export { savePriorities };

type MaterialTextFieldElement = HTMLElement & {
  value: string;
  step: string;
  min: string;
  max: string;
  inputMode: string;
  placeholder: string;
};
type MaterialSelectOptionElement = HTMLElement & {
  value: string;
  selected: boolean;
  displayText: string;
  typeaheadText: string;
};

const createModeOption = (value: string, selected: boolean): MaterialSelectOptionElement => {
  const option = document.createElement('md-select-option') as MaterialSelectOptionElement;
  option.value = value;
  option.setAttribute('value', value);
  // Bypass md-select's deferred headline-slot lookup so its closed label is
  // available synchronously on first paint.
  option.displayText = value;
  option.typeaheadText = value;
  const headline = document.createElement('div');
  headline.slot = 'headline';
  headline.textContent = value;
  option.appendChild(headline);
  if (selected) option.setAttribute('selected', '');
  option.selected = selected;
  return option;
};

const supportsTemperatureDevice = (device: SettingsUiDeviceListItem): boolean => (
  device.deviceType === 'temperature' || Boolean(device.targets?.length));

const getPrimaryTemperatureTarget = (device: SettingsUiDeviceListItem) => getPrimaryTargetCapability(device.targets);

const normalizeDeviceTargetValue = (
  device: SettingsUiDeviceListItem,
  value: number,
): number => normalizeTargetCapabilityValue({ target: getPrimaryTemperatureTarget(device), value });

let modeLoadGeneration = 0;

const selectedModeSettingKey = (baseKey: string, homeId = getHomeScope().selectedHomeId): string => (
  homeScopedSettingsKey(baseKey, homeId)
);

const applyModeSettings = (homeId: string, read: ModeSettingsRead): void => {
  const editingMode = state.editingMode;
  const keepEditingMode = state.loadedModeHomeId === homeId;
  const [, targets] = readModeCatalogPair(read.priorities, read.targets, homeId === MAIN_HOME_ID);
  state.modePriorityCatalog = readModePriorityCatalog(read.priorities)
    ?? (state.loadedModeHomeId === homeId ? state.modePriorityCatalog : new ModePriorityCatalog());
  state.loadedModeHomeId = homeId;
  if (modeSelect) modeSelect.disabled = false;
  state.activeMode = resolveModeName(typeof read.mode === 'string' ? read.mode : DEFAULT_MODE_NAME);
  state.editingMode = currentSetupJourney() !== 'priorities' && keepEditingMode
    && (state.modePriorityCatalog.modes().includes(editingMode) || Object.hasOwn(targets, editingMode))
    ? editingMode
    : state.activeMode;
  state.modeTargets = targets;
  state.controllableMap = readBooleanSettingMap(read.controllables);
  state.managedMap = readBooleanSettingMap(read.managed);
  state.budgetExemptMap = readBooleanSettingMap(read.budgetExempt);
  state.respectExternalOffMap = readStrictBooleanSettingMap(read.respectExternalOff)
    ?? state.respectExternalOffMap;
  applyDevicePhaseSettings(read);
  applyDeviceStartPolicySettings(read);
  applyTemperatureControlSettings(read);
  applyBatteryControlSettings(read);
  state.nativeWiringMap = readBooleanSettingMap(read.nativeWiring);
  state.deviceSettingMapsLoaded = true;
  state.modeAliases = readModeAliases(read.aliases) ?? (keepEditingMode ? state.modeAliases : {});
  renderModeOptions();
};

export const loadModeAndPriorities = async () => {
  modeLoadGeneration += 1;
  const generation = modeLoadGeneration;
  const homeId = getHomeScope().selectedHomeId;
  prepareModeHomeLoad(homeId);
  try {
    const read = await readModeSettings(homeId);
    if (generation !== modeLoadGeneration || homeId !== getHomeScope().selectedHomeId) return;
    applyModeSettings(homeId, read);
    document.dispatchEvent(new Event('modes-loaded'));
  } catch (error) {
    if (generation === modeLoadGeneration && homeId === getHomeScope().selectedHomeId) {
      showModeCatalogUnavailable();
    }
    throw error;
  }
};

export const renderModeOptions = () => {
  const modes = new Set([state.activeMode]);
  Object.keys(state.capacityPriorities || {}).forEach((m) => modes.add(m));
  Object.keys(state.modeTargets || {}).forEach((m) => modes.add(m));
  if (modes.size === 0) modes.add(DEFAULT_MODE_NAME);
  const sortedModes = Array.from(modes).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  if (modeSelect) {
    modeSelect.replaceChildren(
      ...sortedModes.map((mode) => createModeOption(mode, mode === state.editingMode)),
    );
    modeSelect.value = state.editingMode || sortedModes[0] || DEFAULT_MODE_NAME;
  }
};

export const getDesiredTarget = (device: SettingsUiDeviceListItem) => {
  if (!supportsTemperatureDevice(device)) return null;
  const mode = state.editingMode || DEFAULT_MODE_NAME;
  const value = state.modeTargets[mode]?.[device.id];
  if (typeof value === 'number') return normalizeDeviceTargetValue(device, value);
  const firstTarget = device.targets?.find?.(() => true);
  if (firstTarget && typeof firstTarget.value === 'number') {
    return normalizeDeviceTargetValue(device, firstTarget.value);
  }
  return null;
};

const buildModeTargetPlaceholder = (text: string): HTMLElement => {
  const placeholder = document.createElement('span');
  placeholder.className = 'mode-target-placeholder';
  placeholder.textContent = text;
  return placeholder;
};

const buildModeTargetInput = (device: SettingsUiDeviceListItem, desired: number | null): HTMLElement => {
  if (!supportsTemperatureDevice(device)) return buildModeTargetPlaceholder('No temperature target');
  const target = getPrimaryTemperatureTarget(device);
  const tempInput = document.createElement('md-filled-text-field') as MaterialTextFieldElement;
  markDecimalField(tempInput);
  tempInput.step = getTargetCapabilityStep(target).toString();
  tempInput.setAttribute('step', tempInput.step);
  if (typeof target?.min === 'number' && Number.isFinite(target.min)) {
    tempInput.min = target.min.toString();
    tempInput.setAttribute('min', tempInput.min);
  }
  if (typeof target?.max === 'number' && Number.isFinite(target.max)) {
    tempInput.max = target.max.toString();
    tempInput.setAttribute('max', tempInput.max);
  }
  tempInput.placeholder = 'Desired';
  tempInput.setAttribute('placeholder', tempInput.placeholder);
  tempInput.setAttribute('label', 'Target');
  tempInput.setAttribute('aria-label', `Target temperature for ${formatDisplayDeviceName(device.name)}`);
  tempInput.setAttribute('suffix-text', '°C');
  tempInput.value = desired === null ? '' : desired.toString();
  tempInput.dataset.deviceId = device.id;
  tempInput.className = 'mode-target-input';
  tempInput.addEventListener('change', () => {
    const value = parseFloat(tempInput.value);
    if (Number.isFinite(value)) {
      tempInput.value = normalizeDeviceTargetValue(device, value).toString();
    }
    void applyTargetChange(device.id, tempInput.value);
  });
  return tempInput;
};

const buildModeRowHint = (className: string, text: string): HTMLElement => {
  const hint = document.createElement('span');
  hint.className = `field__hint ${className}`;
  hint.textContent = text;
  return hint;
};

const buildPriorityRow = (device: SettingsUiDeviceListItem, sharedPriority: boolean) => {
  const row = document.createElement('li');
  row.className = 'device-row draggable mode-row';
  row.dataset.deviceId = device.id;

  const name = document.createElement('div');
  name.className = 'device-row__name entity-name';
  const nameText = document.createElement('span');
  nameText.className = 'mode-row__name-text';
  nameText.textContent = formatDisplayDeviceName(device.name);
  name.appendChild(nameText);
  const group = chargingPriorityGroup(device);
  if (group !== undefined) row.dataset.priorityGroup = group;
  if (sharedPriority) {
    name.appendChild(buildModeRowHint(
      'mode-row__shared-priority', 'Shares priority with the other chargers on this installation.',
    ));
  }

  const lastResort = isLastResortConfigured(device.id);
  const hasTemperature = supportsTemperatureDevice(device);
  if (lastResort && hasTemperature) {
    name.appendChild(buildModeRowHint('mode-row__last-resort', 'Last resort'));
  }

  const input = lastResort && !hasTemperature ? buildModeTargetPlaceholder('Last resort')
    : buildModeTargetInput(device, getDesiredTarget(device));

  const badge = document.createElement('span');
  badge.className = 'priority-badge pels-text-caption';
  badge.textContent = '…';

  const badgeWrap = document.createElement('div');
  badgeWrap.className = 'mode-row__inputs';
  badgeWrap.appendChild(badge);

  row.append(createDragHandle(), name, input, badgeWrap);
  return row;
};

export const renderPriorities = (devices: SettingsUiDeviceListItem[]) => {
  if (!priorityList) return;
  const selectedHomeId = getHomeScope().selectedHomeId;
  if (state.loadedModeHomeId !== selectedHomeId) return;
  priorityList.innerHTML = '';
  const managedDevices = devices.filter((device) => (
    resolveManagedState(device.id)
    && getHomeIdForUiDevice(device.id) === selectedHomeId
  ));
  const lastResortHelp = document.getElementById('priority-last-resort-help');
  if (lastResortHelp) lastResortHelp.hidden = !managedDevices.some(({ id }) => isLastResortConfigured(id));
  if (!managedDevices.length) {
    priorityEmpty.textContent = EMPTY_MODE_COPY;
    priorityEmpty.hidden = false;
    renderPriorityBatteryNote(priorityBatteryNote, []);
    return;
  }
  priorityEmpty.hidden = true;

  const editingMode = state.editingMode || DEFAULT_MODE_NAME;
  const listedMembers = new Map<string, number>();
  for (const device of managedDevices) {
    const group = chargingPriorityGroup(device);
    if (group !== undefined) listedMembers.set(group, (listedMembers.get(group) ?? 0) + 1);
  }
  for (const device of orderModePriorityDevices(state.modePriorityCatalog, editingMode, managedDevices)) {
    const group = chargingPriorityGroup(device);
    const sharesPriority = group !== undefined && (listedMembers.get(group) ?? 0) > 1;
    priorityList.appendChild(buildPriorityRow(device, sharesPriority));
  }

  initPriorityDrag(refreshPriorityBadges, () => renderPriorities(state.latestDevices));
  refreshPriorityBadges();
};

export const setEditingMode = (mode: string) => {
  state.editingMode = resolveModeName(mode);
  renderModeOptions();
  renderPriorities(state.latestDevices);
};

export const renameMode = async (oldName: string, newName: string) => {
  const homeId = getHomeScope().selectedHomeId;
  if (state.loadedModeHomeId !== homeId) return;
  await withModeMutationLock(homeId, async () => {
    const { result, catalog } = await persistModeRename({
      oldName,
      newName,
      homeId,
      catalog: captureModeCatalog(),
    });
    if (result === 'duplicate') {
      await showToast('Mode name already exists.', 'warn');
      return;
    }
    if (result === 'noop') return;
    applyCurrentModeRename(homeId, oldName.trim(), newName.trim());
    if (state.loadedModeHomeId !== homeId) return;
    applyModeCatalog(catalog);
    renderModeOptions();
    renderPriorities(state.latestDevices);
    void showToast(`Renamed mode to ${newName.trim()}`, 'ok');
  });
};

const refreshPriorityBadges = () => {
  const rows = getPriorityRows();
  rankDisplayedModePriorities(rows, (row) => row.dataset.priorityGroup).forEach(({ item, rank }) => {
    const badge = item.querySelector<HTMLElement>('.priority-badge');
    if (badge) badge.textContent = `#${rank}`;
  });
  // Said for the order on screen, so a drag that moves a battery updates it.
  renderPriorityBatteryNote(priorityBatteryNote, rows.map((row) => row.dataset.deviceId ?? ''));
};

export const applyTargetChange = async (deviceId: string, rawValue: string) => {
  try {
    const homeId = getHomeScope().selectedHomeId;
    if (state.loadedModeHomeId !== homeId || isModeMutationLocked(homeId)) return;
    const mode = resolveModeName(modeSelect?.value || state.editingMode || DEFAULT_MODE_NAME);
    state.editingMode = mode;
    const val = parseFloat(rawValue);
    if (!Number.isFinite(val)) return;
    const device = state.latestDevices.find((entry) => entry.id === deviceId);
    const normalizedValue = device ? normalizeDeviceTargetValue(device, val) : val;
    if (!state.modeTargets[mode]) state.modeTargets[mode] = {};
    state.modeTargets[mode][deviceId] = normalizedValue;
    const targetsForSave = Object.fromEntries(
      Object.entries(state.modeTargets).map(([name, entries]) => [name, { ...entries }]),
    );
    await serializeModeCatalogWrite(homeId, () => (
      debouncedSetSetting(
        selectedModeSettingKey(MODE_DEVICE_TARGETS, homeId),
        () => targetsForSave,
      )
    ));
  } catch (error) {
    await logSettingsError('Failed to update mode target', error, 'applyTargetChange');
    await showToastError(error, 'Failed to update mode target.');
  }
};

const buildPrioritiesFromDeviceIds = (deviceIds: readonly string[]) => (
  Object.fromEntries(deviceIds.map((deviceId, index) => [deviceId, index + 1]))
);

const getPriorityTemplate = (
  priorities: Record<string, Record<string, number>>,
  templateMode: string,
  deviceIds: readonly string[],
) => {
  const template = priorities[templateMode] || priorities.Home || {};
  return Object.keys(template).length > 0
    ? template
    : buildPrioritiesFromDeviceIds(deviceIds);
};

const getTargetTemplate = (
  targets: Record<string, Record<string, number>>,
  templateMode: string,
) => (
  targets[templateMode]
  || targets.Home
  || {}
);

const ensureModeTemplates = async (
  mode: string,
  homeId: string,
  captured: ModeCatalogDraft,
): Promise<ModeCatalogDraft> => {
  const templateMode = captured.activeMode || DEFAULT_MODE_NAME;
  const deviceIds = state.latestDevices
    .filter((device) => getHomeIdForUiDevice(device.id) === homeId)
    .map((device) => device.id);
  const [prioritiesRaw, targetsRaw] = await Promise.all([
    getSetting(
    selectedModeSettingKey(CAPACITY_PRIORITIES, homeId),
    ),
    getSetting(
      selectedModeSettingKey(MODE_DEVICE_TARGETS, homeId),
    ),
  ]);
  const [storedPriorities, storedTargets] = readModeCatalogPair(prioritiesRaw, targetsRaw, homeId === MAIN_HOME_ID);
  const priorities = {
    ...storedPriorities,
    ...captured.priorities,
  };
  const targets = {
    ...storedTargets,
    ...captured.targets,
  };
  return {
    ...captured,
    editingMode: mode,
    priorities: priorities[mode]
      ? priorities
      : {
        ...priorities,
        [mode]: { ...getPriorityTemplate(priorities, templateMode, deviceIds) },
      },
    targets: targets[mode]
      ? targets
      : {
        ...targets,
        [mode]: { ...getTargetTemplate(targets, templateMode) },
      },
  };
};

const handleAddMode = async () => {
  const homeId = getHomeScope().selectedHomeId;
  if (state.loadedModeHomeId !== homeId) return;
  await withModeMutationLock(homeId, async () => {
    try {
      const mode = (modeNewInput?.value || '').trim();
      if (!mode) return;
      const catalog = await ensureModeTemplates(mode, homeId, captureModeCatalog());
      await setSetting(selectedModeSettingKey(CAPACITY_PRIORITIES, homeId), catalog.priorities);
      await setSetting(selectedModeSettingKey(MODE_DEVICE_TARGETS, homeId),
        assertWritableModeDeviceTargets(catalog.targets));
      if (state.loadedModeHomeId !== homeId) return;
      applyModeCatalog(catalog);
      renderModeOptions();
      renderPriorities(state.latestDevices);
      // The Current mode card above lists the catalog too; this WebView's own
      // writes bring no settings event, so it re-reads the written catalog now.
      void refreshCurrentModes();
      modeNewInput.value = '';
      void showToast(`Added mode ${mode}`, 'ok');
    } catch (error) {
      await logSettingsError('Failed to add mode', error, 'handleAddMode');
      await showToastError(error, 'Failed to add mode.');
    }
  });
};

const handleDeleteMode = async () => {
  const homeId = getHomeScope().selectedHomeId;
  if (state.loadedModeHomeId !== homeId) return;
  await withModeMutationLock(homeId, async () => {
    try {
      const mode = modeSelect?.value || state.editingMode;
      const catalog = captureModeCatalog();
      if (!mode || !catalog.priorities[mode]) return;
      const remainingModes = Object.keys(catalog.priorities).filter((entry) => entry !== mode);
      const [firstRemainingMode] = [...remainingModes].sort((left, right) => left.localeCompare(right));
      if (firstRemainingMode === undefined) {
        await showToast('Keep at least one mode.', 'warn');
        return;
      }
      delete catalog.priorities[mode];
      if (catalog.targets[mode]) delete catalog.targets[mode];
      if (catalog.activeMode === mode) {
        catalog.activeMode = remainingModes.includes(DEFAULT_MODE_NAME)
          ? DEFAULT_MODE_NAME
          : firstRemainingMode;
        await setSetting(
          selectedModeSettingKey(OPERATING_MODE_SETTING, homeId),
          catalog.activeMode,
        );
      }
      catalog.editingMode = catalog.activeMode;
      await setSetting(selectedModeSettingKey(CAPACITY_PRIORITIES, homeId), catalog.priorities);
      await setSetting(selectedModeSettingKey(MODE_DEVICE_TARGETS, homeId),
        assertWritableModeDeviceTargets(catalog.targets));
      if (state.loadedModeHomeId !== homeId) return;
      applyModeCatalog(catalog);
      renderModeOptions();
      renderPriorities(state.latestDevices);
      void refreshCurrentModes();
      void showToast(`Deleted mode ${mode}`, 'warn');
    } catch (error) {
      await logSettingsError('Failed to delete mode', error, 'handleDeleteMode');
      await showToastError(error, 'Failed to delete mode.');
    }
  });
};

const handleRenameMode = async () => {
  try {
    const oldMode = modeSelect?.value || state.editingMode;
    const newMode = (modeNewInput?.value || '').trim();
    if (!newMode) return;
    await renameMode(oldMode, newMode);
    modeNewInput.value = '';
  } catch (error) {
    await logSettingsError('Failed to rename mode', error, 'handleRenameMode');
    await showToastError(error, 'Failed to rename mode.');
  }
};

export const initModeHandlers = () => {
  initModeEditor({
    addMode: handleAddMode,
    renameMode: handleRenameMode,
    deleteMode: handleDeleteMode,
  });
  modeSelect?.addEventListener('change', () => {
    closeModeNameEditor();
    setEditingMode(modeSelect.value || DEFAULT_MODE_NAME);
  });
};

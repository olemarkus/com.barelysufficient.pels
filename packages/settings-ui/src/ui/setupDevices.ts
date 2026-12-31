import { isMainPriceOnly } from './operatingMode.ts';
import { supportsSmartTaskKind } from '../../../shared-domain/src/smartTaskDeviceKind.ts';
import { hasObservedMeasuredPower } from '../../../shared-domain/src/measuredPowerObservedState.ts';
import { h, render } from 'preact';
import {
  devicePowerSetupHint, isLastResortOffered,
  offersLastResortWithoutMeter, openGuidedDeviceSetup, readDeviceSetupEntries,
  readLastResortSetup,
  type GuidedDeviceSetupActions,
} from './devicePowerSetup.ts';
import { hasMeteringSocketChoice, readWaitingForValueEntries } from './devicePowerSetupSockets.ts';
import { waitingForValueReason } from './waitingForValueCopy.ts';
import { powerReadingWays } from './devicePowerNeed.ts';
import type { DevicePowerSetupEntry } from '../../../contracts/src/settingsUi/devices.ts';
import { getManagedDisabledReason } from './deviceControlAvailability.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { resolveDeviceClassLabel } from './deviceClassLabels.ts';
import type { DeviceDetailFocus } from './cardActivation.ts';
import { readHomeMembership, refreshHomeScopeAndNotify } from './homeScope.ts';
import { setupSavePending, type SetupJourneyStep } from './setupJourneyState.ts';
import { resolveDeviceManageability, type WaitingDeviceRow } from './deviceListPresentation.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { SetupDeviceChoices } from './views/SetupJourney.tsx';
import { DeviceSetupCandidates, DeviceSetupSearch } from './views/DeviceSetupCandidates.tsx';
import {
  supportsTemperatureDevice, supportsPowerDevice, type SettingsUiDeviceListItem,
} from './deviceUtils.ts';
import { isEvChargerDevice, resolveDeviceDetailControlMode, resolveDeviceDetailKind } from './deviceKind.ts';
import { resolveDeviceDetailControlState } from './deviceDetail/controlState.ts';
import { isSurplusTrackingDeviceShape } from './deviceDetail/solarSurplusTracking.ts';
import { allowsSolarControl, isDumpLoadDeviceShape } from './deviceDetail/solarSurplus.ts';
import { hasActiveDeadlineObjective, resolveHomeHasSolar, resolveManagedState, state } from './state.ts';
import { readSetupLimitsInForce } from './setupPathFacts.ts';
import { readSetupIntent } from './setupIntent.ts';
import { sleep } from './homey.ts';
import { captureManagedControlIntent } from './managedControlIntent.ts';
import { SURPLUS_TRACKING_LABELS } from './solarSurplusTrackingCopy.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import { needsHomeyEnergySetup, HOMEY_ENERGY_SETUP_REASON } from '../../../shared-domain/src/homeyEnergySetup.ts';
import { resolveBatteryManagedHint, BATTERY_WATCH_MANAGED_HINT } from './deviceDetail/batterySection.ts';
import {
  FINISH_CHARGING_SETUP, VEHICLE_CHARGING_SETUP_HINT, vehicleChargingConsentMissing,
} from './chargingSetupFacts.ts';
import { readSetupChargingBreaks } from './setupChargingBreaks.ts';

export type SolarSetupAction = {
  label: string;
  hint: string | null;
  actionLabel: string;
  focus: DeviceDetailFocus;
  configured: boolean;
};

// Discovery describes how to reach existing controls. It never authorizes a
// write or substitutes for the control's own runtime-aligned eligibility gate.
const solarSetupLabel = (device: SettingsUiDeviceListItem): string | null => {
  if (device.isBatteryOrSolar) return null;
  if (supportsTemperatureDevice(device)) return 'Use solar surplus';
  if (resolveDeviceDetailKind(device) === 'ev_charger') return SURPLUS_TRACKING_LABELS.ev_charger;
  const control = resolveDeviceDetailControlState(device, device.id);
  if (isSurplusTrackingDeviceShape(device, control) || resolveDeviceDetailControlMode(device) !== 'default') {
    return SURPLUS_TRACKING_LABELS.stepped;
  }
  return device.binaryControllable ? 'Run on solar surplus' : null;
};

type SolarSetupPrerequisite = { hint: string; focus: DeviceDetailFocus };

const solarSetupPrerequisite = (device: SettingsUiDeviceListItem): SolarSetupPrerequisite | null => {
  const control = resolveDeviceDetailControlState(device, device.id);
  if (!supportsPowerDevice(device)) return { hint: 'This device needs a power reading.', focus: 'top' };
  if (!control.isManaged) return { hint: 'Turn on Managed by PELS first.', focus: 'managed' };
  if (vehicleChargingConsentMissing(device.id)) {
    return { hint: VEHICLE_CHARGING_SETUP_HINT, focus: 'charging-control' };
  }
  if (supportsTemperatureDevice(device)) {
    return control.canControlTemperature ? null : {
      hint: 'Choose “Return to mode target” under “When the temperature changes outside PELS”.',
      focus: 'temperature-policy',
    };
  }
  if (!isSurplusTrackingDeviceShape(device, control) && !isDumpLoadDeviceShape(device, control)) {
    return {
      hint: resolveDeviceDetailKind(device) === 'ev_charger'
        ? 'Choose “EV 1-phase” or “EV 3-phase” under “Control model” to match the charger’s connection.'
        : 'Choose a suitable control model in Setup.',
      focus: 'control-model',
    };
  }
  if (!allowsSolarControl(device.id)) {
    return { hint: 'Turn on Power-limit control under Power.', focus: 'power-limit' };
  }
  if (hasActiveDeadlineObjective(device.id)) {
    return { hint: 'Solar-only control can be changed after the active Smart task ends.', focus: 'solar' };
  }
  // Waiting for the first surplus is not a prerequisite the owner can meet; the
  // step's header says it once instead of every card repeating it.
  return null;
};

const solarSetupActionLabel = (prerequisite: SolarSetupPrerequisite | null, label: string): string => {
  if (!prerequisite) return label;
  if (prerequisite.focus === 'charging-control') return FINISH_CHARGING_SETUP;
  if (prerequisite.focus === 'top') return 'Device settings';
  if (prerequisite.focus === 'solar') return 'Solar settings';
  return 'Set up solar control';
};

export const resolveSolarSetupAction = (device: SettingsUiDeviceListItem): SolarSetupAction | null => {
  const label = solarSetupLabel(device);
  if (!label) return null;
  const prerequisite = solarSetupPrerequisite(device);
  return {
    label,
    hint: prerequisite?.hint ?? null,
    actionLabel: solarSetupActionLabel(prerequisite, label),
    focus: prerequisite?.focus ?? 'solar',
    configured: state.priceOptimizationSettings[device.id]?.surplusWilling === true,
  };
};

const formatSetupPower = (kw: number): string => (
  kw < 2 ? `${kw.toFixed(2).replace(/\.?0+$/, '')} kW` : `${kw.toFixed(1)} kW`
);

// With no limit in force nothing lowers a charger, so its hint names what PELS
// does for it instead: charge on solar surplus where the home has solar, and by
// a set time through a Smart task. Until the limits are read, and while one is
// in force, the limit line stands.
const powerDeviceHint = (device: SettingsUiDeviceListItem): string => {
  if (readSetupLimitsInForce() !== false || !isEvChargerDevice(device)) {
    return 'PELS may lower or pause this device.';
  }
  return resolveHomeHasSolar()
    ? 'PELS can charge it on solar surplus or by a set time.'
    : 'PELS can charge it by a set time.';
};

const meterIndependentDeviceHint = (device: SettingsUiDeviceListItem): string => {
  if (isEvChargerDevice(device)) return 'PELS can charge it by a set time.';
  if (supportsTemperatureDevice(device)) return 'PELS can adjust its temperature for prices or a Smart task.';
  if (supportsSmartTaskKind(device, 'energy')) return 'PELS can schedule its energy use by a set time.';
  if (needsHomeyEnergySetup(device)) {
    return 'PELS can run it in the cheapest hours once “Energy used when on” is set in Homey.';
  }
  return 'This device has no price-based control or Smart task available.';
};

const setupDeviceHint = (
  device: SettingsUiDeviceListItem,
  manageability: ReturnType<typeof resolveDeviceManageability>,
): string | null => {
  // A locked Managed switch says why: a battery's saved Managed settings do not
  // parse, or the device is a meter for another device or waits for its socket.
  if (!manageability.canManage) {
    if (isHomeBatteryClassKey(device.deviceClass)) return 'Battery settings could not be read.';
    const reason = devicePowerSetupHint(device.id);
    if (reason) return reason;
  }
  // A battery is neither paused nor set to a temperature: say what its device page's Managed says.
  if (isHomeBatteryClassKey(device.deviceClass)) {
    return manageability.supportsPower ? resolveBatteryManagedHint(device.id) : BATTERY_WATCH_MANAGED_HINT;
  }
  if (isMainPriceOnly()) return meterIndependentDeviceHint(device);
  const lastResort = readLastResortSetup(device.id);
  if (lastResort) return lastResort.hint;
  if (needsHomeyEnergySetup(device)) {
    return offersLastResortWithoutMeter(device.id)
      ? 'No power reading. Choose how PELS can limit it.'
      : `${HOMEY_ENERGY_SETUP_REASON} if its draw stays steady while on.`;
  }
  if (manageability.supportsPower) return powerDeviceHint(device);
  return manageability.supportsTemperature
    ? 'PELS may adjust its temperature.' : 'PELS needs a power reading to limit this device.';
};

export const retrySetupDeviceReads = (): void => {
  if (state.devicesReadState === 'unavailable') document.dispatchEvent(new Event('request-load-devices'));
  if (readHomeMembership().state === 'unavailable') void refreshHomeScopeAndNotify();
};

/** Whether guided setup can add a device that is not on Devices yet. */
const isOpenForSetup = (entry: DevicePowerSetupEntry): boolean => typeof entry.homeId === 'string' && !entry.usedBy;

/** The devices PELS cannot list yet because Homey holds no usable value for their controls. */
const readWaitingDevices = (devices: readonly SettingsUiDeviceListItem[]) => {
  const roster = new Set(devices.map(({ id }) => id));
  return readWaitingForValueEntries().filter(({ id }) => !roster.has(id));
};

export const readWaitingDeviceIds = (devices: readonly SettingsUiDeviceListItem[]): ReadonlySet<string> => (
  new Set(readWaitingDevices(devices).map(({ id }) => id))
);

/** The waiting devices as the Devices list shows them, each with why PELS cannot use it yet. */
export const readWaitingDeviceRows = (devices: readonly SettingsUiDeviceListItem[]): WaitingDeviceRow[] => (
  readWaitingDevices(devices).map((device) => ({
    id: device.id, name: device.name, deviceClass: device.deviceClass, reason: waitingForValueReason(device),
  }))
);

/** Bring a waiting device's row into view with its reason open. */
export const showWaitingDevice = (id: string): void => {
  const warning = document.querySelector<HTMLElement>(`[data-waiting-device-id="${CSS.escape(id)}"]`);
  if (!warning) return;
  warning.scrollIntoView({ block: 'center' });
  warning.click();
};

/** The Homey devices that are not on Devices, but that the owner can add through guided setup. */
export const readAddableDeviceIds = (devices: readonly SettingsUiDeviceListItem[]): ReadonlySet<string> => {
  const roster = new Set(devices.map(({ id }) => id));
  const waiting = readWaitingDeviceIds(devices);
  return new Set(readDeviceSetupEntries()
    .filter((entry) => isOpenForSetup(entry) && !roster.has(entry.id) && !waiting.has(entry.id)).map(({ id }) => id));
};

export const readGuidedDeviceChoices = (devices: SettingsUiDeviceListItem[], firstRun: boolean) => {
  if (!state.initialLoadComplete || state.devicesReadState === 'unavailable') return [];
  const roster = new Map(devices.map((device) => [device.id, device]));
  const waiting = readWaitingDeviceIds(devices);
  return readDeviceSetupEntries().filter((entry) => {
    if (!isOpenForSetup(entry) || waiting.has(entry.id) || (firstRun && entry.homeId !== MAIN_HOME_ID)) return false;
    const device = roster.get(entry.id);
    if (!device) return true;
    const manageability = resolveDeviceManageability(device);
    if (manageability.isManaged) return false;
    const offersMeterOrLastResort = isLastResortOffered(entry.id) || hasMeteringSocketChoice(entry, true);
    if (needsHomeyEnergySetup(device) && !manageability.supportsTemperature
      && !readLastResortSetup(device.id) && offersMeterOrLastResort) return true;
    return !manageability.canManage && (!manageability.supportsManage || devicePowerSetupHint(device.id) !== null);
  }).map(({ id, name, configured, binarySwitchId, binarySwitches, lastResortMaximumW }) => ({
    id, name: formatDisplayDeviceName(name),
    suggested: roster.has(id) || configured || Boolean(binarySwitchId || binarySwitches?.length || lastResortMaximumW),
  }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
};

export const renderGuidedDeviceChoices = (devices: SettingsUiDeviceListItem[], journey: SetupJourneyStep | null) => {
  const candidates = journey === 'goals' ? [] : readGuidedDeviceChoices(devices, journey === 'devices');
  const props = { devices: candidates, onOpen: openGuidedDeviceSetup };
  const suggested = document.getElementById('device-setup-candidates');
  if (suggested) {
    suggested.hidden = !candidates.some((candidate) => candidate.suggested);
    render(suggested.hidden ? null : h(DeviceSetupCandidates, props), suggested);
  }
  const supportLink = document.getElementById('device-support-link');
  if (supportLink) supportLink.dataset.setupJourney = journey === 'devices' ? journey : '';
  const search = document.getElementById('device-setup-search');
  if (search) {
    search.hidden = candidates.every((candidate) => candidate.suggested);
    render(search.hidden ? null : h(DeviceSetupSearch, props), search);
  }
  return new Set(candidates.map(({ id }) => id));
};

type ReadManagedConfirmation = (
  id: string, isStillWanted: () => boolean,
) => Promise<'confirmed' | 'pending' | 'unavailable'>;

const hasManagedReadback = (id: string): boolean => (
  state.latestDevices.some((device) => device.id === id && device.managed)
);

const waitForManagedReadback = async (
  id: string, isStillWanted: () => boolean, read: ReadManagedConfirmation,
): Promise<boolean> => {
  let waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const canConfirm = () => waiting && isStillWanted();
  const poll = async (): Promise<boolean> => {
    for (let delay = 250; canConfirm(); delay = Math.min(delay * 2, 1_000)) {
      await sleep(delay);
      if (!canConfirm()) return false;
      if (hasManagedReadback(id)) return true;
      const result = await read(id, canConfirm);
      if (result !== 'pending') return canConfirm() && result === 'confirmed';
    }
    return false;
  };
  // The runtime batches Managed writes before refreshing. Leave room for that
  // work, while bounding the dialog even if a read callback never arrives.
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { waiting = false; resolve(false); }, 8_000);
  });
  try {
    return await Promise.race([poll(), deadline]);
  } finally {
    clearTimeout(timer);
  }
};

const createGuidedManageAction = (
  setManaged: (deviceId: string, enabled: boolean) => Promise<void>, refresh: () => Promise<boolean>,
  readManagedConfirmation: ReadManagedConfirmation,
) => async (deviceId: string, enabled: boolean): Promise<boolean> => {
  if (!enabled) {
    if (resolveManagedState(deviceId)) await setManaged(deviceId, false);
    return !resolveManagedState(deviceId);
  }
  const device = state.latestDevices.find(({ id }) => id === deviceId);
  if (!device || !resolveDeviceManageability(device).canManage || !state.initialLoadComplete) return false;

  const write = resolveManagedState(deviceId) ? undefined : setManaged(deviceId, true);
  const isCurrent = captureManagedControlIntent(deviceId);
  const isStillWanted = () => isCurrent() && resolveManagedState(deviceId);
  await write;
  if (!isStillWanted() || !await refresh() || !isStillWanted()) return false;
  return hasManagedReadback(deviceId) || waitForManagedReadback(deviceId, isStillWanted, readManagedConfirmation);
};

const guidedManagedDisabledReason = (id: string): string | null => {
  const device = state.latestDevices.find((entry) => entry.id === id);
  if (!device) return 'PELS could not find this device in the refreshed device list.';
  return getManagedDisabledReason(state.initialLoadComplete, resolveDeviceManageability(device).supportsManage);
};

/** A device on Devices says itself whether it lacks a figure; one not added yet is known by its setup entry. */
const offersHomeyEnergySetup = (id: string): boolean => {
  const device = state.latestDevices.find((entry) => entry.id === id);
  if (device) return needsHomeyEnergySetup(device);
  const entry = readDeviceSetupEntries().find((candidate) => candidate.id === id);
  return entry?.defaultBinarySwitchAvailable === true
    && entry.ownPowerW === undefined && entry.homeyEnergyW === undefined;
};

export const createGuidedSetupActions = (
  setManaged: (deviceId: string, enabled: boolean) => Promise<void>, refresh: () => Promise<boolean>,
  readManagedConfirmation: ReadManagedConfirmation,
): GuidedDeviceSetupActions => ({
  refresh,
  manage: createGuidedManageAction(setManaged, refresh, readManagedConfirmation),
  managedDisabledReason: guidedManagedDisabledReason,
  offersHomeyEnergy: offersHomeyEnergySetup,
  powerGuidance: (id) => `No power reading. ${powerReadingWays(id, true)}`,
  simulation: () => state.dryRun,
});

export const readSetupDeviceChoices = (devices: SettingsUiDeviceListItem[]): SetupDeviceChoices => {
  const membership = readHomeMembership();
  if (state.devicesReadState === 'unavailable') return { state: 'unavailable' };
  if (!state.devicesLoaded || membership.state === 'loading') return { state: 'loading' };
  if (membership.state === 'unavailable') return { state: 'unavailable' };
  // The heating goal lists devices with a temperature target first; every
  // device stays on offer.
  const heatersFirst = readSetupIntent() === 'heating';
  const heaterRank = (device: SettingsUiDeviceListItem): number => (
    heatersFirst && supportsTemperatureDevice(device) ? 0 : 1
  );
  const busy = !state.initialLoadComplete || setupSavePending();
  const usable = devices
    .filter((device) => (membership.membershipByDeviceId[device.id] ?? 'main') === 'main')
    .sort((a, b) => heaterRank(a) - heaterRank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .flatMap((device) => {
      const manageability = resolveDeviceManageability(device);
      if (!manageability.supportsManage) return [];
      return [{
        id: device.id,
        name: formatDisplayDeviceName(device.name),
        detail: [
          resolveDeviceClassLabel(device.deviceClass),
          device.zoneName,
          hasObservedMeasuredPower(device) ? formatSetupPower(device.measuredPowerKw) : null,
        ].filter(Boolean).join(' · '),
        managed: manageability.isManaged,
        canManage: manageability.canManage,
        busy,
        hint: setupDeviceHint(device, manageability),
        chargingBreaks: readSetupChargingBreaks(device, manageability.isManaged),
        hasDevicePage: true,
      }];
    });
  // A device without a value in Homey comes last, locked, with what gives it one.
  const waiting = readWaitingDevices(devices)
    .filter(({ homeId }) => homeId === MAIN_HOME_ID)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((device) => ({
      id: device.id, name: formatDisplayDeviceName(device.name), detail: resolveDeviceClassLabel(device.deviceClass),
      managed: resolveManagedState(device.id), canManage: false, busy, hint: waitingForValueReason(device),
      chargingBreaks: null, hasDevicePage: false,
    }));
  return { state: 'ready', devices: [...usable, ...waiting] };
};


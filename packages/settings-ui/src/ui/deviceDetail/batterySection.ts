import { MAIN_HOME_ID } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { isHomeBatteryClassKey } from '../../../../shared-domain/src/batteryOrSolarRole.ts';
import { isBatteryPowerLimitEnabled } from '../../../../shared-domain/src/settings/batteryPowerLimit.ts';
import { formatDisplayDeviceName } from '../../../../shared-domain/src/displayDeviceName.ts';
import { BATTERY_CONTROL_SWITCH_LABEL } from '../../../../shared-domain/src/batteryControlCopy.ts';
import type { SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { setBatteryApiKeyDevice } from './batteryApiKey.tsx';
import { getHomeIdForUiDevice } from '../homeScopeMembership.ts';
import { isPriceOnlyDevice } from '../operatingMode.ts';
import { readSetupLimitsInForce } from '../setupPathFacts.ts';
import {
  isHomeBatteryDeviceId, resolveBatteryPowerLimitOn, resolveManagedState, state,
} from '../state.ts';

/**
 * A home battery's place in the active mode's priority order, among the
 * devices PELS manages, or `null` when the loaded order is not Main's (a meter
 * area's catalog is open in Modes) or the battery is not managed.
 */
const resolveBatteryPriorityPosition = (
  deviceId: string,
): { rank: number; total: number; mode: string } | null => {
  if (state.loadedModeHomeId !== MAIN_HOME_ID || !resolveManagedState(deviceId)) return null;
  const managedIds = state.latestDevices
    .filter((device) => resolveManagedState(device.id) && getHomeIdForUiDevice(device.id) === MAIN_HOME_ID)
    .map((device) => device.id);
  const mode = state.activeMode;
  const order = state.modePriorityCatalog.getOrder(mode, managedIds, isHomeBatteryDeviceId);
  return { rank: order.getPriority(deviceId), total: managedIds.length, mode };
};

const BATTERY_MODE_LABELS: Record<string, string> = {
  auto: 'Auto', ai: 'AI', manual: 'Manual', passive: 'Passive', ups: 'UPS', unknown: 'Unknown',
};

function renderBatteryMode(mode: string | undefined): void {
  const modeRow = document.getElementById('device-detail-battery-mode-row');
  if (modeRow) modeRow.hidden = mode === undefined;
  const modeValue = document.getElementById('device-detail-battery-mode-value');
  if (modeValue) modeValue.textContent = mode === undefined ? '' : (BATTERY_MODE_LABELS[mode] ?? mode);
}

function renderBatteryPriority(deviceId: string, showPriority: boolean): void {
  const position = showPriority ? resolveBatteryPriorityPosition(deviceId) : null;
  const row = document.getElementById('device-detail-battery-priority-row');
  if (row) row.hidden = position === null;
  if (!position) return;
  const value = document.getElementById('device-detail-battery-priority-value');
  if (value) value.textContent = `${position.rank} of ${position.total} in ${position.mode}`;
  const hint = document.getElementById('device-detail-battery-priority-hint');
  if (hint) hint.textContent = resolveBatteryPriorityHint(position, resolveBatteryPowerLimitOn(deviceId));
}

const LOAD_CONTROL_SWITCH_LABEL = 'Power-limit control';

/**
 * The control switch's name and hint say what it lets PELS do to this kind of
 * device: on a battery, everything PELS does with it (owner ruling 2026-11-30).
 */
const syncPowerLimitHint = (isHomeBattery: boolean): void => {
  const label = isHomeBattery ? BATTERY_CONTROL_SWITCH_LABEL : LOAD_CONTROL_SWITCH_LABEL;
  const labelText = document.getElementById('device-detail-controllable-label');
  if (labelText) labelText.textContent = label;
  document.getElementById('device-detail-controllable')?.setAttribute('aria-label', label);
  const loadHint = document.getElementById('device-detail-controllable-hint');
  if (loadHint) loadHint.hidden = isHomeBattery;
  const batteryHint = document.getElementById('device-detail-controllable-battery-hint');
  if (batteryHint) batteryHint.hidden = !isHomeBattery;
};

/**
 * A battery PELS cannot drive shows neither Power-limit control nor priority,
 * so the section says what it does show.
 */
const syncDrivableRows = (drivable: boolean, priceOnly: boolean): void => {
  const controllableRow = document.getElementById('device-detail-controllable-row');
  if (controllableRow) controllableRow.hidden = !drivable;
  const sectionHint = document.getElementById('device-detail-battery-section-hint');
  const standardHint = drivable ? 'Control and priority' : 'What PELS sees';
  if (sectionHint) sectionHint.textContent = drivable && priceOnly ? 'Price scheduling' : standardHint;
};

/**
 * The battery section of a battery's device page: the notice after the owner
 * took it over in its own app, and its place in the priority order. The
 * Managed and Power-limit control switches are the shared ones, moved in by
 * the section layout; only the Power-limit hint changes with the kind.
 *
 * A watch-only battery uses its status card to explain what PELS can see
 * (`resolveBatteryUndrivableLine`). Hide the Power-limit control and priority
 * rows on that page. A battery PELS drives through Flow actions also offers the
 * owner's Homey API key here (`batteryApiKey.tsx`).
 */
export const renderDeviceDetailBattery = (device: SettingsUiDeviceDetailItem | null): void => {
  const isHomeBattery = isHomeBatteryClassKey(device?.deviceClass);
  syncPowerLimitHint(isHomeBattery);
  const drivable = !device || !isHomeBattery || device.batteryControl === 'drivable';
  const priceOnly = device !== null && isPriceOnlyDevice(device.id);
  syncDrivableRows(drivable, priceOnly);
  // Its own gate: only a battery PELS drives through its app's actions offers the key.
  setBatteryApiKeyDevice(device);
  renderBatteryMode(isHomeBattery ? device?.batteryMode : undefined);
  if (!device || !isHomeBattery) return;
  const managed = resolveManagedState(device.id);
  const notice = document.getElementById('device-detail-battery-takeover-notice');
  if (notice) notice.hidden = managed || !device.batteryTakenOver;
  renderBatteryPriority(device.id, drivable && !priceOnly);
};

/**
 * What the battery's place means. Its place in the list decides when it gets
 * spare solar; holding a power limit uses available battery power before any
 * device is limited, wherever it sits. With no power limit in force its place
 * decides only when it gets spare solar, so the hint says that; until the
 * limits have been read it names the limit too, as `resolveBatteryManagedHint`
 * does.
 */
export const resolveBatteryPriorityHint = (
  position: { rank: number; total: number },
  powerLimitOn: boolean,
): string => {
  const noLimit = readSetupLimitsInForce() === false;
  if (!powerLimitOn) {
    return noLimit
      ? 'Let PELS control this battery so it can store spare solar when its turn comes.'
      : 'Let PELS control this battery so it can hold your limit and store spare solar when its turn comes.';
  }
  if (noLimit) {
    return position.rank === position.total
      ? 'Last in the list, it stores the spare solar the devices above it leave.'
      : 'It stores spare solar before the devices below it get any.';
  }
  return 'Your priority order decides when the battery gets spare solar. '
    + 'When your home needs help holding its power limit, PELS uses available battery power before limiting devices.';
};

/**
 * The Modes page note under a priority list holding a battery PELS can
 * drive: each such battery by name, with what its place in this list means
 * (`resolveBatteryPriorityHint`). `null` when the list holds none, so a
 * battery PELS can only watch gets no promise from its place.
 */
export const resolvePriorityBatteryNote = (orderedDeviceIds: readonly string[]): string | null => {
  const lines = orderedDeviceIds.flatMap((deviceId, index) => {
    const device = state.latestDevices.find((entry) => entry.id === deviceId);
    if (!device || !isHomeBatteryClassKey(device.deviceClass) || device.batteryControl !== 'drivable'
      || isPriceOnlyDevice(deviceId)) return [];
    const hint = resolveBatteryPriorityHint(
      { rank: index + 1, total: orderedDeviceIds.length },
      resolveBatteryPowerLimitOn(deviceId),
    );
    return [`${formatDisplayDeviceName(device.name)}: ${hint.charAt(0).toLowerCase()}${hint.slice(1)}`];
  });
  return lines.length > 0 ? lines.join(' ') : null;
};

/** Show the Modes page note for the order on screen, or hide it when it has nothing to say. */
export const renderPriorityBatteryNote = (note: HTMLElement | null, orderedDeviceIds: readonly string[]): void => {
  if (!note) return;
  const text = resolvePriorityBatteryNote(orderedDeviceIds);
  /* eslint-disable no-param-reassign -- the Modes page's own note element */
  note.hidden = text === null;
  note.textContent = text ?? '';
  /* eslint-enable no-param-reassign */
};

/** The Managed switch's hint, for a battery PELS can only watch or is not let control. */
export const BATTERY_WATCH_MANAGED_HINT = 'Shows its power and charge level on the Overview.';

/**
 * The Managed switch's hint, for a battery PELS can drive: what the switch
 * does, so it reads the same while the switch is off, as a new battery's is.
 * With no power limit in force there is no limit to hold, so it names the job
 * it still has: sharing spare solar between the battery and the devices.
 * Until the limits have been read it names the limit too. Where the owner has
 * turned off Let PELS control this battery, Managed only shows the battery.
 */
export const resolveBatteryManagedHint = (deviceId: string): string => {
  if (!isBatteryPowerLimitEnabled(state.controllableMap, deviceId)) return BATTERY_WATCH_MANAGED_HINT;
  return readSetupLimitsInForce() === false
    ? 'Lets PELS control charging to store spare solar in priority order.'
    : 'Lets PELS control charging and discharging to store spare solar and hold your limit.';
};

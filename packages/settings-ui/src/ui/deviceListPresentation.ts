import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import {
  devicePowerSetupHint, devicePowerSetupWarning, isDeviceReservedBySetup, readLastResortSetup,
  resolveLastResortHint,
} from './devicePowerSetup.ts';
import { resolveUnreadPowerNeed } from './devicePowerNeed.ts';
import {
  HOMEY_ENERGY_SETUP_REASON, HOMEY_ENERGY_SETUP_DOCS_URL, needsHomeyEnergySetup,
} from '../../../shared-domain/src/homeyEnergySetup.ts';
import { setTooltip } from './tooltips.ts';
import {
  supportsPowerDevice,
  supportsTemperatureDevice,
  isGrayStateDevice,
  type SettingsUiDeviceListItem,
} from './deviceUtils.ts';
import { PLAN_CARD_BUDGET_EXEMPT_CHIP_LABEL } from '../../../shared-domain/src/planCardGrammar.ts';
import { resolveDeviceClassLabel } from './deviceClassLabels.ts';
import {
  isBatteryControlReadable,
  resolveBatteryPowerLimitOn,
  resolveManagedState,
  state,
} from './state.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import {
  BATTERY_CONTROL_SWITCH_LABEL, resolveBatteryUndrivableLine,
} from '../../../shared-domain/src/batteryControlCopy.ts';
import { LEGEND_ONLY_REASONS, type RowDisabledReasons } from './deviceControlAvailability.ts';

/** A device PELS cannot use until Homey holds a value for its controls, and why. */
export type WaitingDeviceRow = { id: string; name: string; deviceClass: string; reason: string };

export type DeviceGroup = {
  key: string;
  label: string;
  devices: SettingsUiDeviceListItem[];
  waiting: WaitingDeviceRow[];
};

type GroupManagedState = 'all' | 'partial' | 'none';

const buildStateChip = (label: string, title: string): HTMLElement => {
  const chip = document.createElement('span');
  // Rebind to the canonical `.plan-chip` primitive (2026-05-24 chip
  // consolidation). `--muted` matches the legacy `chip--neutral` tonal
  // intent; `device-row__state-chip` keeps the row-local padding /
  // line-height override.
  chip.className = 'plan-chip plan-chip--muted device-row__state-chip';
  chip.dataset.tone = 'muted';
  chip.textContent = label;
  setTooltip(chip, title);
  return chip;
};

// The status vocabulary has no "Unknown" (notes/ui-terminology.md): a device
// whose state PELS cannot read is unavailable to it, the word the Overview uses.
const buildDeviceAvailabilityChip = (device: SettingsUiDeviceListItem): HTMLElement | null => {
  if (!isGrayStateDevice(device)) return null;
  return buildStateChip(
    'Unavailable',
    device.available === false
      ? 'Device is currently unavailable in Homey.'
      : 'PELS cannot read this device’s state right now.',
  );
};

// Same flag, same word as the overview card's chip, from the same constant, so
// the two surfaces cannot drift apart again the way "Always on" did. The
// tooltip stays list-local: this row has space for the fuller sentence.
const buildBudgetExemptChip = (device: SettingsUiDeviceListItem): HTMLElement | null => {
  if (state.budgetExemptMap[device.id] !== true && !device.budgetExempt) return null;
  return buildStateChip(PLAN_CARD_BUDGET_EXEMPT_CHIP_LABEL, 'This device is excluded from daily budget limits.');
};

const buildFlowBackedChip = (device: SettingsUiDeviceListItem): HTMLElement | null => {
  if (device.flowBacked !== true) return null;
  return buildStateChip(
    'Flow-backed',
    'PELS is using flow-reported state to support this existing Homey device.',
  );
};

export const appendDeviceStateChips = (container: HTMLElement, device: SettingsUiDeviceListItem) => {
  const chips = [
    buildDeviceAvailabilityChip(device),
    buildFlowBackedChip(device),
    buildBudgetExemptChip(device),
  ];
  chips.forEach((chip) => {
    if (chip) container.appendChild(chip);
  });
};

export function resolveDevicePowerSetupPresentation(device: SettingsUiDeviceListItem, managed: boolean) {
  const lastResort = readLastResortSetup(device.id);
  const lastResortHint = resolveLastResortHint(lastResort, managed);
  return {
    // Only a device PELS is asked to limit, and cannot limit as a last resort, needs Homey Energy.
    offersHomeyEnergy: resolveUnreadPowerNeed(device) === 'homey_energy',
    showLimitReason: !needsHomeyEnergySetup(device) && !lastResort,
    managedHint: devicePowerSetupHint(device.id) ?? devicePowerSetupWarning(device.id) ?? lastResortHint,
    lastResortHint,
  };
}

/** The amber triangle beside a device's name; tapping it says why. */
const createRowWarning = (label: string, reason: string): HTMLElement => {
  const button = document.createElement('md-icon-button');
  button.className = 'pels-device-card__power-warning';
  button.setAttribute('type', 'button');
  button.setAttribute('aria-label', label);
  setTooltip(button, reason);
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z');
  path.setAttribute('fill', 'currentColor');
  icon.append(path);
  button.append(icon);
  return button;
};

export const createPowerSetupWarning = (deviceName: string): HTMLElement => {
  const reason = HOMEY_ENERGY_SETUP_REASON;
  const button = createRowWarning(`Power use needs setup for ${deviceName}. ${reason}.`, reason);
  button.dataset.tooltipGuide = HOMEY_ENERGY_SETUP_DOCS_URL;
  button.dataset.tooltipGuideLabel = 'Set up power use in Homey';
  return button;
};

export const createWaitingWarning = ({ id, name, reason }: WaitingDeviceRow): HTMLElement => {
  const button = createRowWarning(`PELS cannot use ${formatDisplayDeviceName(name)} yet. ${reason}`, reason);
  button.dataset.waitingDeviceId = id;
  button.dataset.tooltipExplains = '';
  return button;
};

export const appendRedesignDisabledReasons = (
  container: HTMLElement,
  reasons: RowDisabledReasons,
) => {
  const uniqueReasons = Array.from(new Set(Object.values(reasons).filter((reason): reason is string => (
    // A reason true of a whole class of rows (on/off devices have no price
    // response; an unmanaged device has neither Limit nor Price) is stated once
    // in the "Explain" expander, so it is dropped from the per-row list rather
    // than repeated under every such device. What remains is about THIS device.
    typeof reason === 'string' && reason !== '' && !LEGEND_ONLY_REASONS.has(reason)
  ))));
  if (!uniqueReasons.length) return;

  const list = document.createElement('ul');
  list.className = 'pels-device-card__reasons';
  uniqueReasons.forEach((reason) => {
    const item = document.createElement('li');
    item.textContent = reason;
    list.appendChild(item);
  });
  container.appendChild(list);
};

export const resolveDeviceManageability = (device: SettingsUiDeviceListItem) => {
  // A home battery listed here is one PELS can manage (the runtime lists only
  // a Main-home battery), unless its Managed map does not parse: the runtime
  // then treats it as unmanaged, so the switch shows off and unavailable. Its
  // Limit switch is its Power-limit control, offered while it is managed and
  // only for a battery PELS can drive (`isLimitToggleOn`); one PELS can only
  // watch has none, and its row says why (`resolveBatteryRowReasons`). Price
  // has no temperature to act on, so it reads as not applicable.
  if (isHomeBatteryClassKey(device.deviceClass)) {
    const canManage = isBatteryControlReadable();
    return {
      supportsTemperature: false,
      supportsPower: device.batteryControl === 'drivable',
      supportsManage: true,
      canManage,
      isManaged: canManage && resolveManagedState(device.id),
    };
  }
  const supportsTemperature = supportsTemperatureDevice(device);
  const supportsPower = supportsPowerDevice(device);
  const supportsManage = supportsPower || supportsTemperature || device.binaryControllable;
  const canManage = supportsManage && !isDeviceReservedBySetup(device.id)
    && (resolveManagedState(device.id) || devicePowerSetupHint(device.id) === null);
  return {
    supportsTemperature,
    supportsPower,
    supportsManage,
    canManage,
    isManaged: canManage && resolveManagedState(device.id),
  };
};

/**
 * The row's Limit switch. A battery reads `controllable_devices` through its
 * own gate (absent = on, off while unmanaged), never as a load's `=== true`.
 */
export const isLimitToggleOn = (
  device: SettingsUiDeviceListItem,
  manageability: ReturnType<typeof resolveDeviceManageability>,
): boolean => {
  if (isHomeBatteryClassKey(device.deviceClass)) {
    return manageability.supportsPower && resolveBatteryPowerLimitOn(device.id);
  }
  return manageability.supportsPower && state.controllableMap[device.id] === true;
};

/**
 * The device-list line for a battery whose Managed PELS turned off after the
 * owner changed its mode in the battery's own app: the device page's
 * takeover notice, in one line.
 */
const BATTERY_TAKEOVER_ROW_REASON = 'You changed its mode in the battery app. '
  + 'PELS leaves it alone until you turn on Managed.';

/**
 * A battery row's reason lines. With Managed off after a takeover, the
 * takeover notice; managed, why PELS cannot drive it, in place of a Limit
 * switch (`resolveBatteryUndrivableLine`). Price never applies to a battery.
 */
export const resolveBatteryRowReasons = (
  device: SettingsUiDeviceListItem,
  isManaged: boolean,
  reasons: RowDisabledReasons,
): RowDisabledReasons => ({
  managed: reasons.managed ?? (!isManaged && device.batteryTakenOver ? BATTERY_TAKEOVER_ROW_REASON : null),
  // Unmanaged, a battery's Limit waits on Managed alone, which the legend says once.
  limit: isManaged ? resolveBatteryUndrivableLine(device.batteryControl) : null,
  price: null,
});

/** The Limit cell's title for a battery PELS cannot drive, or `null` for one it can. */
export const resolveBatteryLimitTitle = (device: SettingsUiDeviceListItem): string | null => (
  isHomeBatteryClassKey(device.deviceClass) ? resolveBatteryUndrivableLine(device.batteryControl) : null
);

/** The control switch's name on a row: a battery's own (owner ruling 2026-11-30), a load's otherwise. */
export const resolveControlSwitchLabel = (device: SettingsUiDeviceListItem): string | undefined => (
  isHomeBatteryClassKey(device.deviceClass) ? BATTERY_CONTROL_SWITCH_LABEL : undefined
);

export const groupDevicesByClass = (
  devices: readonly SettingsUiDeviceListItem[], waiting: readonly WaitingDeviceRow[],
): DeviceGroup[] => {
  const groups = new Map<string, DeviceGroup>();
  const groupOf = (deviceClass: string | undefined): DeviceGroup => {
    const key = (deviceClass || 'other').trim().toLowerCase() || 'other';
    const group = groups.get(key) ?? { key, label: resolveDeviceClassLabel(key), devices: [], waiting: [] };
    groups.set(key, group);
    return group;
  };
  devices.forEach((device) => { groupOf(device.deviceClass).devices.push(device); });
  waiting.forEach((device) => { groupOf(device.deviceClass).waiting.push(device); });
  groups.forEach((group) => {
    group.devices.sort((a, b) => a.name.localeCompare(b.name));
    group.waiting.sort((a, b) => a.name.localeCompare(b.name));
  });
  return Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label));
};

export const countManagedInGroup = (group: DeviceGroup): { managed: number; manageable: number; total: number } => {
  let managed = 0;
  let manageable = 0;
  group.devices.forEach((device) => {
    const m = resolveDeviceManageability(device);
    if (m.canManage) manageable += 1;
    if (m.canManage && m.isManaged) managed += 1;
  });
  return { managed, manageable, total: group.devices.length + group.waiting.length };
};

export const resolveGroupManagedState = (counts: { managed: number; manageable: number }): GroupManagedState => {
  if (counts.manageable === 0 || counts.managed === 0) return 'none';
  if (counts.managed === counts.manageable) return 'all';
  return 'partial';
};

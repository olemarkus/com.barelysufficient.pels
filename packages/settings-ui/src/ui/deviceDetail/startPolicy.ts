import { state, hasActiveDeadlineObjective } from '../state.ts';
import { DEVICE_START_POLICIES } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import {
  isDeviceStartPolicyMap,
  resolveDeviceStartPolicy,
  type DeviceStartPolicy,
} from '../../../../shared-domain/src/settings/deviceStartPolicy.ts';
import { createSerializedAsyncRunner, writeFreshSetting } from './settingsWrite.ts';
import { resolveDeviceDetailControlState, usesLastResortControls } from './controlState.ts';
import { syncRespectExternalOffRow } from './respectExternalOff.ts';
import type { SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { deviceDetailSetupDisclosure } from '../dom.ts';
import type { DeviceDetailFocus } from '../cardActivation.ts';
import { requestChargingControlFocus } from './chargingCurrent.tsx';
import { formatDevicePageStartRule, resolveDeviceStartRule } from '../deviceStartRule.ts';
import { hasUsedSmartTasks } from '../smartTaskUsage.ts';
import { isSmartTaskCreateOpenFor } from '../smartTaskCreate.ts';
import { sharedInstallationStartPolicyRequired } from '../chargingSetupFacts.ts';

/**
 * "Only PELS starts this device" — the per-device opt-in that gives a device a
 * standing OFF baseline, so a start from anywhere else is turned back off.
 *
 * ## The complement of its sibling, not its substitute
 *
 * `respectExternalOff.ts` answers "who may turn this device OFF" and needs
 * Power-limit control on to mean anything. This one answers "who may turn it
 * ON", and it applies only with power limiting OFF, where it is the only lever
 * PELS has — the case it was built for: a managed load PELS watches but may
 * never command, whose unplanned start is absorbed as background usage while
 * the house sits over its cap. With power limiting on PELS already decides when
 * the device runs, and the runtime does not apply the policy
 * (`resolveStartPolicyInForce`, owner ruling 2026-09-25), so the row is hidden
 * for a device that is not opted in. The stored choice is left as it is and
 * applies again if power limiting goes off, which a Flow can do
 * (`disable_device_capacity_control`), so an opted-in device keeps the row,
 * says the setting is paused, and can still be switched off.
 *
 * The policy carries its own grant: `resolveDeviceControlPosture` ORs
 * `'pels_only'` into `commandAuthority`, so switching this on is what gives PELS
 * the ability to act.
 *
 * Shown only for managed devices PELS can actually switch: without a binary
 * handle there is nothing to turn back off, and offering the switch would
 * persist a setting that can never take effect.
 *
 * And only for a device that has used Smart tasks (`hasUsedSmartTasks`: one
 * stored, or one in task history), or whose first task is being created right
 * now. The policy means "runs only for a Smart task", so on a device without
 * one it is a way to switch the device off for good, and most homes never use
 * Smart tasks: the device page is about power limiting, and the Smart task
 * surfaces say what happens around a task and link here (owner ruling
 * 2026-10-10). Shared charger setup can also ask for the policy before the
 * first Smart task so PELS can set current for the installation.
 */

// Queried here rather than in `dom.ts` for the same reason `respectExternalOff`
// holds its own refs: these three elements have exactly one consumer and
// `dom.ts` sits at its 500-line ceiling.
const q = <T extends Element>(id: string): T | null => document.querySelector<T>(id);
const rowEl = q<HTMLElement>('#device-detail-start-policy-row');
const toggleEl = q<HTMLElement & { selected: boolean; disabled: boolean }>(
  '#device-detail-start-policy',
);
const noTaskHintEl = q<HTMLElement>('#device-detail-start-policy-no-task-hint');
const startRuleEl = q<HTMLElement>('#device-detail-start-rule');
const pausedHintEl = q<HTMLElement>('#device-detail-start-policy-paused-hint');

const runSerializedStartPolicyWrite = createSerializedAsyncRunner();

/**
 * Strict whole-map read: `null` for anything the runtime would reject, so
 * `writeFreshSetting` falls back to its last-known map rather than merging into
 * a corrupt read.
 *
 * The predicate is the KEY'S OWNER's, not a copy of it. A mirrored guard here
 * would go stale the moment the third policy value the owner module already
 * anticipates lands: this reader would reject every map containing it and
 * silently drop back to the in-memory snapshot, disabling the cross-session
 * freshness protection the serialized writer exists for, with no error.
 */
const readStrictStartPolicyMap = (value: unknown): Record<string, DeviceStartPolicy> | null => (
  isDeviceStartPolicyMap(value) ? { ...value } : null
);

// Through the owner's resolver, so the absence default lives in exactly one place.
const isPelsOnly = (deviceId: string): boolean => (
  resolveDeviceStartPolicy(state.deviceStartPolicyMap, deviceId) === 'pels_only'
);

const isPowerLimitControlOn = (deviceId: string): boolean => state.controllableMap[deviceId] === true;

const isSmartTaskDevice = (deviceId: string): boolean => (
  hasUsedSmartTasks(deviceId) || isSmartTaskCreateOpenFor(deviceId)
);

/**
 * Show the row while Power-limit control is off, for a managed device PELS can
 * switch that has a Smart task or needs the policy for shared charging.
 * An already opted-in device always keeps its row.
 *
 * The opted-in half is the escape hatch every sibling setting keeps: without it
 * a device that stops qualifying (unmanaged now, its binary handle gone, or
 * power limiting on) leaves the owner no way to remove the opt-in, and PELS
 * silently starts honouring it again once the device qualifies.
 */
const shouldShowStartPolicyRow = (
  deviceId: string,
  device: SettingsUiDeviceDetailItem | null,
  isManaged: boolean,
): boolean => (
  (!isPowerLimitControlOn(deviceId) && isManaged && device?.binaryControllable === true
    && (isSmartTaskDevice(deviceId) || sharedInstallationStartPolicyRequired(deviceId)))
  || isPelsOnly(deviceId)
);

// Each row sits in the card it governs (sectionLayout.ts), so the card that
// holds it is the one to expand; Setup when there is no row.
const revealDetailRow = (row: HTMLElement | null): void => {
  const disclosure = row?.closest('details') ?? deviceDetailSetupDisclosure;
  if (disclosure && !disclosure.open) disclosure.open = true;
  if (!row || row.hidden) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
};

/**
 * Land on this row: its card expanded and the row centred. The "Keep {device}
 * within Smart tasks" suggestion names this setting, so opening the device with
 * Setup collapsed would leave the owner hunting for it.
 */
const revealStartPolicyRow = (): void => {
  revealDetailRow(rowEl);
  if (rowEl?.hidden === false) toggleEl?.focus({ preventScroll: true });
};

/**
 * Land on Power-limit control, with the rows that refine it ("Leave off until
 * turned on again", "Only PELS starts this device") and the start rule just
 * below. A Smart task's "Change" link lands here.
 */
const revealPowerLimitRow = (): void => revealDetailRow(q<HTMLElement>('#device-detail-controllable-row'));

/**
 * Land on "Limited temperature", in the limiting card. The "Set the limited
 * temperature" suggestion names this field.
 */
const revealShedLimitRow = (): void => revealDetailRow(q<HTMLElement>('#device-detail-overshoot-temp-row'));

/**
 * The charger's Car section, expanded, where the owner confirms the connected
 * car: centred on the confirm button once the car list shows one.
 */
const revealCarSection = (): void => {
  const section = document.getElementById('device-detail-car-section');
  const collapse = section?.querySelector('details');
  if (collapse && !collapse.open) collapse.open = true;
  if (!section || section.hidden) return;
  const confirm = section.querySelector<HTMLElement>('.detail-car-confirm');
  if (confirm) confirm.scrollIntoView({ block: 'center', behavior: 'smooth' });
  else section.scrollIntoView({ block: 'start', behavior: 'smooth' });
};

/** Focuses that land on a row or notice without a control to focus. */
const REVEALED_ROW_IDS: Partial<Record<DeviceDetailFocus, string>> = {
  'control-contest': 'device-detail-control-contest-notice',
  power: 'device-detail-shedding-section',
  levels: 'device-detail-stepped-section',
  battery: 'device-detail-battery-list',
  'battery-price-schedule': 'device-detail-battery-plan',
  'battery-api-key': 'device-detail-battery-api-key',
  'battery-recovery': 'device-detail-battery-recovery',
};

/** Land on the row a deep link names; `top` leaves the page where it opened. */
export const revealDeviceDetailFocus = (focus: DeviceDetailFocus): void => {
  if (focus === 'charging-control') {
    revealDetailRow(document.getElementById('device-detail-vehicle-control-row')
      ?? document.getElementById('device-detail-charging-current'));
    requestChargingControlFocus();
    return;
  }
  if (focus === 'start-policy') revealStartPolicyRow();
  if (focus === 'power-limit') revealPowerLimitRow();
  if (focus === 'shed-limit') revealShedLimitRow();
  const prerequisiteControls: Partial<Record<DeviceDetailFocus, string>> = {
    'control-model': document.getElementById('device-detail-power-control-row')?.hidden === false
      ? 'device-detail-power-control-mode' : 'device-detail-control-model',
    managed: 'device-detail-managed',
    'native-control': 'device-detail-native-wiring',
    'temperature-policy': 'device-detail-temperature-control-disabled',
    'electrical-connection': 'device-detail-electrical-connection',
  };
  const id = prerequisiteControls[focus];
  if (id) {
    const control = document.getElementById(id);
    revealDetailRow(document.getElementById(`${id}-row`));
    control?.focus({ preventScroll: true });
  }
  if (focus === 'car') revealCarSection();
  const revealedRowId = REVEALED_ROW_IDS[focus];
  if (revealedRowId) revealDetailRow(document.getElementById(revealedRowId));
  if (focus === 'solar') {
    const row = ['device-detail-surplus-opt-row', 'device-detail-dump-load-row', 'device-detail-surplus-track-row']
      .map((id) => document.getElementById(id))
      .find((element) => element !== null && !element.hidden);
    revealDetailRow(row ?? document.getElementById('device-detail-managed-row'));
  }
};

/** Sync the row for the open device. */
export const syncStartPolicyRow = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  if (!rowEl || !toggleEl) return;
  const controlState = resolveDeviceDetailControlState(device, deviceId ?? '');
  const optedIn = deviceId !== null && isPelsOnly(deviceId);
  const showRow = deviceId !== null && !usesLastResortControls(device)
    && shouldShowStartPolicyRow(deviceId, device, controlState.isManaged);
  rowEl.hidden = !showRow;
  if (!showRow || deviceId === null) {
    toggleEl.selected = false;
    toggleEl.disabled = true;
    if (noTaskHintEl) noTaskHintEl.hidden = true;
    if (pausedHintEl) pausedHintEl.hidden = true;
    return;
  }
  toggleEl.selected = optedIn;
  toggleEl.disabled = false;
  // Only reachable opted in: the row is hidden otherwise while power limiting is on.
  const paused = isPowerLimitControlOn(deviceId);
  if (pausedHintEl) pausedHintEl.hidden = !paused;
  if (noTaskHintEl) {
    // A WARNING, not a blocker. A smart task is the only thing that starts a
    // held device, so switching this on for a device with no task means it will
    // not run at all — which is a legitimate thing to want, and the owner should
    // simply be told rather than stopped. Not while paused: PELS then starts the
    // device on capacity, so the warning would be false.
    noTaskHintEl.hidden = !optedIn || paused || hasActiveDeadlineObjective(deviceId);
  }
};

type StartPolicyHandlerDeps = {
  getCurrentDetailDeviceId: () => string | null;
  refreshSharedDeviceViews: () => void;
  refreshOpenDeviceDetail: () => void;
};

export const initStartPolicyHandler = ({
  getCurrentDetailDeviceId,
  refreshSharedDeviceViews,
  refreshOpenDeviceDetail,
}: StartPolicyHandlerDeps): void => {
  toggleEl?.addEventListener('change', () => {
    const deviceId = getCurrentDetailDeviceId();
    if (!deviceId || !toggleEl) return;

    const nextPolicy: DeviceStartPolicy = toggleEl.selected ? 'pels_only' : 'unrestricted';
    // Serialized like the other multi-edit detail settings: two quick toggles on
    // a slow bridge would otherwise both read the same pre-write map and write
    // independent copies, and the later completion would drop the other device's
    // policy.
    void runSerializedStartPolicyWrite(async () => writeFreshSetting<Record<string, DeviceStartPolicy>>({
      key: DEVICE_START_POLICIES,
      context: 'device detail',
      logMessage: 'Failed to update device start policy',
      toastMessage: 'Failed to update "Only PELS starts this device".',
      // The live map as the fallback, so a transient null SDK read does not
      // erase every other device's policy.
      fallbackValue: state.deviceStartPolicyMap,
      readFresh: readStrictStartPolicyMap,
      mutate: (currentMap) => ({ ...currentMap, [deviceId]: nextPolicy }),
      commit: (nextMap) => {
        state.deviceStartPolicyMap = nextMap;
        refreshSharedDeviceViews();
        refreshOpenDeviceDetail();
      },
    }));
  });
};

/**
 * The line under Power-limit control saying who starts the device. Hidden for
 * "Only PELS starts this device", whose own row says it (the device stays off
 * and runs only for a Smart task), and while there is no rule to state.
 */
const syncStartRuleLine = (device: SettingsUiDeviceDetailItem | null): void => {
  if (!startRuleEl) return;
  const read = device ? resolveDeviceStartRule(device) : null;
  if (device === null || read === null || read.state !== 'resolved' || read.rule === 'smart_tasks_only') {
    startRuleEl.hidden = true;
    startRuleEl.textContent = '';
    return;
  }
  startRuleEl.textContent = formatDevicePageStartRule(read.rule, hasActiveDeadlineObjective(device.id));
  startRuleEl.hidden = false;
};

/**
 * What answers "who may switch this device": the off side ("Leave off until
 * turned on again"), the on side ("Only PELS starts this device"), and the
 * line under Power-limit control that states the rule they make. The two rows
 * are complements (one applies when Power-limit control is on, the other when
 * it is off), so all three are synced together and read as one concern.
 */
export const syncDevicePolicyRows = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  syncRespectExternalOffRow(deviceId, device);
  syncStartPolicyRow(deviceId, device);
  syncStartRuleLine(device);
};

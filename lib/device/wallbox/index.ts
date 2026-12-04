/**
 * The community Wallbox app (`nl.xseth.wallbox`, `wallbox` driver, Wallbox
 * cloud) at the SDK seam. See `notes/native-wiring/wallbox.md`.
 *
 * A write to the app's `evcharger_charging` pauses or resumes the session, and
 * the app publishes the switch as "charging now", which a resumed session waiting
 * for a full car or for the charger's own schedule never is. Its `status`
 * tells those apart: `Charging` and `Waiting` are a session PELS lets run,
 * `Paused` is one it paused. So the switch is read from the status.
 *
 * Before 2.0.0 the charging current has no capability: the app's
 * `change_ampere` card sets the charger's maximum charging current in the
 * Wallbox cloud. From 2.0.0 the app declares `target_power`, the current times
 * 230 W whatever the charger's phases. A current-only write applies while
 * Charging. While Paused or Waiting the app holds it for an explicit start.
 * PELS prepares a nonzero target before resuming because 0 A is rejected.
 *
 * The app reports no phases, so PELS reads its `target_power` (value and
 * declared range) as three-phase watts: 690 W per amp. A three-phase charger
 * is then planned at its real draw, and a one-phase one is over-estimated
 * rather than under-estimated until the owner picks an EV phase preset, whose
 * ladder then plans in its own phase watts. Every write goes back to the app
 * as amps times 230 W. While Charging, PELS confirms the step from the
 * configured maximum published by the app on `measure_current`. While
 * Paused or Waiting, the stored target is the prepared step.
 */
import type { CapabilityUpdate, DeviceAdapter, DeviceEvOverlay, SwitchWrite } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { resolveTargetPowerPresetPhaseCount } from '../../../packages/shared-domain/src/targetPowerStepping';

const DRIVER_IDS = new Set(['homey:app:nl.xseth.wallbox:wallbox', 'nl.xseth.wallbox:wallbox']);
const STATUS_CAPABILITY = 'status';
/** The configured maximum charging current, in amps, as the app publishes it. */
const CONFIGURED_CURRENT_CAPABILITY = 'measure_current';
const INSTALLATION_CURRENT = 'available_installation_current';
/** Statuses of a session PELS lets run: drawing, or waiting for the car or a schedule. */
const RUNNING_STATUSES = new Set(['Charging', 'Waiting']);
/** The app's `target_power` unit: one amp of charging current, on any number of phases. */
const APP_WATTS_PER_AMP = 230;
/** PELS reads that unit as three-phase watts while the owner has chosen no phase preset. */
const READ_PHASES = 3;
const MIN_CHARGING_CURRENT_A = 6;
const READ_WATTS_PER_AMP = APP_WATTS_PER_AMP * READ_PHASES;

function isWallbox(device: HomeyDeviceLike): boolean {
  return DRIVER_IDS.has(device.driverId.trim().toLowerCase());
}

/** The app's own current control, from 2.0.0. */
function hasTargetPower(
  capabilities: readonly string[], values: Pick<HomeyDeviceLike['capabilitiesObj'], 'target_power'>,
): boolean {
  return capabilities.includes('target_power') && values.target_power?.setable === true;
}

/** An app value or range bound, as PELS reads it. */
function readTargetW(value: number): number {
  return value * READ_PHASES;
}

function readTargetBound(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? readTargetW(value) : undefined;
}

/** The app's watts as amps, decoded from either the app's or PELS's reading of them. */
const ampsFromReadW = (watts: number): number => Math.round(watts / READ_WATTS_PER_AMP);

/** The declared range and value in three-phase watts: the same whole amps, at their real three-phase draw. */
function withThreePhaseTargetPower(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const target = values.target_power;
  if (!target) return values;
  return { ...values, target_power: { ...target,
    ...readTargetStep(values),
    min: readTargetBound(target.min),
    max: readTargetBound(target.max),
    step: readTargetBound(target.step),
    excludeMin: readTargetBound(target.excludeMin),
    excludeMax: readTargetBound(target.excludeMax),
  } };
}

/** Both snapshot and live step reports use three-phase watts before a preset is applied. */
function readTargetStep(
  values: HomeyDeviceLike['capabilitiesObj'],
): Pick<DeviceCapabilityMap[string], 'value' | 'lastUpdated'> {
  const status = values[STATUS_CAPABILITY];
  const targetW = readNonnegativeNumber(values.target_power?.value);
  const charging = status?.value === 'Charging';
  const source = charging ? values[CONFIGURED_CURRENT_CAPABILITY] : values.target_power;
  const reading = readNonnegativeNumber(source?.value);
  // A charger started outside PELS can be charging without a target. Until a
  // target is prepared, its current must not satisfy the next start's preflight.
  const watts = targetW === undefined ? undefined : toPlanningWatts(charging, reading);
  const statusAt = toCapabilityTimestampMs(status?.lastUpdated);
  const sourceAt = toCapabilityTimestampMs(source?.lastUpdated);
  return {
    value: watts,
    // A status change can select a different source with an unchanged value.
    lastUpdated: sourceAt === undefined ? undefined : Math.max(statusAt ?? sourceAt, sourceAt),
  };
}

function toPlanningWatts(charging: boolean, reading: number | undefined): number | undefined {
  if (reading === undefined || (charging && reading < MIN_CHARGING_CURRENT_A)) return undefined;
  return reading * (charging ? READ_WATTS_PER_AMP : READ_PHASES);
}

function readNonnegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The switch read from the status, and the configured current as the charger's current reading. */
function withWallboxObservation(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const status = values[STATUS_CAPABILITY];
  const charging = values.evcharger_charging;
  const configured = values[CONFIGURED_CURRENT_CAPABILITY];
  const currentA = readNonnegativeNumber(configured?.value);
  return {
    ...values,
    ...(charging !== undefined && typeof status?.value === 'string' ? {
      evcharger_charging: { ...charging, value: RUNNING_STATUSES.has(status.value), lastUpdated: status.lastUpdated },
    } : {}),
    ...(currentA !== undefined ? {
      [INSTALLATION_CURRENT]: { value: currentA, setable: false, lastUpdated: configured?.lastUpdated },
    } : {}),
  };
}

function wallboxOverlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!isWallbox(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  const targetPower = hasTargetPower(capabilities, values);
  const observed = withWallboxObservation(values);
  return {
    kind: 'adapted', capabilities, capabilityObj: targetPower ? withThreePhaseTargetPower(observed) : observed,
    // Prepare the target before starting so the app does not attempt 0 A. The
    // switch read from the status is a switch, not charging activity: a car
    // that stops drawing reads `Waiting`, which is on, and only a pause sent to
    // the charger reads `Paused`.
    controlAdapter: targetPower
      ? { kind: 'capability_adapter', activationRequired: false, activationAvailable: false,
        activationEnabled: true, activationOrder: 'current_before_start' }
      : { kind: 'capability_adapter', activationRequired: false, activationEnabled: true },
    binaryTarget: { kind: 'canonical' },
  };
}

function normalizeObservation(capabilityId: string, value: unknown): CapabilityUpdate[] {
  // The app's switch says "charging now", not whether PELS lets the session run.
  if (capabilityId === 'evcharger_charging') return [];
  if (capabilityId === STATUS_CAPABILITY && typeof value === 'string') {
    return [{ capabilityId, value }, { capabilityId: 'evcharger_charging', value: RUNNING_STATUSES.has(value) }];
  }
  const currentA = capabilityId === CONFIGURED_CURRENT_CAPABILITY ? readNonnegativeNumber(value) : undefined;
  return currentA === undefined ? [{ capabilityId, value }]
    : [{ capabilityId, value }, { capabilityId: INSTALLATION_CURRENT, value: currentA }];
}

const normalizeLegacyObservation = whileBuiltInControlEnabled((_snapshot, capabilityId, value) => (
  normalizeObservation(capabilityId, value)
));

function normalizeTargetPowerObservation(
  capabilityId: string, value: unknown, values: HomeyDeviceLike['capabilitiesObj'],
): CapabilityUpdate[] {
  // Transport has already accepted the source report into this raw map.
  const charging = values[STATUS_CAPABILITY]?.value === 'Charging';
  if (capabilityId === 'target_power' && charging) return [];
  const updates = capabilityId === 'target_power' ? [] : normalizeObservation(capabilityId, value);
  const readsStep = capabilityId === STATUS_CAPABILITY && typeof value === 'string'
    || capabilityId === CONFIGURED_CURRENT_CAPABILITY && charging && readNonnegativeNumber(value) !== undefined
    || capabilityId === 'target_power' && readNonnegativeNumber(value) !== undefined;
  if (!readsStep) return updates;
  const target = readTargetStep(values);
  return target.value === undefined ? updates : [...updates, { capabilityId: 'target_power', value: target.value }];
}

export const wallboxAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isWallbox,
  matchesCapabilities: (capabilities) => capabilities.includes(STATUS_CAPABILITY)
    && capabilities.includes('locked') && capabilities.includes('evcharger_charging'),
  overlay: wallboxOverlay,
  readRules: () => ({
    [STATUS_CAPABILITY]: 'string',
    [CONFIGURED_CURRENT_CAPABILITY]: (value) => readNonnegativeNumber(value) !== undefined,
  }),
  // A stored write cannot replace the current the charger reports.
  readBackAfterWrite: false,
  // A phase preset plans the read amps in its own phase watts.
  targetPowerReading: (_device, config, value) => {
    const phases = resolveTargetPowerPresetPhaseCount(config.preset);
    return phases ? ampsFromReadW(value) * APP_WATTS_PER_AMP * phases : value;
  },
  // Every write goes back as amps times 230 W: a preset step by its current, a
  // read-range step by its three-phase watts.
  stepCommand: (_device, step, command) => {
    if (command.capabilityId !== 'target_power' || typeof command.value !== 'number') return command;
    const amps = step.planningCurrentA ?? ampsFromReadW(command.value);
    return { ...command, value: Math.round(amps * APP_WATTS_PER_AMP) };
  },
  normalize: (snapshot, capabilityId, value, device) => {
    const nativeTarget = hasTargetPower(device.capabilities, device.capabilitiesObj);
    if (nativeTarget && (capabilityId === 'target_power' || snapshot.controlAdapter?.activationEnabled)) {
      return normalizeTargetPowerObservation(capabilityId, value, device.capabilitiesObj);
    }
    return normalizeLegacyObservation(snapshot, capabilityId, value, device);
  },
  // Read from the status, the switch is no observation of PELS's own write.
  switchWrite: (snapshot, request): SwitchWrite => {
    const plain = standardDeviceAdapter.switchWrite(snapshot, request);
    return plain.kind === 'write' && typeof request.value === 'boolean'
      ? { ...plain, readBackAsWritten: false } : plain;
  },
  recoverSwitchWrite: (snapshot, _raw, request) => wallboxAdapter.switchWrite(snapshot, request),
  // From 2.0.0 the app's `target_power` carries the current, without an API key.
  currentBindings: (device) => isWallbox(device) && !hasTargetPower(device.capabilities, device.capabilitiesObj) ? [{
    deviceId: device.id,
    current: { kind: 'action_only' },
    appUri: 'homey:app:nl.xseth.wallbox',
    actionId: 'change_ampere',
    scope: { kind: 'charger' },
    sharesInstallation: () => false,
    supportsAppAction: true,
    currentArguments: (currentA) => ({ ampere: currentA }),
  }] : [],
};

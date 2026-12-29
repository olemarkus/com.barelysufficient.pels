import type {
  EvChargeTargetConfig, EvChargeTargetSetting, EvChargeTargetSettings,
} from '../../../../contracts/src/types.ts';
import { EV_CHARGE_TARGET_SETTINGS } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { isUnknownRecord } from '../../../../shared-domain/src/recordGuards.ts';
import {
  normalizeEvChargeTargetSettings,
  parseEvChargeTargetPercent,
  resolveActiveEvChargeTarget,
} from '../../../../shared-domain/src/settings/evChargeTarget.ts';
import { isEvObserved } from '../../../../shared-domain/src/evObservedState.ts';
import { isEvPlugStateConnected } from '../../../../shared-domain/src/evPlugState.ts';
import {
  isChargeTargetReached, resolveReachedCarLimitPercent, type KnownChargeLevel,
} from '../../../../shared-domain/src/chargeTargetReached.ts';
import {
  formatCarLimitBelowSetting, formatCarStopsAtOwnLimit,
} from '../../../../shared-domain/src/carChargeLimitCopy.ts';
import { publishChargeTargets, resolveChargeTargetLever, type ChargeTargetLever } from '../evChargeTargetFacts.ts';
import { supportsPowerDevice, type SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { isEvChargerDevice } from '../deviceKind.ts';
import {
  deviceDetailChargeTarget,
  deviceDetailChargeTargetEnabled,
  deviceDetailChargeTargetPercent,
  deviceDetailChargeTargetPercentRow,
  deviceDetailChargeTargetStatus,
  deviceDetailChargeTargetUnknown,
  deviceDetailChargeTargetUnknownHint,
} from '../dom.ts';
import { getSetting } from '../homey.ts';
import { logSettingsError } from '../logging.ts';
import { state } from '../state.ts';
import { createSerializedAsyncRunner, writeFreshSetting } from './settingsWrite.ts';

// "Charge to a battery level" on a charger's page. The runtime holds the
// charger off once the car reaches the level, or its own lower limit, until it
// falls past the resume margin (`lib/planInput/chargeTargetHold.ts`); this module owns the setting
// and says, from the battery level and session high the page already has and
// the same rule (`isChargeTargetReached`), what that means for the car on the
// cable right now.

const runSerializedChargeTargetWrite = createSerializedAsyncRunner();
// Turning the target on changes nothing until the owner lowers it: a charger
// charged to 100% before it had a target.
const DEFAULT_TARGET_PERCENT = 100;

const UNKNOWN_LEVEL_CHARGES_HINT = "A car that doesn't report its level charges to its own limit.";
const UNKNOWN_LEVEL_NEEDS_TARGET_HINT = 'Applies once Charge to a battery level is on.';
// Default for a charger whose owner has never set a target.
const DEFAULT_CHARGE_BEFORE_LEVEL_KNOWN = true;
const UNKNOWN_LEVEL_HELD_HINT = "A car that doesn't report its level won't charge here. That includes a car "
  + "not selected under Car, a car whose app doesn't share its battery level, and a selected car while its "
  + "app isn't reporting. An energy smart task still charges them in its booked hours.";

export const supportsEvChargeTargetDevice = (device: SettingsUiDeviceDetailItem | null | undefined): boolean => (
  isEvChargerDevice(device)
);

export const loadEvChargeTargetSettings = async () => {
  try {
    publishChargeTargets(normalizeEvChargeTargetSettings(await getSetting(EV_CHARGE_TARGET_SETTINGS)));
  } catch (error) {
    await logSettingsError('Failed to load charge target settings', error, 'loadEvChargeTargetSettings');
  }
};

// The hold is a command, so PELS needs a lever: Power-limit control, or the
// "Only PELS starts this device" grant. Without one it only watches. The
// runtime also takes a power reading for any power decision
// (`resolveDeviceControlPosture`); that case has its own line below.
// "Only PELS starts" is a lever that starts the charger only for a smart task,
// so every line saying the car charges must say who starts it.
const withStartCondition = (lever: ChargeTargetLever, status: string): string => (
  lever === 'smart_task_start' ? `${status} Only a smart task starts this charger.` : status
);

const hasSelectedCar = (deviceId: string): boolean => (
  (state.evCarAssociations[deviceId]?.carIds.length ?? 0) > 0
);

const buildUnreportedStatus = (
  deviceId: string, lever: ChargeTargetLever, config: EvChargeTargetConfig,
): string => {
  if (!config.chargeBeforeLevelKnown) return 'Battery level not reported. Charging is held until it is.';
  const status = 'Battery level not reported, so the car charges to its own limit.';
  return withStartCondition(lever, hasSelectedCar(deviceId)
    ? status
    : `${status} To stop at ${config.targetPercent}%, select the car under Car or report the level with a Flow.`);
};

// A 100% target is the car's own limit and never stops the charger
// (`lib/planInput/chargeTargetHold.ts`); all it can still do is hold a car with
// no level, when the owner turned "Charge before the battery level is known" off.
const FULL_PERCENT = 100;

// What PELS needs a lever for, for this setting.
const describeStop = (config: EvChargeTargetConfig): string => (
  config.targetPercent < FULL_PERCENT
    ? `stop it at ${config.targetPercent}%`
    : 'hold a car until its level is known'
);

/** The car's level and the charge limit it reports, while it is plugged in. */
const readCarLimit = (
  device: SettingsUiDeviceDetailItem,
): { limitPercent: number; levelPercent: number } | null => {
  if (isEvObserved(device) && !isEvPlugStateConnected(device.evChargingState)) return null;
  const level = device.stateOfCharge?.level;
  return level?.kind === 'known' && level.carChargeLimitPercent !== undefined
    ? { limitPercent: level.carChargeLimitPercent, levelPercent: level.percent } : null;
};

/** With the setting off the car alone decides, so the line names its limit when it reports one. */
const buildNoTargetStatus = (device: SettingsUiDeviceDetailItem): string => {
  const car = readCarLimit(device);
  return car ? formatCarStopsAtOwnLimit(car.limitPercent) : '';
};

const buildLowerCarLimitStatus = (
  device: SettingsUiDeviceDetailItem, config: EvChargeTargetConfig,
): string | null => {
  const car = readCarLimit(device);
  return car && car.limitPercent < config.targetPercent
    ? formatCarLimitBelowSetting(car.limitPercent, car.levelPercent) : null;
};

/** The charger is stopped at the setting: the car reached it, or stopped itself at a limit equal to it. */
const isStoppedAtSetting = (
  { chargeSession }: SettingsUiDeviceDetailItem, level: KnownChargeLevel, config: EvChargeTargetConfig,
): boolean => (
  isChargeTargetReached(config.targetPercent, level.percent, chargeSession?.highPercent)
  || resolveReachedCarLimitPercent(level, config, chargeSession) !== undefined
);

const buildKnownLevelStatus = (
  device: SettingsUiDeviceDetailItem, level: KnownChargeLevel, lever: ChargeTargetLever, config: EvChargeTargetConfig,
): string => {
  const lowerLimit = buildLowerCarLimitStatus(device, config);
  if (lowerLimit !== null) return withStartCondition(lever, lowerLimit);
  if (config.targetPercent >= FULL_PERCENT) {
    return withStartCondition(lever, `The car charges to its own limit. Now ${level.percent}%.`);
  }
  return isStoppedAtSetting(device, level, config)
    ? `Reached ${config.targetPercent}%. Charging stops here unless a smart task asks for more.`
    : withStartCondition(lever, `Charges to ${config.targetPercent}%. Now ${level.percent}%.`);
};

export const buildChargeTargetStatus = (device: SettingsUiDeviceDetailItem, config: EvChargeTargetConfig): string => {
  if (config.targetPercent >= FULL_PERCENT && config.chargeBeforeLevelKnown) {
    return buildLowerCarLimitStatus(device, config)
      ?? 'The car charges to its own limit. Lower the level to stop earlier.';
  }
  if (!supportsPowerDevice(device)) {
    return `PELS has no power reading from this charger, so it cannot ${describeStop(config)}.`;
  }
  const lever = resolveChargeTargetLever(device.id);
  if (lever === 'none') {
    return `PELS only watches this charger. Turn on Power-limit control to ${describeStop(config)}.`;
  }
  // The plug decides before the level, as the runtime does: with no car on the
  // cable nothing charges and nothing is held, whatever level was last read.
  if (isEvObserved(device) && !isEvPlugStateConnected(device.evChargingState)) return 'No car connected.';
  const level = device.stateOfCharge?.level;
  if (level?.kind === 'known') return buildKnownLevelStatus(device, level, lever, config);
  if (level?.reasonCode === 'not_connected') return 'No car connected.';
  return buildUnreportedStatus(device.id, lever, config);
};

// A setting of its own, so it stays in view while the target is off: greyed,
// shown off (it does nothing then), with the reason.
const renderChargeBeforeLevelKnown = (targetOn: boolean, chargeBeforeLevelKnown: boolean): void => {
  if (!deviceDetailChargeTargetUnknown || !deviceDetailChargeTargetUnknownHint) return;
  deviceDetailChargeTargetUnknown.selected = targetOn && chargeBeforeLevelKnown;
  deviceDetailChargeTargetUnknown.disabled = !targetOn;
  let hint = UNKNOWN_LEVEL_NEEDS_TARGET_HINT;
  if (targetOn) hint = chargeBeforeLevelKnown ? UNKNOWN_LEVEL_CHARGES_HINT : UNKNOWN_LEVEL_HELD_HINT;
  deviceDetailChargeTargetUnknownHint.textContent = hint;
};

export const renderEvChargeTargetSettings = (device: SettingsUiDeviceDetailItem | null) => {
  if (
    !deviceDetailChargeTarget || !deviceDetailChargeTargetEnabled || !deviceDetailChargeTargetPercent
    || !deviceDetailChargeTargetStatus || !deviceDetailChargeTargetUnknown || !deviceDetailChargeTargetUnknownHint
  ) return;
  const visible = supportsEvChargeTargetDevice(device);
  deviceDetailChargeTarget.hidden = !visible;
  if (!visible || !device) return;

  const config = resolveActiveEvChargeTarget(state.evChargeTargetSettings[device.id]);
  const enabled = config !== undefined;
  const chargeBeforeLevelKnown = config?.chargeBeforeLevelKnown ?? DEFAULT_CHARGE_BEFORE_LEVEL_KNOWN;
  deviceDetailChargeTargetEnabled.selected = enabled;
  deviceDetailChargeTargetPercent.value = String(config?.targetPercent ?? DEFAULT_TARGET_PERCENT);
  // The level is the target's setting: hidden while the target is off.
  if (deviceDetailChargeTargetPercentRow) deviceDetailChargeTargetPercentRow.hidden = !enabled;
  deviceDetailChargeTargetPercent.disabled = !enabled;
  renderChargeBeforeLevelKnown(enabled, chargeBeforeLevelKnown);
  const statusText = config ? buildChargeTargetStatus(device, config) : buildNoTargetStatus(device);
  deviceDetailChargeTargetStatus.textContent = statusText;
  deviceDetailChargeTargetStatus.hidden = statusText.length === 0;
};

export const initEvChargeTargetHandlers = (deps: {
  getCurrentDetailDeviceId: () => string | null;
  refreshOpenDeviceDetail: () => void;
}) => {
  // Each handler states only the change it makes, applied to the freshly read
  // setting inside the serialized write. A whole config captured from the
  // fields could carry a value a pending write's refresh had just redrawn, and
  // undo an edit queued before it.
  const persist = async (
    deviceId: string,
    change: (current: EvChargeTargetSetting | undefined) => EvChargeTargetSetting | null,
  ) => {
    await runSerializedChargeTargetWrite(async () => {
      await writeFreshSetting<EvChargeTargetSettings>({
        key: EV_CHARGE_TARGET_SETTINGS,
        context: 'device detail',
        logMessage: 'Failed to save charge target settings',
        toastMessage: 'Failed to save battery level.',
        // The live snapshot is the fallback, so a transient null SDK read does
        // not erase other chargers' targets.
        fallbackValue: state.evChargeTargetSettings,
        readFresh: (value) => (
          isUnknownRecord(value)
            ? normalizeEvChargeTargetSettings(value)
            : null
        ),
        mutate: (currentSettings) => {
          const nextSettings = { ...currentSettings };
          const nextConfig = change(currentSettings[deviceId]);
          if (nextConfig) {
            nextSettings[deviceId] = nextConfig;
          } else {
            delete nextSettings[deviceId];
          }
          return nextSettings;
        },
        commit: (nextSettings) => {
          publishChargeTargets(nextSettings);
          deps.refreshOpenDeviceDetail();
        },
        rollback: deps.refreshOpenDeviceDetail,
      });
    });
  };

  // A blank or out-of-range field is no target: never clamp it into one (a
  // cleared field read as 0 once saved 1%, which holds every car).
  const readTargetPercentField = (): number | null => (
    parseEvChargeTargetPercent(Number(deviceDetailChargeTargetPercent?.value || Number.NaN))
  );

  deviceDetailChargeTargetEnabled?.addEventListener('change', async () => {
    const deviceId = deps.getCurrentDetailDeviceId();
    if (!deviceId) return;
    const enable = deviceDetailChargeTargetEnabled.selected;
    const targetPercent = readTargetPercentField() ?? DEFAULT_TARGET_PERCENT;
    await persist(deviceId, (current) => {
      if (enable) {
        return {
          targetPercent,
          chargeBeforeLevelKnown: current?.chargeBeforeLevelKnown ?? DEFAULT_CHARGE_BEFORE_LEVEL_KNOWN,
        };
      }
      return current ? { disabled: true, chargeBeforeLevelKnown: current.chargeBeforeLevelKnown } : null;
    });
  });

  // An edit to a field applies only while a target is stored; with none, the
  // field is disabled and the switch carries its value in when turned on.
  deviceDetailChargeTargetPercent?.addEventListener('change', async () => {
    const deviceId = deps.getCurrentDetailDeviceId();
    if (!deviceId) return;
    const targetPercent = readTargetPercentField();
    if (targetPercent === null) {
      // Keep the stored target and put it back in the field.
      deps.refreshOpenDeviceDetail();
      return;
    }
    await persist(deviceId, (current) => {
      const active = resolveActiveEvChargeTarget(current);
      return active ? { ...active, targetPercent } : current ?? null;
    });
  });

  deviceDetailChargeTargetUnknown?.addEventListener('change', async () => {
    const deviceId = deps.getCurrentDetailDeviceId();
    if (!deviceId) return;
    const chargeBeforeLevelKnown = deviceDetailChargeTargetUnknown.selected;
    await persist(deviceId, (current) => {
      const active = resolveActiveEvChargeTarget(current);
      return active ? { ...active, chargeBeforeLevelKnown } : current ?? null;
    });
  });
};

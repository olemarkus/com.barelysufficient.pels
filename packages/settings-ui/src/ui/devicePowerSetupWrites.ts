import type { DevicePowerSetupEntry, DevicePowerSetupRead } from '../../../contracts/src/settingsUi/devices.ts';
import { readDevicePowerSources, type DevicePowerSources }
  from '../../../shared-domain/src/settings/devicePowerSources.ts';
import { readDeviceBinarySwitches, type DeviceBinarySwitches }
  from '../../../shared-domain/src/settings/deviceBinarySwitches.ts';
import { readLastResortDevices, type LastResortDevices }
  from '../../../shared-domain/src/settings/lastResortDevices.ts';
import { CONTROLLABLE_DEVICES, DEVICE_BINARY_SWITCHES, DEVICE_POWER_SOURCES, LAST_RESORT_DEVICES }
  from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  createSerializedAsyncRunner, readRecordSettingStrict, writeFreshSetting,
} from './deviceDetail/settingsWrite.ts';
import { readDevicePowerSetup } from './devicePowerSetupSockets.ts';
import { getSettingFresh } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { state } from './state.ts';
import { showToastError } from './toast.ts';

const writeDeviceSetup = createSerializedAsyncRunner();

/** A socket no device Homey lists is measured by. One Homey no longer has may still name it in the saved map. */
const isFreeSocket = ({ devices, meteringSockets }: DevicePowerSetupRead, id: string | null): boolean => (
  [...devices, ...meteringSockets].some((device) => device.id === id && device.usedBy === null)
);

/** Drops the assignments kept for devices Homey no longer has, for the sockets that are free. */
const withoutMissingUsers = (
  setup: DevicePowerSetupRead, current: DevicePowerSources, socketIds: readonly (string | null)[],
): DevicePowerSources => {
  const free = new Set(socketIds.filter((id) => isFreeSocket(setup, id)));
  return Object.fromEntries(Object.entries(current).filter(([id, socketId]) => (
    !free.has(socketId) || setup.devices.some((device) => device.id === id)
  )));
};

const POWER_SOURCE_WRITE = {
  key: DEVICE_POWER_SOURCES,
  context: 'device setup',
  logMessage: 'Failed to save device power source',
  toastMessage: 'Could not save the power source.',
  readFresh: readDevicePowerSources,
};

/**
 * Save a device's metering socket. An assignment kept for a device Homey no
 * longer has gives way to this one, so the device keeps the socket when the
 * other returns.
 */
const persistPowerSource = (
  setup: DevicePowerSetupRead, entry: DevicePowerSetupEntry, source: string | null,
) => writeFreshSetting<DevicePowerSources>({
  ...POWER_SOURCE_WRITE,
  fallbackValue: Object.fromEntries(setup.devices.flatMap((device) => (
    device.configured ? [[device.id, device.sourceId]] : []
  ))),
  mutate: (current) => {
    const previous = Object.entries(withoutMissingUsers(setup, current, [source, entry.id]))
      .filter(([id, assignment]) => id !== source || assignment !== null);
    const next = readDevicePowerSources({ ...Object.fromEntries(previous), [entry.id]: source });
    if (!next) throw new Error('This device or socket is already used in another power source assignment.');
    return next;
  },
});

/**
 * A free socket the owner turns Managed on for stays managed: the assignment
 * kept for a device Homey no longer has gives way, as it does when another
 * device is given the socket.
 */
export const takeOverManagedSocket = (
  socketId: string, isStillWanted: () => boolean,
): Promise<void> => writeDeviceSetup(async () => {
  const setup = readDevicePowerSetup();
  if (!isFreeSocket(setup, socketId)) return;
  try {
    const current = readDevicePowerSources(await getSettingFresh(DEVICE_POWER_SOURCES));
    if (!isStillWanted() || !current || !Object.values(current).includes(socketId)) return;
    await writeFreshSetting<DevicePowerSources>({
      ...POWER_SOURCE_WRITE,
      fallbackValue: current,
      mutate: (latest) => (isStillWanted() ? withoutMissingUsers(setup, latest, [socketId]) : latest),
    });
  } catch (error) {
    await logSettingsError(POWER_SOURCE_WRITE.logMessage, error, POWER_SOURCE_WRITE.context);
    await showToastError(error, POWER_SOURCE_WRITE.toastMessage);
  }
});

const persistBinarySwitch = (
  entries: readonly DevicePowerSetupEntry[], entry: DevicePowerSetupEntry, switchId: string | null,
) => (
  writeFreshSetting<DeviceBinarySwitches>({
    key: DEVICE_BINARY_SWITCHES,
    context: 'device setup',
    logMessage: 'Failed to save device on/off control',
    toastMessage: 'Could not save on/off control.',
    fallbackValue: Object.fromEntries(entries.flatMap((device) => (
      device.binarySwitchId ? [[device.id, device.binarySwitchId]] : []
    ))),
    readFresh: readDeviceBinarySwitches,
    mutate: (current) => {
      const unchanged = Object.entries(current).filter(([id]) => id !== entry.id);
      return Object.fromEntries(switchId ? [...unchanged, [entry.id, switchId]] : unchanged);
    },
  })
);

const persistLastResort = (
  entries: readonly DevicePowerSetupEntry[], entry: DevicePowerSetupEntry, maximum: number | undefined,
) => (
  writeFreshSetting<LastResortDevices>({
    key: LAST_RESORT_DEVICES,
    context: 'device setup',
    logMessage: 'Failed to save last-resort power control',
    toastMessage: 'Could not save last-resort control.',
    fallbackValue: Object.fromEntries(entries.flatMap((device) => (
      device.lastResortMaximumW === undefined ? [] : [[device.id, device.lastResortMaximumW]]
    ))),
    readFresh: readLastResortDevices,
    mutate: (current) => {
      const unchanged = Object.entries(current).filter(([id]) => id !== entry.id);
      return Object.fromEntries(maximum === undefined ? unchanged : [...unchanged, [entry.id, maximum]]);
    },
  })
);

export type SetupDraft = { source: string; switchId: string; lastResort: boolean; maximum: string };

async function persistPhysicalControls(
  setup: DevicePowerSetupRead, entry: DevicePowerSetupEntry, draft: SetupDraft,
): Promise<boolean> {
  const { source, switchId } = draft;
  if ((entry.binarySwitchId ?? '') !== switchId && !await persistBinarySwitch(setup.devices, entry, switchId || null)) {
    return false;
  }
  const changedSource = !entry.configured || (entry.sourceId ?? '') !== source;
  return !changedSource || Boolean(await persistPowerSource(setup, entry, source || null));
}

export const persistDeviceSetup = (
  setup: DevicePowerSetupRead, entry: DevicePowerSetupEntry, draft: SetupDraft,
) => writeDeviceSetup(async () => {
  const { source, lastResort, maximum } = draft;
  if (!await persistPhysicalControls(setup, entry, draft)) return false;
  const maximumW = !source && lastResort ? Number(maximum) : undefined;
  return entry.lastResortMaximumW === maximumW || Boolean(await persistLastResort(setup.devices, entry, maximumW));
});

/** Save a device's Power-limit control, as its device page's last-resort switch does. */
export const persistPowerLimitControl = async (deviceId: string, enabled: boolean): Promise<boolean> => Boolean(
  await writeDeviceSetup(() => writeFreshSetting<Record<string, boolean>>({
    key: CONTROLLABLE_DEVICES,
    context: 'device setup',
    logMessage: 'Failed to save power-limit control',
    toastMessage: enabled ? 'Could not turn on Power-limit control.' : 'Could not turn off Power-limit control.',
    fallbackValue: state.controllableMap,
    readFresh: readRecordSettingStrict<boolean>,
    mutate: (current) => ({ ...current, [deviceId]: enabled }),
    commit: (next) => { state.controllableMap = next; },
  })),
);

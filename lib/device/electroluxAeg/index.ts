import type { ApplianceProgramObservation, ApplianceProgramState } from '../../ports/appliance';
import type { HomeyDeviceLike } from '../../utils/types';
import {
  APPLIANCE_MACHINE_POWER, acceptedValue, readMachinePowerApart, routeMachinePower,
} from '../applianceRead';
import type { DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const APP_URI = 'homey:app:com.electrolux-aeg.ocp';
const DISHWASHER_DRIVER = `${APP_URI}:dishwasher`;

const APPLIANCE_STATE = 'measure_applianceState';
const REMOTE_CONTROL = 'measure_remoteControl';
const TIME_TO_END = 'measure_timeToEnd';
const COMMAND_CARD = 'execute_dishwasher_command';

/**
 * The app shows each appliance state as its English words, capitalised
 * (`"Ready To Start"`, `"End Of Cycle"`), whatever the Homey language; the
 * Flow condition names the same states `READY_TO_START`, `END_OF_CYCLE`.
 */
const STATE_BY_NAME: Readonly<Record<string, ApplianceProgramState>> = {
  IDLE: 'idle', OFF: 'idle', READY_TO_START: 'idle',
  RUNNING: 'running', PAUSED: 'paused', DELAYED_START: 'delayed_start', END_OF_CYCLE: 'ended', ALARM: 'alarm',
};

/** Remote control as the app shows it. It shows a remote control that accepts no start as `"Disabled"`. */
const REMOTE_START_BY_NAME: Readonly<Record<string, boolean>> = {
  ENABLED: true, DISABLED: false, TEMPORARY_LOCKED: false,
};

/** `"Ready To Start"` → `READY_TO_START`; an empty or unknown value has no name. */
function enumName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toUpperCase().replace(/ +/gu, '_');
  return name === '' ? undefined : name;
}

function readProgram(device: HomeyDeviceLike): ApplianceProgramObservation {
  const stateName = enumName(acceptedValue(device, APPLIANCE_STATE)?.value);
  const state = stateName === undefined ? undefined : STATE_BY_NAME[stateName];
  if (state === undefined) return { kind: 'unreadable', capabilityId: APPLIANCE_STATE };
  const remoteName = enumName(acceptedValue(device, REMOTE_CONTROL)?.value);
  const remoteStart = remoteName === undefined ? undefined : REMOTE_START_BY_NAME[remoteName];
  if (remoteStart === undefined) return { kind: 'unreadable', capabilityId: REMOTE_CONTROL };
  const timeToEnd = acceptedValue(device, TIME_TO_END)?.value;
  const remainingMinutes = typeof timeToEnd === 'number' && Number.isFinite(timeToEnd) && timeToEnd >= 0
    ? timeToEnd : null;
  return {
    kind: 'read',
    state,
    remoteStartEnabled: remoteStart,
    remoteStartOffered: remoteStart && stateName === 'READY_TO_START',
    remainingMinutes,
    progressMark: JSON.stringify([stateName, remainingMinutes]),
  };
}

const command = (deviceId: string, what: 'START' | 'PAUSE' | 'RESUME') => (
  { deviceId, actionId: COMMAND_CARD, args: { what } }
);

/**
 * An AEG or Electrolux dishwasher. Its `onoff` is the machine's power (off
 * stops the program), so PELS reads it apart as machine power, never a control. The owner offers a remote
 * start by enabling remote control with the machine ready to start, and the
 * app's `execute_dishwasher_command` card starts, pauses and resumes the
 * selected program.
 */
export const electroluxAegDishwasherAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === DISHWASHER_DRIVER,
  projectRead: (device) => [readMachinePowerApart(device)],
  routeReport: routeMachinePower,
  // A value the app does not name is rejected for that field alone, so the last accepted one stands.
  readRules: () => ({
    [APPLIANCE_STATE]: (value) => STATE_BY_NAME[enumName(value) ?? ''] !== undefined,
    [REMOTE_CONTROL]: (value) => REMOTE_START_BY_NAME[enumName(value) ?? ''] !== undefined,
    [TIME_TO_END]: 'number',
    [APPLIANCE_MACHINE_POWER]: 'boolean',
  }),
  applianceBinding: (device) => ({
    kind: 'appliance',
    appUri: APP_URI,
    readProgram,
    showsOwnerStop: true,
    start: command(device.id, 'START'),
    pauseResume: { kind: 'cards', pause: command(device.id, 'PAUSE'), resume: command(device.id, 'RESUME') },
  }),
};

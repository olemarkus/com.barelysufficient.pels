import type { ApplianceProgramObservation, ApplianceProgramState } from '../../ports/appliance';
import type { HomeyDeviceLike } from '../../utils/types';
import {
  APPLIANCE_MACHINE_POWER, acceptedValue, readMachinePowerApart, routeMachinePower,
} from '../applianceRead';
import type { DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const APP_URI = 'homey:app:com.home-connect';
const DISHWASHER_DRIVER = `${APP_URI}:dishwasher`;

const START_ALLOWED = 'remote_control_start_allowed';
const PROGRESS = 'bshc_string.progress';
const REMAINING = 'bshc_string.remaining_time';
/** What the app shows as remaining time in the first moments of a run, before the appliance reports one. */
const REMAINING_LOADING = 'Loading...';

type Progress = { kind: 'none' } | { kind: 'percent'; percent: number };
type Remaining = { kind: 'none' } | { kind: 'loading' } | { kind: 'minutes'; minutes: number };

/** `"42%"`, or `null` once a program finished. */
function readProgress(value: unknown): Progress | undefined {
  if (value === null) return { kind: 'none' };
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,3})%$/u.exec(value);
  const percent = match ? Number(match[1]) : Number.NaN;
  return percent >= 0 && percent <= 100 ? { kind: 'percent', percent } : undefined;
}

/** Minutes and seconds (`"331:00"`), `"Loading..."` as a run starts, or `null` once a program finished. */
function readRemaining(value: unknown): Remaining | undefined {
  if (value === null) return { kind: 'none' };
  if (value === REMAINING_LOADING) return { kind: 'loading' };
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,4}):([0-5]\d)$/u.exec(value);
  return match ? { kind: 'minutes', minutes: Number(match[1]) + Number(match[2]) / 60 } : undefined;
}

/**
 * Both readings clear when a program finishes, so that reads as its end of
 * cycle. A stop leaves the last percentage, which reads as a program in
 * progress: the app does not show an owner's stop apart from a run.
 */
function programState(progress: Progress, remaining: Remaining): ApplianceProgramState {
  if (progress.kind === 'none') return remaining.kind === 'none' ? 'ended' : 'idle';
  if (remaining.kind === 'loading') return 'running';
  return progress.percent === 100 ? 'ended' : 'progress';
}

/**
 * The app has no program-state capability. It shows `0%` and `Loading...` when
 * a run starts, the percentage as it advances, and clears both when the
 * program finishes. A percentage alone does not show that a program still
 * runs: a stopped program leaves its last one.
 */
function readProgram(device: HomeyDeviceLike): ApplianceProgramObservation {
  const allowed = acceptedValue(device, START_ALLOWED);
  if (typeof allowed?.value !== 'boolean') return { kind: 'unreadable', capabilityId: START_ALLOWED };
  const rawProgress = acceptedValue(device, PROGRESS);
  const progress = rawProgress && readProgress(rawProgress.value);
  if (!progress) return { kind: 'unreadable', capabilityId: PROGRESS };
  const rawRemaining = acceptedValue(device, REMAINING);
  const remaining = rawRemaining && readRemaining(rawRemaining.value);
  if (!remaining) return { kind: 'unreadable', capabilityId: REMAINING };
  // Every dishwasher of the app reports its power: one withheld is unreadable.
  const power = acceptedValue(device, APPLIANCE_MACHINE_POWER)?.value;
  if (typeof power !== 'boolean') return { kind: 'unreadable', capabilityId: 'onoff' };
  return {
    kind: 'read',
    // A machine switched off runs no program, whatever readings it left.
    state: power ? programState(progress, remaining) : 'idle',
    remoteStartEnabled: allowed.value,
    // Ready for a remote start: a program selected (its length shown) and none begun.
    remoteStartOffered: power && allowed.value && progress.kind === 'percent' && progress.percent === 0
      && remaining.kind === 'minutes',
    remainingMinutes: remaining.kind === 'minutes' ? remaining.minutes : null,
    // The percentage alone: the remaining time also changes when the owner picks
    // another program at the machine, which is no sign that one runs.
    progressMark: JSON.stringify(rawProgress.value),
  };
}

/**
 * A Home Connect dishwasher. Its `onoff` is the machine's power, which PELS
 * reads apart and never as a control: a machine switched off offers no start.
 * The owner offers a remote start at the machine
 * (`remote_control_start_allowed`), and the app's `remote_start` card starts
 * the selected program. The app offers no pause.
 */
export const homeConnectDishwasherAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === DISHWASHER_DRIVER,
  projectRead: (device) => [readMachinePowerApart(device)],
  routeReport: routeMachinePower,
  // A value the app does not show this way is rejected for that field alone, so the last accepted one stands.
  readRules: () => ({
    [START_ALLOWED]: 'boolean',
    [PROGRESS]: (value) => readProgress(value) !== undefined,
    [REMAINING]: (value) => readRemaining(value) !== undefined,
    [APPLIANCE_MACHINE_POWER]: 'boolean',
  }),
  applianceBinding: (device) => ({
    kind: 'appliance',
    appUri: APP_URI,
    readProgram,
    showsOwnerStop: false,
    start: { deviceId: device.id, actionId: 'remote_start', args: {} },
    pauseResume: { kind: 'none' },
  }),
};

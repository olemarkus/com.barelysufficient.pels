// The two appliance integrations: every value their apps show read as a
// program state, anything else as unreadable, and machine power withheld.
import { describe, expect, it } from 'vitest';
import { APPLIANCE_MACHINE_POWER } from '../../lib/device/applianceRead';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { withholdInvalidModelCapabilities } from '../../lib/device/transport/deviceReadContract';
import { hasGenericSetupControls } from '../../lib/device/transport/externalDevicePower';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const HOME_CONNECT = 'homey:app:com.home-connect:dishwasher';
const AEG = 'homey:app:com.electrolux-aeg.ocp:dishwasher';

const device = (driverId: string, deviceClass: string, values: Record<string, unknown>): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS, id: 'dw', name: 'Dishwasher', class: deviceClass, driverId, ownerUri: driverId.split(':').slice(0, 3).join(':'),
  data: {}, virtualClass: null,
  capabilities: Object.keys(values),
  capabilitiesObj: Object.fromEntries(Object.entries(values).map(([id, value]) => [id, {
    id, value, lastUpdated: '2026-12-01T10:00:00.000Z', setable: id === 'onoff',
  }])),
});

const homeConnect = (
  progress: unknown, remaining: unknown, startAllowed: unknown = false, power: unknown = true,
) => device(
  HOME_CONNECT, 'other', {
    onoff: power, alarm_contact: false, remote_control_active: true,
    remote_control_start_allowed: startAllowed,
    'bshc_string.progress': progress, 'bshc_string.remaining_time': remaining,
  },
);

const aeg = (state: unknown, remote: unknown = 'Enabled', timeToEnd: unknown = 135) => device(AEG, 'washer_and_dryer', {
  onoff: false, dishwasher_execute_command: null, measure_applianceState: state, measure_remoteControl: remote,
  measure_timeToEnd: timeToEnd, measure_cyclePhase: 'Unavailable', measure_connectionState: 'Connected',
});

const read = (raw: HomeyDeviceLike) => {
  const adapter = getDeviceAdapter(raw);
  const [view] = adapter.projectRead(raw);
  if (!view) throw new Error('no view');
  const accepted = withholdInvalidModelCapabilities(view).device;
  const binding = adapter.applianceBinding(accepted);
  if (binding.kind !== 'appliance') throw new Error('not an appliance');
  return { view: accepted, binding, observation: binding.readProgram(accepted) };
};

describe('Home Connect dishwasher', () => {
  it.each([
    [null, null, 'ended', null, false],
    ['0%', 'Loading...', 'running', null, false],
    ['0%', '331:00', 'progress', 331, true],
    ['42%', '95:30', 'progress', 95.5, false],
    ['100%', '0:00', 'ended', 0, false],
    [null, '120:00', 'idle', 120, false],
  ])('reads progress %s and remaining %s as %s', (progress, remaining, state, remainingMinutes, offered) => {
    expect(read(homeConnect(progress, remaining, true)).observation).toEqual({
      kind: 'read', state, remoteStartEnabled: true, remoteStartOffered: offered, remainingMinutes,
      progressMark: JSON.stringify(progress),
    });
  });

  it('offers a remote start only on a selected program at 0% while the machine allows one', () => {
    expect(read(homeConnect('0%', '120:00', false)).observation)
      .toMatchObject({ remoteStartEnabled: false, remoteStartOffered: false });
    // After a finished program both readings clear: no program is selected, so nothing can start.
    expect(read(homeConnect(null, null, true)).observation)
      .toMatchObject({ state: 'ended', remoteStartEnabled: true, remoteStartOffered: false });
  });

  it.each([
    ['bshc_string.progress', '42', '10:00'], ['bshc_string.progress', '101%', '10:00'],
    ['bshc_string.progress', 'undefined%', '10:00'], ['bshc_string.remaining_time', '5%', '10'],
    ['bshc_string.remaining_time', '5%', 'NaN:NaN'], ['bshc_string.remaining_time', '5%', '10:75'],
  ])('withholds an unknown %s, which reads as unreadable', (capabilityId, progress, remaining) => {
    expect(read(homeConnect(progress, remaining)).observation).toEqual({ kind: 'unreadable', capabilityId });
  });

  it('reads a withheld field as unreadable, not as a finished program', () => {
    expect(read(homeConnect(42, null)).observation)
      .toEqual({ kind: 'unreadable', capabilityId: 'bshc_string.progress' });
    expect(read(homeConnect(null, null, 'yes')).observation)
      .toEqual({ kind: 'unreadable', capabilityId: 'remote_control_start_allowed' });
  });

  it('reads machine power apart from any control, and names the remote start card', () => {
    const raw = homeConnect(null, null);
    const { view, binding } = read(raw);
    expect(view.capabilities).not.toContain('onoff');
    expect(view.capabilitiesObj.onoff).toBeUndefined();
    expect(view.capabilitiesObj[APPLIANCE_MACHINE_POWER]).toMatchObject({ value: true, setable: false });
    expect(getDeviceAdapter(raw).routeReport(raw, 'onoff', false))
      .toEqual({ deviceId: 'dw', capabilityId: APPLIANCE_MACHINE_POWER, value: false });
    expect(binding).toMatchObject({
      appUri: 'homey:app:com.home-connect', showsOwnerStop: false,
      start: { deviceId: 'dw', actionId: 'remote_start', args: {} },
      pauseResume: { kind: 'none' },
    });
  });

  it('offers no remote start while the machine is powered off, and reads an unknown power as unreadable', () => {
    expect(read(homeConnect('0%', '120:00', true, false)).observation)
      .toMatchObject({ state: 'idle', remoteStartEnabled: true, remoteStartOffered: false });
    expect(read(homeConnect('42%', '95:30', true, false)).observation).toMatchObject({ state: 'idle' });
    expect(read(homeConnect('0%', '120:00', true, 'on')).observation)
      .toEqual({ kind: 'unreadable', capabilityId: 'onoff' });
  });
});

describe('AEG and Electrolux dishwasher', () => {
  it.each([
    ['Idle', 'idle', false], ['Off', 'idle', false], ['Ready To Start', 'idle', true],
    ['Running', 'running', false], ['Paused', 'paused', false], ['Delayed Start', 'delayed_start', false],
    ['End Of Cycle', 'ended', false], ['Alarm', 'alarm', false], ['READY_TO_START', 'idle', true],
  ])('reads %s as %s', (value, state, remoteStartOffered) => {
    expect(read(aeg(value)).observation).toEqual({
      kind: 'read', state, remoteStartEnabled: true, remoteStartOffered, remainingMinutes: 135,
      progressMark: JSON.stringify([String(value).toUpperCase().replace(/ /gu, '_'), 135]),
    });
  });

  it.each([['Disabled'], ['Temporary Locked']])('offers no remote start with remote control %s', (remote) => {
    expect(read(aeg('Ready To Start', remote)).observation)
      .toMatchObject({ remoteStartEnabled: false, remoteStartOffered: false });
  });

  it.each([
    ['measure_applianceState', '', 'Enabled'], ['measure_applianceState', 'Washing', 'Enabled'],
    ['measure_remoteControl', 'Idle', ''], ['measure_remoteControl', 'Idle', 'Maybe'],
  ])('withholds an unknown %s, which reads as unreadable', (capabilityId, state, remote) => {
    expect(read(aeg(state, remote)).observation).toEqual({ kind: 'unreadable', capabilityId });
  });

  it('reads no time to end when the app reports none', () => {
    expect(read(aeg('Running', 'Enabled', 'soon')).observation).toMatchObject({ state: 'running', remainingMinutes: null });
  });

  it('withholds machine power and names the command card for start, pause and resume', () => {
    const { view, binding } = read(aeg('Idle'));
    expect(view.capabilities).not.toContain('onoff');
    expect(binding).toMatchObject({
      appUri: 'homey:app:com.electrolux-aeg.ocp', showsOwnerStop: true,
      start: { deviceId: 'dw', actionId: 'execute_dishwasher_command', args: { what: 'START' } },
      pauseResume: {
        kind: 'cards',
        pause: { actionId: 'execute_dishwasher_command', args: { what: 'PAUSE' } },
        resume: { actionId: 'execute_dishwasher_command', args: { what: 'RESUME' } },
      },
    });
  });
});

describe('other devices', () => {
  it('are no appliance', () => {
    const plain = device('homey:app:com.example:socket', 'socket', { onoff: true });
    expect(getDeviceAdapter(plain).applianceBinding(plain)).toEqual({ kind: 'none' });
  });

  it('offer their switch for setup as a load switch, which an appliance never does', () => {
    expect(hasGenericSetupControls(device('homey:app:com.example:socket', 'other', { onoff: true }))).toBe(true);
    expect(hasGenericSetupControls(homeConnect('0%', '120:00', true))).toBe(false);
    expect(hasGenericSetupControls(aeg('Ready To Start'))).toBe(false);
  });
});

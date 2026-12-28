// The appliance owner over the real device transport and command sink: it arms a
// run on the remote start the owner offers at the machine, starts it once,
// pauses only as a last resort, and in Simulation mode decides and logs the
// same without running a card. The clock, the plan's grid read and the prices
// are scripted; the key owner's runner is observed, so no HTTP leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Homey from 'homey';
import { createApplianceCommandSink } from '../../lib/actuator/deviceActuator';
import { ApplianceController } from '../../lib/appliance/applianceController';
import { APPLIANCE_SESSIONS } from '../../lib/appliance/applianceSessionStore';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { HomeyActionAccessError } from '../../lib/device/transport/homeyActionAccessError';
import { HomeyActionRunError } from '../../lib/device/transport/homeyActionRunError';
import { HomeyRequestInFlightError } from '../../lib/utils/homeyRequestInFlightError';
import type {
  ApplianceAdmission, ApplianceAdmissionRequest, ApplianceAdmissionVerdict, ApplianceGridRead,
} from '../../lib/ports/appliance';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import {
  APPLIANCE_SETTINGS, DEFAULT_APPLIANCE_SETTINGS,
} from '../../packages/shared-domain/src/settings/applianceSettings';
import { createTestDeviceTransport, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { mockHomeyInstance } from '../mocks/homey';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const noop = (): void => undefined;
const logger: Logger = {
  log: noop, error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};
const HOUR = 3_600_000;
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 0, 10, 20, 0);
const AEG = 'homey:app:com.electrolux-aeg.ocp';
const AEG_CARD = `${AEG}:execute_dishwasher_command`;
const HOME_CONNECT = 'homey:app:com.home-connect';
const HOME_CONNECT_CARD = `${HOME_CONNECT}:remote_start`;
const settings = mockHomeyInstance.settings;

const entry = <T,>(value: T, setable = false) => ({ value, setable, lastUpdated: '2026-01-10T20:00:00.000Z' });
const aeg = (state: string): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'aeg', name: 'Dishwasher', class: 'washer_and_dryer', driverId: `${AEG}:dishwasher`, ownerUri: AEG,
  capabilities: ['onoff', 'measure_applianceState', 'measure_remoteControl', 'measure_timeToEnd'],
  capabilitiesObj: {
    onoff: entry(true, true), measure_applianceState: entry(state),
    measure_remoteControl: entry('Enabled'), measure_timeToEnd: entry(135),
  },
  available: true, ready: true,
});

const homeConnect = (progress: string | null, remaining: string | null): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'hc', name: 'Dishwasher', class: 'other', driverId: `${HOME_CONNECT}:dishwasher`, ownerUri: HOME_CONNECT,
  capabilities: ['onoff', 'remote_control_start_allowed', 'bshc_string.progress', 'bshc_string.remaining_time'],
  capabilitiesObj: {
    onoff: entry(true, true), remote_control_start_allowed: entry(true),
    'bshc_string.progress': entry(progress), 'bshc_string.remaining_time': entry(remaining),
  },
  available: true, ready: true,
});

const prices: PriceHorizonEntry[] = Array.from({ length: 60 }, (_, index) => ({
  startMs: T0 - HOUR + index * HOUR, endMs: T0 + index * HOUR, price: 1, moneyPrice: 1,
}));
const noLimit: ApplianceGridRead = { room: { kind: 'no_limit' }, lastResortExhausted: false };
const unavailable: ApplianceGridRead = { room: { kind: 'unavailable' }, lastResortExhausted: false };
const exhausted: ApplianceGridRead = { room: { kind: 'unavailable' }, lastResortExhausted: true };
const judged = (...verdicts: ApplianceAdmissionVerdict[]): ApplianceGridRead => (
  { room: { kind: 'judged', verdicts }, lastResortExhausted: false }
);
/** The start the session armed at T0 asks the planner to admit. */
const startRequest: ApplianceAdmissionRequest = {
  deviceId: 'aeg', name: 'Dishwasher', action: 'start', sinceMs: T0, maximumW: 2000, limitedAtMs: null,
};
const enabledSettings = { ...DEFAULT_APPLIANCE_SETTINGS, enabled: true, pauseEnabled: true, maximumW: 2000 };

const setup = async (
  state: string | HomeyDeviceLike,
  options: { simulation?: boolean; grid?: ApplianceGridRead; timeZone?: string } = {},
) => {
  const original = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/flow/flowcardaction' ? [{ id: AEG_CARD }, { id: HOME_CONNECT_CARD }] : original(path)
  ));
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const device = (next: string | HomeyDeviceLike) => (typeof next === 'string' ? aeg(next) : next);
  await seedTransportDevices(transport, [device(state)]);
  await transport.batteryAppActions.refreshCards();
  const run = vi.spyOn(transport.chargingAccess, 'runAction').mockResolvedValue(undefined);
  const sink = createApplianceCommandSink((command) => transport.applianceAppActions.run(command));
  const grid = { current: options.grid ?? noLimit };
  const simulation = { current: options.simulation === true };
  const uiChanged = vi.fn();
  const admission = {
    read: vi.fn(() => grid.current),
    submit: vi.fn<ApplianceAdmission['submit']>(),
    recordStart: vi.fn<ApplianceAdmission['recordStart']>(),
  };
  const controller = () => new ApplianceController(
    transport.applianceAppActions, settings, admission, () => prices, sink,
    () => simulation.current, () => options.timeZone ?? 'UTC', uiChanged,
  );
  const reads = async (next: string | HomeyDeviceLike) => { await seedTransportDevices(transport, [device(next)]); };
  return { run, controller, reads, grid, simulation, uiChanged, admission, appActions: transport.applianceAppActions };
};

/** The request set each tick handed the planner, in order. */
const submitted = (admission: { submit: ReturnType<typeof vi.fn> }) => admission.submit.mock.calls.map(([requests]) => requests);
const what = (run: ReturnType<typeof vi.fn>) => run.mock.calls.map((call) => (call[1] as { args: { what: string } }).args.what);

describe('appliance sessions', () => {
  let capture: LoggerCapture;
  beforeEach(() => {
    capture = captureLogger('info');
    settings.set(HOMEY_FLOW_API_KEY, 'saved-key');
    settings.set(APPLIANCE_SETTINGS, { aeg: enabledSettings });
  });
  afterEach(() => {
    capture.restore();
    vi.restoreAllMocks();
    for (const key of [HOMEY_FLOW_API_KEY, APPLIANCE_SETTINGS, APPLIANCE_SESSIONS]) settings.unset(key);
  });

  it('arms on the offered remote start and starts the program once, across a restart', async () => {
    const h = await setup('Ready To Start');
    const controller = h.controller();
    await controller.tick(T0);
    expect(capture.findEvent('appliance_session_armed')).toMatchObject({
      deviceId: 'aeg', origin: 'machine', readyByMs: Date.UTC(2026, 0, 11, 7, 0),
    });
    await controller.tick(T0 + MINUTE);
    expect(what(h.run)).toEqual(['START']);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({
      deviceId: 'aeg', delivery: 'sent', simulated: false, reason: 'cheapest',
    });
    // The reading still shows Ready To Start: no second start, now or after a restart.
    await controller.tick(T0 + 2 * MINUTE);
    const restarted = h.controller();
    await restarted.tick(T0 + 3 * MINUTE);
    expect(h.run).toHaveBeenCalledTimes(1);
    // Remote control stays Enabled through the program and after it: the same stretch arms no second run.
    for (const [state, atMs] of [['Running', 10], ['End Of Cycle', 120], ['Ready To Start', 180]] as const) {
      await h.reads(state);
      await restarted.tick(T0 + atMs * MINUTE);
      await restarted.tick(T0 + (atMs + 1) * MINUTE);
    }
    expect(capture.findEvent('appliance_session_ended')).toMatchObject({ reason: 'cycle_end' });
    expect(capture.findEvents('appliance_session_armed')).toHaveLength(1);
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('decides and logs alike in Simulation mode and runs no card', async () => {
    const h = await setup('Ready To Start', { simulation: true });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(h.run).not.toHaveBeenCalled();
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ delivery: 'simulated', simulated: true });
    expect(capture.findEvent('appliance_session_ended')).toMatchObject({ reason: 'simulated_start' });
    expect(controller.readForUi(T0 + MINUTE)).toMatchObject([{
      need: 'rearm_remote_start', status: { kind: 'idle', unstarted: { reason: 'simulated_start', atMs: T0 + MINUTE } },
    }]);
    await controller.tick(T0 + 2 * MINUTE);
    expect(capture.findEvents('appliance_session_armed')).toHaveLength(1);
  });

  it('says once what the owner must set up and keeps the start unspent', async () => {
    settings.unset(HOMEY_FLOW_API_KEY);
    const h = await setup('Ready To Start');
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    await controller.tick(T0 + 2 * MINUTE);
    expect(h.run).not.toHaveBeenCalled();
    expect(capture.findEvents('appliance_command_blocked')).toEqual([
      expect.objectContaining({ deviceId: 'aeg', command: 'start', setupNeed: 'homey_api_key' }),
    ]);
    settings.set(HOMEY_FLOW_API_KEY, 'saved-key');
    await controller.tick(T0 + 3 * MINUTE);
    expect(what(h.run)).toEqual(['START']);
  });

  it('says once per tick that what the settings UI shows changed, and asks no command readiness for it', async () => {
    const h = await setup('Ready To Start', { grid: unavailable });
    const readiness = vi.spyOn(h.appActions, 'readiness');
    const controller = h.controller();
    // Armed: the status changes from no run planned.
    await controller.tick(T0);
    expect(h.uiChanged).toHaveBeenCalledTimes(1);
    // The capacity hold is the start's next shown state; the same hold again shows nothing new.
    await controller.tick(T0 + MINUTE);
    expect(h.uiChanged).toHaveBeenCalledTimes(2);
    await controller.tick(T0 + 2 * MINUTE);
    await controller.tick(T0 + 3 * MINUTE);
    expect(h.uiChanged).toHaveBeenCalledTimes(2);
    // Each hold asks only whether the start it waits on could leave PELS, to hand the planner its request.
    expect(readiness.mock.calls).toEqual([['aeg', 'start'], ['aeg', 'start'], ['aeg', 'start']]);
    // Switched off: the armed run ends cancelled, and that tick says so once.
    settings.set(APPLIANCE_SETTINGS, { aeg: { ...DEFAULT_APPLIANCE_SETTINGS, enabled: false } });
    await controller.tick(T0 + 4 * MINUTE);
    expect(capture.findEvent('appliance_session_ended')).toMatchObject({ reason: 'cancelled' });
    expect(h.uiChanged).toHaveBeenCalledTimes(3);
    expect(controller.readForUi(T0 + 4 * MINUTE)[0]?.status)
      .toEqual({ kind: 'idle', unstarted: { reason: 'cancelled', atMs: T0 + 4 * MINUTE } });
    await controller.tick(T0 + 5 * MINUTE);
    expect(h.uiChanged).toHaveBeenCalledTimes(3);
    // Past the holds, only the page's own read asked it.
    expect(readiness).toHaveBeenCalledTimes(4);
  });

  it('moves an armed run when Ready by changes, and starts it at once past its latest start', async () => {
    const h = await setup('Ready To Start', { grid: unavailable });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(h.run).not.toHaveBeenCalled();
    settings.set(APPLIANCE_SETTINGS, { aeg: { ...enabledSettings, readyBy: '21:30' } });
    await controller.tick(T0 + 2 * MINUTE);
    expect(capture.findEvent('appliance_ready_by_changed')).toMatchObject({
      deviceId: 'aeg', readyByMs: Date.UTC(2026, 0, 10, 21, 30), previousReadyByMs: Date.UTC(2026, 0, 11, 7, 0),
    });
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ reason: 'latest_start' });
    expect(what(h.run)).toEqual(['START']);
  });

  it('keeps the last settings it read while the key cannot be read', async () => {
    const h = await setup('Ready To Start');
    const controller = h.controller();
    await controller.tick(T0);
    const read = settings.get.bind(settings);
    vi.spyOn(settings, 'get').mockImplementation((key: string) => {
      if (key === APPLIANCE_SETTINGS) throw new Error('settings unavailable');
      return read(key);
    });
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_settings_unreadable')).toBeDefined();
    expect(what(h.run)).toEqual(['START']);
  });

  it('keeps a start Homey refused the key for unspent, and sends it once the key works', async () => {
    const h = await setup('Ready To Start');
    h.run.mockRejectedValueOnce(new HomeyActionAccessError('permission_denied'));
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_command_unsent')).toMatchObject({ command: 'start', setupNeed: 'unsent' });
    expect(capture.findEvents('appliance_start_sent')).toEqual([]);
    await controller.tick(T0 + 2 * MINUTE);
    expect(what(h.run)).toEqual(['START', 'START']);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ delivery: 'sent' });
  });

  it('sends the resume of a real pause after Simulation mode came on', async () => {
    const h = await setup('Running', { grid: exhausted });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    await h.reads('Paused');
    await controller.tick(T0 + 5 * MINUTE);
    h.simulation.current = true;
    h.grid.current = noLimit;
    await controller.tick(T0 + 6 * MINUTE);
    expect(what(h.run)).toEqual(['PAUSE', 'RESUME']);
    expect(capture.findEvent('appliance_resume_sent')).toMatchObject({ delivery: 'sent', simulated: false });
  });

  it('resumes by the end of the hour after the pause on the home\'s own clock', async () => {
    // At UTC+05:30 the pause at 20:01 UTC falls in the hour from 19:30 UTC, so the resume is due at 21:30 UTC.
    const h = await setup('Running', { grid: exhausted, timeZone: 'Asia/Kolkata' });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    await h.reads('Paused');
    await controller.tick(T0 + 5 * MINUTE);
    await controller.tick(T0 + 89 * MINUTE);
    expect(what(h.run)).toEqual(['PAUSE']);
    await controller.tick(T0 + 90 * MINUTE);
    expect(what(h.run)).toEqual(['PAUSE', 'RESUME']);
    expect(capture.findEvent('appliance_resume_sent')).toMatchObject({ reason: 'hour_limit' });
  });

  it('pauses a program the owner started only as a last resort', async () => {
    const h = await setup('Running', { grid: exhausted });
    const controller = h.controller();
    await controller.tick(T0);
    expect(capture.findEvent('appliance_session_armed')).toMatchObject({ origin: 'hand_start' });
    await controller.tick(T0 + MINUTE);
    expect(what(h.run)).toEqual(['PAUSE']);
    await controller.tick(T0 + 2 * MINUTE);
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('leaves a program the owner paused alone after the owner resumes it, until the end of cycle', async () => {
    const h = await setup('Running');
    const controller = h.controller();
    await controller.tick(T0);
    await h.reads('Paused');
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_session_ended')).toMatchObject({ reason: 'owner_paused' });
    h.grid.current = exhausted;
    await h.reads('Running');
    await controller.tick(T0 + 2 * MINUTE);
    await controller.tick(T0 + 3 * MINUTE);
    expect(h.run).not.toHaveBeenCalled();
    await h.reads('End Of Cycle');
    await controller.tick(T0 + 2 * HOUR);
    await h.reads('Running');
    await controller.tick(T0 + 3 * HOUR);
    await controller.tick(T0 + 3 * HOUR + MINUTE);
    expect(what(h.run)).toEqual(['PAUSE']);
  });

  it('ends a program the owner stops as stopped, and one that finishes as its end of cycle', async () => {
    const h = await setup('Running');
    const controller = h.controller();
    await controller.tick(T0);
    await h.reads('Ready To Start');
    await controller.tick(T0 + MINUTE);
    await h.reads('Running');
    await controller.tick(T0 + 2 * MINUTE);
    await h.reads('End Of Cycle');
    await controller.tick(T0 + 3 * MINUTE);
    expect(capture.findEvents('appliance_session_ended').map(({ reason }) => reason))
      .toEqual(['owner_stopped', 'cycle_end']);
  });

  it('logs a refused pause as not applied and spends the hour on it', async () => {
    const h = await setup('Running', { grid: exhausted });
    h.run.mockRejectedValueOnce(new HomeyActionRunError('action_error'));
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_pause_not_applied')).toMatchObject({ deviceId: 'aeg', reason: 'refused' });
    await h.reads('End Of Cycle');
    await controller.tick(T0 + 10 * MINUTE);
    await h.reads('Running');
    await controller.tick(T0 + 20 * MINUTE);
    await controller.tick(T0 + 21 * MINUTE);
    expect(what(h.run)).toEqual(['PAUSE']);
  });

  it('arms a Home Connect run only on a selected program ready to start', async () => {
    settings.set(APPLIANCE_SETTINGS, { hc: { ...DEFAULT_APPLIANCE_SETTINGS, enabled: true } });
    const h = await setup(homeConnect(null, null));
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvents('appliance_session_armed')).toEqual([]);
    expect(controller.readForUi(T0 + MINUTE)).toEqual([expect.objectContaining({ id: 'hc', need: 'machine_not_ready' })]);
    await h.reads(homeConnect('0%', '120:00'));
    await controller.tick(T0 + 2 * MINUTE);
    expect(capture.findEvent('appliance_session_armed')).toMatchObject({ deviceId: 'hc', origin: 'machine' });
  });

  it('writes nothing tick after tick while a pause cannot leave PELS', async () => {
    settings.unset(HOMEY_FLOW_API_KEY);
    const h = await setup('Running', { grid: exhausted });
    const controller = h.controller();
    await controller.tick(T0);
    const set = vi.spyOn(settings, 'set');
    for (let minute = 1; minute <= 10; minute += 1) await controller.tick(T0 + minute * MINUTE);
    expect(set.mock.calls.filter(([key]) => key === APPLIANCE_SESSIONS)).toEqual([]);
    expect(capture.findEvents('appliance_command_blocked')).toHaveLength(1);
    expect(h.run).not.toHaveBeenCalled();
  });

  it('gives back a start that never left PELS without rewriting it every tick', async () => {
    const h = await setup('Ready To Start');
    const controller = h.controller();
    await controller.tick(T0);
    h.run.mockRejectedValue(new HomeyRequestInFlightError());
    const set = vi.spyOn(settings, 'set');
    await controller.tick(T0 + MINUTE);
    const afterFirst = set.mock.calls.filter(([key]) => key === APPLIANCE_SESSIONS).length;
    await controller.tick(T0 + 2 * MINUTE);
    await controller.tick(T0 + 3 * MINUTE);
    const writes = set.mock.calls.filter(([key]) => key === APPLIANCE_SESSIONS);
    // Spent before each try and given back after it, the stored record ends where it began.
    expect(writes).toHaveLength(3 * afterFirst);
    expect(writes.at(-1)?.[1]).toEqual(writes[1]?.[1]);
    expect(capture.findEvents('appliance_command_unsent')).toHaveLength(1);
    expect(capture.findEvents('appliance_start_sent')).toEqual([]);
  });

  it('writes and logs a capacity hold once while it lasts', async () => {
    const h = await setup('Ready To Start', { grid: judged({ request: startRequest, admitted: false }) });
    const set = vi.spyOn(settings, 'set');
    const controller = h.controller();
    for (let minute = 0; minute <= 13; minute += 0.5) await controller.tick(T0 + minute * MINUTE);
    const writes = set.mock.calls.filter(([key]) => key === APPLIANCE_SESSIONS);
    expect(capture.findEvents('appliance_start_planned')).toEqual([
      expect.objectContaining({ deviceId: 'aeg', reason: 'capacity', plannedStartMs: null }),
    ]);
    // The arming alone: the hold is a plan, which is never stored.
    expect(writes).toHaveLength(1);
    h.grid.current = judged({ request: startRequest, admitted: true });
    await controller.tick(T0 + 14 * MINUTE);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ reason: 'capacity_room' });
  });

  it('hands the planner the request it stands on after every tick, and records the start that left PELS', async () => {
    const h = await setup('Ready To Start', { grid: judged() });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(h.run).not.toHaveBeenCalled();
    expect(capture.findEvent('appliance_start_planned')).toMatchObject({ reason: 'room_check' });
    h.grid.current = judged({ request: startRequest, admitted: true });
    await controller.tick(T0 + 2 * MINUTE);
    expect(what(h.run)).toEqual(['START']);
    // Arming asks nothing; the start waits on its request; once sent it asks nothing more.
    expect(submitted(h.admission)).toEqual([[], [startRequest], []]);
    expect(h.admission.recordStart.mock.calls).toEqual([[{ deviceId: 'aeg', maximumW: 2000, atMs: T0 + 2 * MINUTE }]]);
    expect(h.admission.recordStart.mock.invocationCallOrder[0])
      .toBeLessThan(h.admission.submit.mock.invocationCallOrder[2] ?? 0);
  });

  it('asks nothing while the start cannot leave PELS, and records no start that did not go', async () => {
    settings.unset(HOMEY_FLOW_API_KEY);
    const h = await setup('Ready To Start', { grid: judged() });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(submitted(h.admission)).toEqual([[], []]);
    settings.set(HOMEY_FLOW_API_KEY, 'saved-key');
    h.run.mockRejectedValueOnce(new HomeyActionRunError('action_error'));
    h.grid.current = judged({ request: startRequest, admitted: true });
    await controller.tick(T0 + 2 * MINUTE);
    expect(what(h.run)).toEqual(['START']);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ delivery: 'refused' });
    expect(submitted(h.admission).at(-1)).toEqual([]);
    expect(h.admission.recordStart).not.toHaveBeenCalled();
  });

  it('records no room for a start in Simulation mode', async () => {
    const h = await setup('Ready To Start', { simulation: true, grid: judged({ request: startRequest, admitted: true }) });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ delivery: 'simulated' });
    expect(h.admission.recordStart).not.toHaveBeenCalled();
  });

  it('starts at the cheapest time without a Maximum power, asking and recording nothing', async () => {
    settings.set(APPLIANCE_SETTINGS, { aeg: { ...DEFAULT_APPLIANCE_SETTINGS, enabled: true } });
    const h = await setup('Ready To Start', { grid: judged() });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ delivery: 'sent', reason: 'cheapest' });
    expect(submitted(h.admission)).toEqual([[], []]);
    expect(h.admission.recordStart).not.toHaveBeenCalled();
  });

  it('records room for a start the latest start sends regardless', async () => {
    const h = await setup('Ready To Start', { grid: judged({ request: startRequest, admitted: false }) });
    const controller = h.controller();
    await controller.tick(T0);
    settings.set(APPLIANCE_SETTINGS, { aeg: { ...enabledSettings, readyBy: '21:30' } });
    await controller.tick(T0 + MINUTE);
    expect(capture.findEvent('appliance_start_sent')).toMatchObject({ reason: 'latest_start' });
    expect(h.admission.recordStart.mock.calls).toEqual([[{ deviceId: 'aeg', maximumW: 2000, atMs: T0 + MINUTE }]]);
  });

  it('replaces the request set when a tick fails or is dropped', async () => {
    const h = await setup('Ready To Start', { grid: judged() });
    const controller = h.controller();
    await controller.tick(T0);
    await controller.tick(T0 + MINUTE);
    expect(submitted(h.admission).at(-1)).toEqual([startRequest]);
    const devices = vi.spyOn(h.appActions, 'devices').mockImplementationOnce(() => { throw new Error('read failed'); });
    await controller.tick(T0 + 2 * MINUTE);
    expect(capture.findEvent('appliance_tick_failed')).toBeDefined();
    expect(submitted(h.admission).at(-1)).toEqual([]);
    devices.mockRestore();
    await controller.tick(T0 + 3 * MINUTE);
    expect(submitted(h.admission).at(-1)).toEqual([startRequest]);
    // A tick that finds one still running hands over nothing; the running one then hands over its set.
    const first = controller.tick(T0 + 4 * MINUTE);
    await controller.tick(T0 + 4 * MINUTE + 1000);
    await first;
    expect(submitted(h.admission).slice(-2)).toEqual([[], [startRequest]]);
  });

});

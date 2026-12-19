import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '../../packages/contracts/src/schedules';
import type { ScheduleReceipt } from '../../lib/schedules/scheduleReceipts';
import { ScheduleService, type ScheduleRuntimePort } from '../../lib/schedules/scheduleService';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import type { CreateSmartTaskCandidateDevice } from '../../packages/contracts/src/widgetHostApi';
import { buildSmartTaskCandidateDevices } from '../../lib/objectives/deferredObjectives/smartTaskCandidateDevices';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';

vi.mock('../../lib/logging/logger', () => ({
  getLogger: () => ({ info: vi.fn(), error: vi.fn() }), getDebugEmitter: () => vi.fn(),
}));
const services: ScheduleService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); });

const modeSchedule = (id = 'morning'): Schedule => ({
  id, name: 'Morning at home', enabled: true, at: '10:00',
  repeat: { type: 'weekly', days: [1, 2, 3, 4, 5, 6, 7] },
  condition: { type: 'any' }, action: { type: 'mode', mode: 'Home' },
});

const charger: CreateSmartTaskCandidateDevice = {
  id: 'charger', name: 'Charger', available: true, targets: [], binaryControl: { on: false },
  isEvCharger: true, binaryControllable: true, evChargingState: 'plugged_in',
  measuredPowerKw: 0, measuredPowerIsDirectMeasurement: true,
};
const energySchedule = (): Schedule => ({
  ...modeSchedule('charge'), action: { type: 'task', task: {
    deviceId: charger.id, kind: 'energy', target: 150, readyByLocalTime: '11:00',
    exemptFromBudget: false, limitLowerPriorityDevices: false, pauseLowerPriorityDevices: false,
  } },
});

const fixture = () => {
  let now = Date.parse('2026-10-28T08:59:00Z');
  let mode = 'Night';
  const values = new Map<string, unknown>();
  const receipts = new Map<string, ScheduleReceipt>();
  const execute = vi.fn(async (_schedule: Schedule, _at: number) => {});
  const notifyPreparation = vi.fn();
  const port: ScheduleRuntimePort = {
    settings: {
      get: (key) => values.get(key), getKeys: () => [...values.keys()],
      set: (key, value) => { values.set(key, structuredClone(value)); }, unset: (key) => { values.delete(key); },
    },
    clock: { getTimezone: () => 'Europe/Oslo' }, timers: new TimerRegistry(),
    receipts: {
      read: (id) => receipts.get(id),
      write: (id, receipt) => { receipts.set(id, structuredClone(receipt)); },
      delete: (id) => { receipts.delete(id); },
    },
    getNowMs: () => now, listModes: () => ['Home', 'Night'], resolveModeName: (value) => value,
    currentMode: () => mode,
    listTaskDevices: () => [], execute, previewPreparation: () => [], preparationResult: () => '', notifyPreparation,
  };
  const create = () => { const service = new ScheduleService(port); services.push(service); return service; };
  return { port, values, receipts, execute, create, notifyPreparation,
    setNow: (value: string) => { now = Date.parse(value); }, setMode: (value: string) => { mode = value; } };
};

describe('schedule owner', () => {
  it.each([
    { transition: 'unplugs', device: { ...charger, evChargingState: 'plugged_out' as const } },
    { transition: 'reports its battery level', device: {
      ...charger, stateOfCharge: stateOfChargeFixture({ percent: 40 }),
    } },
  ])('dispatches the saved energy target when the charger $transition before the trigger', async ({ device }) => {
    const f = fixture();
    let observed = charger;
    f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([observed]);
    const schedule = energySchedule();
    const service = f.create();
    service.write({ type: 'save', schedule });
    service.start();
    observed = device;
    // 150 kWh is valid for energy, although the new battery default stops at 100%.
    expect(service.read().entries[0]).toMatchObject({ state: 'on', schedule });
    f.setNow('2026-10-28T09:00:10Z');
    await service.tick();
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(schedule, Date.parse('2026-10-28T09:00:00Z'));
    expect(service.read().entries[0]?.lastResult).toBe('Smart task created.');
  });

  it('still skips an energy target when its direct power observation is no longer available', async () => {
    const f = fixture();
    let observed = charger;
    f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([observed]);
    const service = f.create();
    service.write({ type: 'save', schedule: energySchedule() });
    service.start();
    observed = { ...charger, measuredPowerIsDirectMeasurement: false };
    expect(service.read().entries[0]).toMatchObject({ state: 'invalid' });
    f.setNow('2026-10-28T09:00:10Z');
    await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    expect(service.read().entries[0]?.lastResult).toContain('not available');
  });

  it('records an action failure once without retrying the consumed occurrence', async () => {
    const f = fixture();
    f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([charger]);
    f.values.set('schedule.charge', energySchedule());
    f.execute.mockRejectedValue(new Error('The Smart task could not be saved.'));
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(service.read().entries[0]?.lastResult).toBe('Could not run. The Smart task could not be saved.');
    f.setNow('2026-10-28T09:00:25Z'); await service.tick();
    f.setNow('2026-10-28T09:07:00Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('reads a legacy waiting receipt as the historical skip without replaying it', async () => {
    const f = fixture();
    f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([charger]);
    f.values.set('schedule.charge', energySchedule());
    f.receipts.set('charge', {
      localOccurrence: '2026-10-28|10:00', consumedAtMs: Date.parse('2026-10-28T09:00:10Z'),
      lastResult: "Waiting for the device's current Smart task to end.",
    });
    f.setNow('2026-10-28T09:00:15Z');
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:25Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    expect(service.read().entries[0]?.lastResult).toBe('Skipped because this device already has a Smart task.');
  });

  it('reads a store with no settings at all as no schedules', () => {
    expect(fixture().create().read().entries).toEqual([]);
  });

  it.each([
    { now: '2026-10-28T08:59:00Z', time: '10:00', at: '2026-10-28T09:00:00Z' },
    { now: '2026-10-28T09:00:00Z', time: '10:00', at: '2026-10-29T09:00:00Z' },
    { now: '2026-10-25T00:15:00Z', time: '02:30', at: '2026-10-25T00:30:00Z' },
    { now: '2026-10-25T00:45:00Z', time: '02:30', at: '2026-10-26T01:30:00Z' },
  ])('previews Flow preparation for $at after a Flow runs at $now', ({ now, time, at }) => {
    const f = fixture();
    f.setNow(now);
    const service = f.create();
    service.start();

    service.prepareModeBy('Home', time);

    expect(service.read(true).preparationPlan).toMatchObject({
      state: 'ready', scheduleName: 'Home from Flow', destinationMode: 'Home', atMs: Date.parse(at),
    });
  });

  it('reports an unavailable deadline during a clock change', () => {
    const f = fixture();
    f.setNow('2026-03-28T03:00:00Z');
    const service = f.create();

    expect(() => service.prepareModeBy('Home', '02:30')).toThrow('Choose a future date and time.');
    expect(service.definitions()).toEqual([]);
  });

  it('checks mode eligibility and schedule conflicts before saving a Flow request', () => {
    const f = fixture();
    const service = f.create();
    service.write({ type: 'save', schedule: modeSchedule() });
    service.prepareModeBy('Home', '10:10');
    const accepted = service.definitions();

    expect(() => service.prepareModeBy('Missing', '10:30')).toThrow(/mode.*available/i);
    expect(() => service.prepareModeBy('Night', '10:00')).toThrow('Another enabled schedule');
    expect(service.definitions()).toEqual(accepted);
  });

  it('keeps Flow requests for different modes, as two schedules would', async () => {
    const f = fixture();
    const service = f.create();
    service.start();
    service.prepareModeBy('Night', '10:30');
    service.prepareModeBy('Home', '10:00');
    expect(service.definitions().map(({ name, at, repeat }) => ({ name, at, repeat }))).toEqual([
      { name: 'Night from Flow', at: '10:30', repeat: { type: 'once', date: '2026-10-28' } },
      { name: 'Home from Flow', at: '10:00', repeat: { type: 'once', date: '2026-10-28' } },
    ]);
    f.execute.mockImplementation(async (schedule) => {
      if (schedule.action.type === 'mode') f.setMode(schedule.action.mode);
    });
    f.setMode('Night');

    f.setNow('2026-10-28T09:00:10Z');
    await service.tick();
    f.setNow('2026-10-28T09:30:10Z');
    await service.tick();
    expect(f.execute.mock.calls.map(([schedule]) => schedule.name)).toEqual(['Home from Flow', 'Night from Flow']);
  });

  it('moves the Flow request for the same mode and day instead of adding another', () => {
    const f = fixture();
    const service = f.create();
    service.prepareModeBy('Home', '10:00');
    service.prepareModeBy('Home', '10:20');
    expect(service.definitions()).toMatchObject([{ name: 'Home from Flow', at: '10:20' }]);
  });

  it('removes Flow requests from earlier days when a Flow arms a new one', () => {
    const f = fixture();
    f.values.set('schedule.5f7c0330-fee9-4c97-89e5-4225140fe063', {
      id: '5f7c0330-fee9-4c97-89e5-4225140fe063', name: 'Mode preparation from Flow', enabled: true, at: '06:00',
      repeat: { type: 'once', date: '2026-10-27' }, condition: { type: 'any' },
      action: { type: 'mode', mode: 'Home', prepare: true },
    });
    f.setNow('2026-10-27T04:00:00Z');
    const service = f.create();
    service.prepareModeBy('Night', '06:30');
    service.write({ type: 'save', schedule: { ...modeSchedule('kept'), repeat: { type: 'once', date: '2026-10-27' }, at: '07:00' } });

    f.setNow('2026-10-28T08:00:00Z');
    service.prepareModeBy('Home', '10:00');
    expect(service.definitions().map(({ name }) => name).sort()).toEqual(['Home from Flow', 'Morning at home']);
  });

  it('honors the mode schedule pause when a Flow arms preparation', async () => {
    const f = fixture();
    const service = f.create();
    service.start();
    service.write({ type: 'set_mode_schedules_enabled', enabled: false });
    service.prepareModeBy('Home', '10:00');
    expect(service.read(true)).toMatchObject({
      entries: [{ state: 'paused' }], preparationPlan: { state: 'waiting' },
    });
    expect(service.readModePreparation()).toBeUndefined();

    f.setNow('2026-10-28T09:00:10Z');
    await service.tick();
    service.write({ type: 'set_mode_schedules_enabled', enabled: true });
    await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('keeps preparation through a late tick and records readiness with the scheduled change', async () => {
    const f = fixture();
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true } });
    f.port.preparationResult = (occurrence) => {
      expect(occurrence).toEqual(service.readModePreparation());
      expect(f.port.currentMode()).toBe('Night');
      return '1 of 2 devices were ready.';
    };
    f.execute.mockImplementation(async () => { f.setMode('Home'); });
    const service = f.create();
    service.start();
    expect(service.readModePreparation()).toMatchObject({ mode: 'Home', at: '10:00' });
    f.setNow('2026-10-28T09:00:10Z');
    expect(service.readModePreparation()).toMatchObject({ mode: 'Home' });
    await service.tick();
    expect(service.readModePreparation()).toBeUndefined();
    expect(service.read().entries[0]?.lastResult).toBe('Mode changed. 1 of 2 devices were ready.');
  });

  it.each([
    { started: true, succeeds: true, expected: 2 },
    { started: true, succeeds: false, expected: 1 },
    { started: false, succeeds: true, expected: 0 },
  ])('reports mode preparation events for %j', async ({ started, succeeds, expected }) => {
    const f = fixture();
    f.port.resolveModeName = (mode) => mode === 'At home' ? 'Home' : mode;
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true } });
    f.port.preparationResult = () => { throw new Error('Readiness unavailable'); };
    if (!succeeds) f.execute.mockRejectedValue(new Error('Could not change mode'));
    const service = f.create();
    service.start();
    const occurrence = service.readModePreparation();
    if (!occurrence || occurrence === 'unavailable') throw new Error('Expected a preparation occurrence');
    expect(service.isPreparingMode('Home')).toBe(false);
    if (started) {
      service.reportActivePreparation([occurrence, occurrence]);
      service.reportActivePreparation([occurrence]);
      expect(service.isPreparingMode('At home')).toBe(true);
      expect(service.isPreparingMode('Night')).toBe(false);
      service.reportActivePreparation([]);
    }
    expect(service.isPreparingMode('Home')).toBe(false);
    f.setNow('2026-10-28T09:00:10Z');
    await service.tick();
    await service.tick();
    expect(f.notifyPreparation).toHaveBeenCalledTimes(expected);
    if (started) expect(f.notifyPreparation).toHaveBeenNthCalledWith(1, 'started', expect.objectContaining(occurrence));
    if (expected === 2) expect(f.notifyPreparation).toHaveBeenNthCalledWith(2, 'finished', occurrence);
  });

  it('keeps a consumed preparation occurrence pending until its live action settles', async () => {
    const f = fixture();
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true } });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    f.execute.mockImplementation(async () => pending);
    const service = f.create();
    service.start();
    const chain = service.readModePreparationChain();
    const first = chain === 'unavailable' ? undefined : chain[0];
    if (!first) throw new Error('Expected a preparation occurrence');
    expect(service.readModePreparationOccurrence(first)).toBe('pending');
    f.setNow('2026-10-28T09:00:10Z');
    const tick = service.tick();
    try {
      expect(f.receipts.get('morning')?.localOccurrence).toBe(first.occurrenceKey);
      expect(service.readModePreparationOccurrence(first)).toBe('pending');
    } finally {
      finish();
      await tick;
    }
    expect(service.readModePreparationOccurrence(first)).toBe('settled');
    await service.stop();
    const restarted = f.create();
    restarted.start();
    expect(restarted.readModePreparationOccurrence(first)).toBe('settled');
  });

  it.each(['Night', 'Office'])('stops the preparation chain at a condition that only accepts %s', (mode) => {
    const f = fixture();
    f.port.listModes = () => ['Night', 'Home', 'Office'];
    f.values.set('schedule.before', { ...modeSchedule('before'), at: '09:59',
      condition: { type: 'include', modes: ['Home'] } });
    f.values.set('schedule.home', { ...modeSchedule('home') });
    f.values.set('schedule.office', { ...modeSchedule('office'), at: '10:30',
      condition: { type: 'include', modes: ['Night', 'Home'] },
      action: { type: 'mode', mode: 'Office', prepare: true } });
    f.values.set('schedule.barrier', { ...modeSchedule('barrier'), at: '11:00',
      condition: { type: 'include', modes: [mode] } });
    f.values.set('schedule.after', { ...modeSchedule('after'), at: '11:30',
      action: { type: 'mode', mode: 'Night', prepare: true } });
    f.setNow('2026-10-28T08:50:00Z');
    const service = f.create();
    expect(service.readModePreparationChain()).toBe('unavailable');
    service.start();

    const chain = service.readModePreparationChain();
    expect(chain).toEqual([
      {
        scheduleId: 'home', mode: 'Home', at: '10:00', atMs: Date.parse('2026-10-28T09:00:00Z'),
        occurrenceKey: '2026-10-28|10:00', prepare: false,
      },
      {
        scheduleId: 'office', mode: 'Office', at: '10:30', atMs: Date.parse('2026-10-28T09:30:00Z'),
        occurrenceKey: '2026-10-28|10:30', prepare: true,
      },
    ]);
    expect(service.readModePreparation()).toBeUndefined();
    expect(service.read(true).preparationPlan).toMatchObject({ state: 'waiting' });
    if (chain === 'unavailable') throw new Error('Expected a preparation chain');
    service.reportActivePreparation(chain);
    expect(service.isPreparingMode('Office')).toBe(true);
    expect(service.isPreparingMode('Home')).toBe(false);

    service.write({ type: 'set_mode_schedules_enabled', enabled: false });
    service.read();
    expect(service.readModePreparationChain()).toEqual([]);
    expect(service.isPreparingMode('Office')).toBe(false);
  });

  it('estimates only on request, before the preparation window and behind the same schedule barrier', () => {
    const f = fixture();
    f.setNow('2026-10-28T00:00:00Z');
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true } });
    const preview = vi.fn(() => []);
    f.port.previewPreparation = preview;
    const service = f.create();
    service.start();

    expect(service.read().preparationPlan).toBeUndefined();
    expect(service.readModePreparation()).toBeUndefined();
    expect(preview).not.toHaveBeenCalled();
    expect(service.read(true).preparationPlan).toMatchObject({
      state: 'ready', scheduleId: 'morning', currentMode: 'Night', destinationMode: 'Home',
      atMs: Date.parse('2026-10-28T09:00:00Z'),
    });

    f.setMode('Home');
    expect(service.read(true).preparationPlan).toEqual({
      state: 'waiting', reason: 'Home is already the mode. PELS plans again after the mode changes.',
    });
    f.setMode('Night');

    f.values.set('schedule.earlier', { ...modeSchedule('earlier'), at: '09:59', action: { type: 'mode', mode: 'Night' } });
    expect(service.read(true).preparationPlan).toEqual({ state: 'waiting', reason: 'Plans once "Morning at home" runs at 09:59.' });
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('reports mode preparation paused with Smart tasks instead of a plan with no device', () => {
    const f = fixture();
    f.setNow('2026-10-28T00:00:00Z');
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true } });
    f.port.previewPreparation = () => 'paused';
    const service = f.create();
    service.start();

    expect(service.read(true).preparationPlan).toEqual({
      state: 'unavailable', reason: 'Mode preparation waits until PELS can check its Smart tasks.',
    });
  });

  it('respects an intervening mode change, the current mode condition, and pause', () => {
    const f = fixture();
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Home', prepare: true },
      condition: { type: 'include', modes: ['Night'] } });
    f.values.set('schedule.earlier', { ...modeSchedule('earlier'), at: '09:59',
      action: { type: 'mode', mode: 'Night' } });
    f.setNow('2026-10-28T08:00:00Z');
    const service = f.create();
    service.start();
    expect(service.readModePreparation()).toBeUndefined();

    f.values.delete('schedule.earlier');
    service.onSettingsChanged('schedule.earlier');
    expect(service.readModePreparation()).toMatchObject({ mode: 'Home' });
    f.setMode('Home');
    expect(service.readModePreparation()).toBeUndefined();
    f.setMode('Night');
    f.values.set('schedule_modes_enabled', false);
    service.onSettingsChanged('schedule_modes_enabled');
    expect(service.readModePreparation()).toBeUndefined();
  });

  it('consumes before execution, fires once, and leaves a later manual mode alone', async () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.execute.mockImplementation(async (schedule) => { expect(f.receipts.has(schedule.id)).toBe(true); });
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
    f.setMode('Night'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.port.currentMode()).toBe('Night');
    expect(service.read().entries[0]?.lastResult).toBe('Mode changed.');
  });

  it.each([
    { issue: 'a removed mode', schedule: { ...modeSchedule(), action: { type: 'mode' as const, mode: 'Away' } },
      result: 'Skipped because the mode was no longer available.',
      reason: 'This mode is no longer available. Edit the schedule.' },
    { issue: 'a removed condition mode', schedule: { ...modeSchedule(), condition: { type: 'include' as const, modes: ['Away'] } },
      result: 'Skipped because a mode in its condition was no longer available.',
      reason: 'A mode in this condition is no longer available. Edit the schedule.' },
    { issue: 'a device it cannot use', schedule: energySchedule(),
      result: 'Skipped because the device was not available for this Smart task.',
      reason: 'This device is not available for this Smart task. Edit the schedule.' },
  ])('records a past-tense skip for $issue at the occurrence', async ({ schedule, result, reason }) => {
    const f = fixture();
    f.values.set(`schedule.${schedule.id}`, schedule);
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.receipts.get(schedule.id)?.lastResult).toBe(result);
    // The row's own reason stays in the present tense: it says what to fix now.
    expect(service.read().entries[0]).toMatchObject({ state: 'invalid', reason, lastResult: result });
  });

  it.each([
    ['Skipped: the ready-by time had already passed.', 'Skipped because the ready-by time had already passed.'],
    ['Could not run: Unavailable devices', 'Could not run. Unavailable devices'],
    ['Mode changed', 'Mode changed.'],
    ['Trigger recorded.', 'Trigger recorded.'],
  ])('reads a result stored by an earlier version as %j in today\'s wording', (stored, shown) => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.receipts.set('morning', {
      localOccurrence: '2026-10-27|10:00', consumedAtMs: Date.parse('2026-10-27T09:00:00Z'), lastResult: stored,
    });
    const service = f.create(); service.start();
    expect(service.read().entries[0]?.lastResult).toBe(shown);
  });

  it('does not catch up at startup or after a long outage', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    f.setNow('2026-10-28T09:00:10Z'); const service = f.create(); service.start(); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    f.setNow('2026-10-29T09:03:00Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each([
    { start: '2026-10-28T08:59:00Z', earlier: '10:00', later: '10:01', tick: '2026-10-28T09:01:05Z' },
    { start: '2026-10-28T22:58:00Z', earlier: '23:59', later: '00:00', tick: '2026-10-28T23:00:05Z' },
  ])('runs delayed mode changes chronologically across $earlier and $later', async (times) => {
    const f = fixture();
    f.setNow(times.start);
    f.values.set('schedule.later', { ...modeSchedule('later'), at: times.later,
      action: { type: 'mode', mode: 'Night' } });
    f.values.set('schedule.earlier', { ...modeSchedule('earlier'), at: times.earlier });
    f.execute.mockImplementation(async (schedule) => {
      if (schedule.action.type === 'mode') f.setMode(schedule.action.mode);
    });
    const service = f.create(); service.start();
    f.setNow(times.tick); await service.tick();
    expect(f.execute.mock.calls.map(([schedule]) => schedule.id)).toEqual(['earlier', 'later']);
    expect(f.port.currentMode()).toBe('Night');
  });

  it('rechecks a pending schedule after an earlier action disables it', async () => {
    const f = fixture();
    const later = { ...modeSchedule('later'), at: '10:01' };
    f.values.set('schedule.later', later);
    f.values.set('schedule.earlier', modeSchedule('earlier'));
    f.execute.mockImplementation(async () => {
      f.values.set('schedule.later', { ...later, enabled: false });
    });
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:01:05Z'); await service.tick();
    expect(f.execute.mock.calls.map(([schedule]) => schedule.id)).toEqual(['earlier']);
    expect(f.receipts.has('later')).toBe(false);
  });

  it('persists consumption through a restart and rejects a backwards-clock replay', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const first = f.create(); first.start();
    f.setNow('2026-10-28T09:00:00Z'); await first.tick(); await first.stop();
    const second = f.create(); second.start();
    f.setNow('2026-10-28T08:59:45Z'); await second.tick();
    f.setNow('2026-10-28T09:00:10Z'); await second.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('preserves individual Off settings through group pause/resume', () => {
    const f = fixture(); const service = f.create();
    service.write({ type: 'save', schedule: modeSchedule() });
    service.write({ type: 'save', schedule: { ...modeSchedule('off'), at: '11:00', enabled: false } });
    service.write({ type: 'set_mode_schedules_enabled', enabled: false });
    let state = service.read();
    expect(state.entries.map((entry) => entry.state)).toEqual(['paused', 'off']);
    service.write({ type: 'set_mode_schedules_enabled', enabled: true });
    state = service.read();
    expect(state.entries.map((entry) => entry.state)).toEqual(['on', 'off']);
  });

  it('evaluates the mode condition at the occurrence and never retries a skipped occurrence', async () => {
    const f = fixture(); f.values.set('schedule.morning', { ...modeSchedule(),
      condition: { type: 'include', modes: ['Home'] } });
    const service = f.create(); service.start();
    expect(service.read().entries[0]?.state).toBe('on');
    f.setNow('2026-10-28T09:00:00Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    f.setMode('Home'); f.setNow('2026-10-28T09:00:30Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    expect(service.read().entries[0]?.lastResult).toContain('condition');
  });

  it('does not run newly saved or re-enabled past occurrences', async () => {
    const f = fixture(); const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:10Z');
    f.values.set('schedule.morning', modeSchedule()); service.read();
    f.setNow('2026-10-28T09:00:30Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('refuses conflicting writes and safely skips conflicting direct settings writes', async () => {
    const f = fixture(); const service = f.create();
    service.write({ type: 'save', schedule: modeSchedule() });
    expect(() => service.write({ type: 'save', schedule: modeSchedule('other') })).toThrow('same time');
    f.values.set('schedule.other', modeSchedule('other')); service.start();
    expect(service.read().entries.every((entry) => entry.state === 'invalid')).toBe(true);
    f.setNow('2026-10-28T09:00:00Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('retains config and refuses writes/execution during a flaky listed-key read', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    f.port.settings.get = () => undefined;
    f.setNow('2026-10-28T09:00:00Z');
    await expect(service.tick()).rejects.toThrow();
    expect(() => service.write({ type: 'set_enabled', id: 'morning', enabled: false })).toThrow();
    expect(f.values.get('schedule.morning')).toEqual(modeSchedule());
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(['key list', 'listed value'] as const)('retries an unconsumed trigger after a failed %s read', async (failure) => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    const { get, getKeys } = f.port.settings;
    if (failure === 'key list') f.port.settings.getKeys = () => { throw new Error('Unavailable'); };
    else f.port.settings.get = () => undefined;
    f.setNow('2026-10-28T09:00:05Z');
    await expect(service.tick()).rejects.toThrow();
    expect(f.receipts.has('morning')).toBe(false);
    f.port.settings.get = get; f.port.settings.getKeys = getKeys;
    f.setNow('2026-10-28T09:00:20Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(modeSchedule(), Date.parse('2026-10-28T09:00:00Z'));
  });

  it('does not replay a consumed peer when a later configuration read fails', async () => {
    const f = fixture();
    f.values.set('schedule.earlier', modeSchedule('earlier'));
    const later = { ...modeSchedule('later'), at: '10:01' };
    f.values.set('schedule.later', later);
    const service = f.create(); service.start();
    const { get } = f.port.settings;
    f.execute.mockImplementation(async (schedule) => {
      if (schedule.id === 'earlier') f.port.settings.get = (key) => {
        if (key === 'schedule.later') throw new Error('Unavailable');
        return get(key);
      };
    });
    f.setNow('2026-10-28T09:01:05Z'); await service.tick();
    expect(f.execute.mock.calls.map(([schedule]) => schedule.id)).toEqual(['earlier']);
    expect(f.receipts.has('later')).toBe(false);
    f.port.settings.get = get;
    f.setNow('2026-10-28T09:01:20Z'); await service.tick();
    expect(f.execute.mock.calls.map(([schedule]) => schedule.id)).toEqual(['earlier', 'later']);
  });

  it('retries a trigger whose consumption receipt could not be written', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    const { write } = f.port.receipts;
    f.port.receipts.write = () => { throw new Error('Unavailable'); };
    f.setNow('2026-10-28T09:00:05Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    f.port.receipts.write = write;
    f.setNow('2026-10-28T09:00:20Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps the two-minute catch-up bound after an unavailable configuration read', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    const { get } = f.port.settings;
    f.port.settings.get = () => undefined;
    f.setNow('2026-10-28T09:00:05Z'); await expect(service.tick()).rejects.toThrow();
    f.port.settings.get = get;
    f.setNow('2026-10-28T09:02:01Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('waits out a backwards clock jump while a failed inspection remains unconsumed', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    const { get } = f.port.settings;
    f.port.settings.get = () => undefined;
    f.setNow('2026-10-28T09:00:30Z'); await expect(service.tick()).rejects.toThrow();
    f.port.settings.get = get;
    f.setNow('2026-10-28T09:00:15Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    f.setNow('2026-10-28T09:00:45Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('consumes explicit deletion while leaving listed null as an unavailable read', () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.read();
    f.values.set('schedule.morning', null);
    expect(() => service.read()).toThrow();
    f.values.set('schedule.morning', { deleted: true });
    expect(service.read().entries).toEqual([]);
    expect(f.values.has('schedule.morning')).toBe(false);
  });

  it('observes rapid direct Off/On settings writes without replaying a past trigger', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:00:10Z');
    f.values.set('schedule.morning', { ...modeSchedule(), enabled: false });
    service.onSettingsChanged('schedule.morning');
    f.values.set('schedule.morning', modeSchedule());
    service.onSettingsChanged('schedule.morning');
    f.setNow('2026-10-28T09:00:30Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
    expect(service.read().entries[0]?.state).toBe('on');
  });

  it('keeps mode schedules independent of an unavailable task-device read', async () => {
    const f = fixture(); f.port.listTaskDevices = () => { throw new Error('Devices unavailable'); };
    const service = f.create(); service.write({ type: 'save', schedule: modeSchedule() }); service.start();
    expect(service.read().entries[0]?.state).toBe('on');
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('allows disabling an expired or unavailable schedule', () => {
    const f = fixture();
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Deleted mode' },
      repeat: { type: 'once', date: '2026-10-27' } });
    const service = f.create();
    service.write({ type: 'set_enabled', id: 'morning', enabled: false });
    expect(service.read().entries[0]?.state).toBe('off');
  });

  it('drains an in-flight action at stop without starting another action', async () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.values.set('schedule.other', { ...modeSchedule('other'), at: '10:01' });
    let finish = () => {};
    f.execute.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:01:01Z');
    const tick = service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
    let drained = false;
    const stopped = service.stop().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish(); await tick; await stopped;
    expect(drained).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.receipts.get('morning')?.lastResult).toBe('Mode changed.');
  });

  it('keeps config lookup and control writes independent of unrelated task eligibility', () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.values.set('schedule.water', { ...modeSchedule('water'), action: { type: 'task', task: {
      deviceId: 'water-heater', kind: 'temperature', target: 65, readyByLocalTime: '07:00',
    } } });
    f.port.listTaskDevices = vi.fn(() => { throw new Error('Unavailable devices'); });
    const service = f.create();
    expect(service.lookup('morning').enabled).toBe(true);
    expect(service.definitions()).toHaveLength(2);
    expect(() => service.write({ type: 'set_enabled', id: 'morning', enabled: false })).not.toThrow();
    expect(() => service.write({ type: 'set_enabled', id: 'morning', enabled: true })).not.toThrow();
    expect(() => service.write({ type: 'set_mode_schedules_enabled', enabled: false })).not.toThrow();
    expect(() => service.write({ type: 'set_device_schedules_enabled', deviceId: 'water-heater', enabled: false }))
      .not.toThrow();
    expect(service.lookup('morning').enabled).toBe(true);
    expect(f.values.get('schedule_modes_enabled')).toBe(false);
    expect(f.values.get('schedule_task_enabled.water-heater')).toBe(false);
    expect(f.port.listTaskDevices).not.toHaveBeenCalled();
  });

  it('projects one catalog generation and isolates unavailable task details to task entries', () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.values.set('schedule.night', { ...modeSchedule('night'), at: '22:00' });
    for (const id of ['water', 'office']) f.values.set(`schedule.${id}`, {
      ...modeSchedule(id), action: { type: 'task', task: {
        deviceId: id, kind: 'temperature', target: 21, readyByLocalTime: '07:00',
      } },
    });
    f.port.listModes = vi.fn(() => ['Home', 'Night']);
    f.port.listTaskDevices = vi.fn(() => { throw new Error('Unavailable devices'); });
    const entries = f.create().read().entries;
    expect(f.port.listModes).toHaveBeenCalledTimes(1);
    expect(f.port.listTaskDevices).toHaveBeenCalledTimes(1);
    expect(entries.slice(0, 2).map((entry) => entry.state)).toEqual(['on', 'on']);
    expect(entries.slice(2).map((entry) => entry.state)).toEqual(['invalid', 'invalid']);
    expect(entries[2]?.reason).toContain('temporarily unavailable');
  });

  it('does not project device eligibility for disabled task definitions', () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.values.set('schedule.water', { ...modeSchedule('water'), enabled: false, action: { type: 'task', task: {
      deviceId: 'water', kind: 'temperature', target: 65, readyByLocalTime: '07:00',
    } } });
    f.port.listTaskDevices = vi.fn(() => { throw new Error('Unavailable devices'); });
    expect(f.create().read().entries.map((entry) => entry.state)).toEqual(['on', 'off']);
    expect(f.port.listTaskDevices).not.toHaveBeenCalled();
  });

  it('quarantines one unreadable receipt without hiding or starving a later healthy schedule', async () => {
    const f = fixture();
    f.values.set('schedule.bad', modeSchedule('bad'));
    f.values.set('schedule.healthy', { ...modeSchedule('healthy'), at: '10:01' });
    f.port.receipts.read = (id) => {
      if (id === 'bad') throw new Error('Invalid receipt');
      return f.receipts.get(id);
    };
    const service = f.create(); service.start();
    expect(service.read().entries.map((entry) => entry.state)).toEqual(['invalid', 'on']);
    f.setNow('2026-10-28T09:01:01Z');
    await expect(service.tick()).resolves.toBeUndefined();
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.execute.mock.calls[0]?.[0].id).toBe('healthy');
    expect(f.receipts.get('healthy')?.lastResult).toBe('Mode changed.');
  });

  it.each(['once', 'weekly'] as const)('records a failed %s task trigger and continues with a later mode', async (repeat) => {
    const f = fixture();
    const task = energySchedule();
    if (repeat === 'once') task.repeat = { type: 'once', date: '2026-10-28' };
    f.values.set('schedule.charge', task);
    f.receipts.set('charge', { localOccurrence: '2026-10-27|10:00',
      consumedAtMs: Date.parse('2026-10-27T09:00:00Z'), lastResult: 'Smart task created' });
    f.values.set('schedule.mode', { ...modeSchedule('mode'), at: '10:01' });
    f.port.listTaskDevices = () => { throw new Error('Unavailable devices'); };
    const service = f.create(); service.start();
    f.setNow('2026-10-28T09:01:01Z');
    await expect(service.tick()).resolves.toBeUndefined();
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.execute.mock.calls[0]?.[0].id).toBe('mode');
    expect(f.receipts.get('charge')).toMatchObject({
      localOccurrence: '2026-10-28|10:00', lastResult: 'Could not run. Unavailable devices',
    });
    f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([charger]);
    expect(service.read().entries.find((entry) => entry.schedule.id === 'charge')).toMatchObject({
      state: repeat === 'once' ? 'finished' : 'on', lastResult: 'Could not run. Unavailable devices',
    });
    await service.stop();
    f.setNow('2026-10-28T08:59:45Z'); service.start();
    f.setNow('2026-10-28T09:01:30Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('finalizes a successful action despite an unrelated config read failing afterward', async () => {
    const f = fixture();
    f.values.set('schedule.morning', modeSchedule());
    f.values.set('schedule.later', { ...modeSchedule('later'), at: '11:00' });
    const service = f.create(); service.start();
    f.execute.mockImplementation(async () => {
      f.port.settings.get = (key) => {
        if (key === 'schedule.later') throw new Error('Unavailable unrelated config');
        return f.values.get(key);
      };
    });
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.receipts.get('morning')?.lastResult).toBe('Mode changed.');
    f.port.settings.get = (key) => f.values.get(key);
    f.setNow('2026-10-28T09:00:30Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps the consumption receipt when final config verification is unavailable', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    f.execute.mockImplementation(async () => { f.port.settings.get = () => { throw new Error('Unavailable'); }; });
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.receipts.get('morning')?.lastResult).toBe('Trigger recorded.');
    f.port.settings.get = (key) => f.values.get(key);
    f.setNow('2026-10-28T09:00:30Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it.each(['condition', 'eligibility'] as const)(
    'persists the synchronous %s result even if settings become unavailable', async (failure) => {
      const f = fixture();
      const loseSettings = () => {
        f.port.settings.getKeys = () => { throw new Error('Settings unavailable'); };
      };
      if (failure === 'condition') {
        f.values.set('schedule.morning', { ...modeSchedule(), condition: { type: 'include', modes: ['Home'] } });
        f.port.currentMode = () => { loseSettings(); return 'Night'; };
      } else {
        f.values.set('schedule.charge', energySchedule());
        f.port.listTaskDevices = () => { loseSettings(); throw new Error('Unavailable devices'); };
      }
      const service = f.create(); service.start();
      f.setNow('2026-10-28T09:00:10Z'); await service.tick();
      const lastResult = failure === 'condition'
        ? 'Skipped because the current mode did not match the schedule condition.' : 'Could not run. Unavailable devices';
      expect([...f.receipts.values()][0]?.lastResult).toBe(lastResult);
      f.port.settings.getKeys = () => [...f.values.keys()];
      f.port.listTaskDevices = () => buildSmartTaskCandidateDevices([charger]);
      expect(service.read().entries[0]?.lastResult).toBe(lastResult);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it('does not resurrect a receipt deleted while its action was in flight', async () => {
    const f = fixture(); f.values.set('schedule.morning', modeSchedule());
    const service = f.create(); service.start();
    f.execute.mockImplementation(async () => {
      f.values.delete('schedule.morning');
      f.receipts.delete('morning');
    });
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.receipts.has('morning')).toBe(false);
    expect(service.definitions()).toEqual([]);
  });


  it.each([
    { type: 'include' as const, current: 'Sleep', runs: true },
    { type: 'exclude' as const, current: 'Home', runs: true },
    { type: 'exclude' as const, current: 'Sleep', runs: false },
  ])('resolves renamed modes for $type conditions without rewriting saved intent', async (example) => {
    const f = fixture();
    const definition: Schedule = { ...modeSchedule(), action: { type: 'mode', mode: 'Night' },
      condition: { type: example.type, modes: ['Night'] } };
    f.values.set('schedule.morning', definition);
    f.port.listModes = () => ['Home', 'Sleep'];
    f.port.resolveModeName = (value) => value === 'Night' ? 'Sleep' : value;
    f.setMode(example.current);
    const service = f.create(); service.start();
    const entry = service.read().entries[0];
    expect(entry?.state).toBe('on');
    expect(entry?.schedule.action).toEqual({ type: 'mode', mode: 'Night' });
    expect(entry?.schedule.condition).toEqual({ type: example.type, modes: ['Night'] });
    expect(entry?.modeReferences).toEqual([{ stored: 'Night', resolved: 'Sleep' }]);
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.execute).toHaveBeenCalledTimes(example.runs ? 1 : 0);
    if (example.runs) expect(f.execute.mock.calls[0]?.[0].action).toEqual({ type: 'mode', mode: 'Night' });
    expect(f.values.get('schedule.morning')).toEqual(definition);
  });

  it('does not resolve an aliased action twice when configured names were swapped', async () => {
    const f = fixture();
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Night' } });
    f.port.listModes = () => ['Home', 'Work'];
    const aliases: Record<string, string> = { Night: 'Home', Home: 'Work' };
    f.port.resolveModeName = (value) => aliases[value] || value;
    const service = f.create(); service.start();
    expect(service.read().entries[0]?.schedule.action).toEqual({ type: 'mode', mode: 'Night' });
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    // The existing mode-action owner resolves the saved argument once; passing Home here would select Work.
    expect(f.execute.mock.calls[0]?.[0].action).toEqual({ type: 'mode', mode: 'Night' });
  });

  it('keeps a truly deleted mode invalid rather than substituting a current mode', async () => {
    const f = fixture(); f.port.listModes = () => ['Home'];
    f.values.set('schedule.morning', { ...modeSchedule(), action: { type: 'mode', mode: 'Deleted' } });
    const service = f.create(); service.start();
    expect(service.read().entries[0]).toMatchObject({ state: 'invalid', modeReferences: [] });
    f.setNow('2026-10-28T09:00:10Z'); await service.tick();
    expect(f.execute).not.toHaveBeenCalled();
  });

});

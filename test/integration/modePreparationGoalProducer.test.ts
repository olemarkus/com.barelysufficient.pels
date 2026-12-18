import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '../../packages/contracts/src/schedules';
import type { TargetCapabilitySnapshot } from '../../packages/contracts/src/types';
import type {
  DeviceObjectiveProfile, ObjectiveDeviceSource, ObjectiveProgressDirection,
} from '../../lib/objectives/types';
import { collectDeviceGoals } from '../../lib/objectives/deferredObjectives/groupedTaskEvaluation';
import type { TaskEvaluationSnapshot } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import {
  ModePreparationGoalProducer, type PreparationGoalProducerDeps,
} from '../../lib/objectives/deferredObjectives/modePreparationGoalProducer';
import { createModePreparationGoalStore } from '../../lib/objectives/deferredObjectives/modePreparationGoalStore';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readModePreparationReadiness } from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { bindModePreparationGoalCandidates } from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import { MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS } from '../../lib/ports/modePreparation';
import { ScheduleService, type ScheduleRuntimePort } from '../../lib/schedules/scheduleService';
import { createScheduleReceiptStore } from '../../lib/schedules/scheduleReceipts';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import type { PreparedModeTarget } from '../../packages/planner-types/src/temperatureSetpoints';
import { partialDouble } from '../helpers/partialDouble';
import { writeEarlierPreparationChain, writeEarlierPreparationTakeover } from '../helpers/modePreparationChainRows';
import { fixtureControlPosture } from '../utils/planTestUtils';

const at = (hours: number, minutes = 0): number => Date.UTC(2026, 9, 28, hours, minutes);
const modeSchedule = (id: string, time: string, mode: string): Schedule => ({
  id, name: mode, enabled: true, at: time, action: { type: 'mode', mode, prepare: true },
  condition: { type: 'any' }, repeat: { type: 'once', date: '2026-10-28' },
});

type PreparationInputDevice = ObjectiveDeviceSource & { targets: TargetCapabilitySnapshot[]; currentDrawKw?: number };

function heater(id: string, metered = true): PreparationInputDevice {
  return partialDouble<PreparationInputDevice>({
    id, name: id, deviceType: 'temperature', control: fixtureControlPosture({ controllable: true }),
    currentTemperature: 20, expectedPowerKw: 1, expectedPowerSource: 'default',
    targets: [{ id: 'target_temperature', value: 17, unit: '°C', min: 5, max: 35, step: 0.5 }],
    ...(metered ? { currentDrawKw: 0 } : {}),
  });
}

const databases: UserdataDatabase[] = [];
const services: ScheduleService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  databases.splice(0).forEach((db) => db.close());
});

function learnedProfile(progressDirection: ObjectiveProgressDirection): DeviceObjectiveProfile {
  const observedAtMs = at(7);
  return {
    updatedAtMs: observedAtMs,
    lastSample: { observedAtMs, value: 20, progressDirection },
    samples: [{ observedAtMs, inputValue: 20, kwhPerUnit: 0.6, progressDirection }],
    acceptedSamples: 1,
    rejectedSamples: 0,
  };
}

function fixture(initialDirection: ObjectiveProgressDirection | null = 'increasing') {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  databases.push(db);
  const receipts = createScheduleReceiptStore(db);
  const legacy = createModePreparationLifecycleStore(db);
  let nowMs = at(7, 30);
  let mode = 'Night';
  let priceOptimizationEnabled = true;
  let profile = initialDirection === null ? undefined : learnedProfile(initialDirection);
  let hold: ReturnType<PreparationGoalProducerDeps['readHold']>;
  const acceptedTargets = new Map<string, PreparedModeTarget>();
  let devices = [heater('smart'), heater('fixed', false), heater('cooling')];
  let producer: ModePreparationGoalProducer;
  const targets = {
    Night: { smart: 17, fixed: 17, cooling: 17 },
    Home: { smart: 21, fixed: 21, cooling: 21 },
    Office: { smart: 24, fixed: 24, cooling: 24 },
  };
  const schedules = [modeSchedule('home', '10:00', 'Home'), modeSchedule('office', '10:30', 'Office')];
  const values = new Map<string, unknown>(schedules.map((schedule) => [`schedule.${schedule.id}`, schedule]));
  const execute = vi.fn(async (schedule: Schedule) => {
    if (schedule.action.type === 'mode') mode = schedule.action.mode;
  });
  const result = vi.fn((occurrence: Parameters<ScheduleRuntimePort['preparationResult']>[0]) => {
    const readiness = readModePreparationReadiness(producer.readReadinessTargets(occurrence), () => 20.5);
    return `${readiness.ready} of ${readiness.total} devices were ready.`;
  });
  const port: ScheduleRuntimePort = {
    settings: {
      get: (key) => values.get(key), getKeys: () => [...values.keys()],
      set: (key, value) => { values.set(key, structuredClone(value)); }, unset: (key) => { values.delete(key); },
    },
    clock: { getTimezone: () => 'UTC' }, timers: new TimerRegistry(), receipts,
    getNowMs: () => nowMs, listModes: () => Object.keys(targets), resolveModeName: (value) => value,
    currentMode: () => mode, listTaskDevices: () => [],
    execute, preparationResult: result, previewPreparation: () => [], notifyPreparation: () => {},
  };
  const project = bindModePreparationGoalCandidates({
    getOperatingMode: () => ({ mode: 'metered', generation: 1 }),
    getPowerTracker: () => ({ objectiveProfiles: profile ? { smart: profile } : undefined }),
    getPriceOptimizationEnabled: () => priceOptimizationEnabled,
    getThermalDirection: (id) => id === 'cooling' ? 'cooling' : 'heating',
    resolveDeviceExclusion: () => null,
  }, {
    readDevices: () => devices, currentMode: () => mode, modeTargets: () => targets,
    getPriceSettings: () => ({ enabled: true }), allowsLimiting: () => true,
  });
  const createSchedules = () => {
    const service = new ScheduleService(port);
    services.push(service);
    service.start();
    return service;
  };
  const createProducer = (service: ScheduleService) => {
    producer = new ModePreparationGoalProducer({
      store: createModePreparationGoalStore(db, legacy), project,
      readChain: () => service.readModePreparationChain(),
      readOccurrence: (link) => service.readModePreparationOccurrence(link),
      awaitsHandoff: (link) => service.readModePreparationOccurrence(link, 'handoff') === 'pending',
      readAcceptedFixedTargets: () => acceptedTargets,
      readHold: (id) => id === 'fixed' ? hold : undefined,
    });
    return producer;
  };
  return {
    createSchedules, createProducer, legacy, targets, execute, result, values, db, acceptedTargets,
    setNow: (value: number) => { nowMs = value; }, setHold: (value: typeof hold) => { hold = value; },
    setDevices: (value: typeof devices) => { devices = value; },
    learnHeatingRate: () => { profile = learnedProfile('increasing'); },
    disablePriceOptimization: () => { priceOptimizationEnabled = false; },
  };
}

function read(producer: ModePreparationGoalProducer, nowMs: number) {
  const output = producer.readGoals(nowMs);
  if (output.kind !== 'available') throw new Error('Expected accepted preparation goals');
  return output.goals;
}

describe('accepted preparation occurrence goals', () => {
  it('keeps both milestones, fixes the start once, and revises only the changed goal after restart', () => {
    const h = fixture();
    const schedules = h.createSchedules();
    const first = h.createProducer(schedules);
    const now = at(7, 30);
    expect(first.tick(now)).toBe(true);
    const original = read(first, now);
    expect(original.map(({ deviceId, strategy, state, entry }) => [
      deviceId, strategy, state, entry.deadlineAtMs, entry.goalIdentity.startsAtMs,
    ])).toEqual([
      ['smart', 'smart', 'ready', at(10), now],
      ['smart', 'smart', 'ready', at(10, 30), now],
      ['fixed', 'fixed_start', 'dormant', at(10), at(8)],
      ['fixed', 'fixed_start', 'dormant', at(10, 30), at(8, 30)],
    ]);
    expect(new Set(original.map(({ entry }) => entry.goalIdentity.id)).size).toBe(4);

    const restarted = h.createProducer(schedules);
    h.setNow(at(7, 45));
    h.targets.Office.smart = 24.7;
    restarted.tick(at(7, 45));
    const after = read(restarted, at(7, 45));
    expect(after[0]?.entry.goalIdentity).toEqual(original[0]?.entry.goalIdentity);
    expect(after[1]?.entry).toMatchObject({
      targetTemperatureC: 24.5,
      goalIdentity: { ...original[1]?.entry.goalIdentity, revision: 2 },
    });
    expect(after[2]?.entry.goalIdentity).toEqual(original[2]?.entry.goalIdentity);
    h.setNow(at(8));
    expect(restarted.tick(at(8))).toBe(true);
    expect(read(restarted, at(8))[2]?.state).toBe('ready');
    expect(restarted.tick(at(8))).toBe(false);
  });

  it('waits for the calculated lead after an early smart goal switches to fixed-start preparation', () => {
    const h = fixture();
    h.values.delete('schedule.office');
    h.setDevices([{ ...heater('smart'), planningPowerKw: 8 }]);
    const schedules = h.createSchedules();
    const producer = h.createProducer(schedules);
    const acceptedAt = at(7, 30);
    expect(producer.tick(acceptedAt)).toBe(true);
    const [smart] = read(producer, acceptedAt);
    expect(smart).toMatchObject({
      strategy: 'smart', state: 'ready', entry: { goalIdentity: { revision: 1, startsAtMs: acceptedAt } },
    });

    h.disablePriceOptimization();
    const switchedAt = at(7, 45);
    h.setNow(switchedAt);
    expect(producer.tick(switchedAt)).toBe(true);
    // Heating from 17 °C to 21 °C at 0.6 kWh per degree and 8 kW takes 18 minutes, plus 30 minutes of margin.
    const fixedStart = at(9, 12);
    const identity = { ...smart!.entry.goalIdentity, revision: 2, startsAtMs: fixedStart };
    expect(read(producer, switchedAt)).toMatchObject([{
      strategy: 'fixed_start', state: 'dormant', entry: { goalIdentity: identity },
    }]);
    expect(producer.readFixedStartTargets(switchedAt).size).toBe(0);
    h.setDevices([{ ...heater('smart'), planningPowerKw: 16 }]);
    const restarted = h.createProducer(schedules);
    h.setNow(fixedStart - 1);
    restarted.tick(fixedStart - 1);
    expect(read(restarted, fixedStart - 1)[0]?.entry.goalIdentity).toEqual(identity);
    expect(restarted.readFixedStartTargets(fixedStart - 1).size).toBe(0);
    h.setNow(fixedStart);
    expect(restarted.tick(fixedStart)).toBe(true);
    expect(restarted.readFixedStartTargets(fixedStart).get('smart')).toMatchObject({ targetC: 21 });
  });

  it.each([null, 'decreasing'] as const)('keeps the learning start with profile direction %s after restart',
    (direction) => {
      const h = fixture(direction);
      h.values.delete('schedule.office');
      h.setDevices([heater('smart')]);
      const schedules = h.createSchedules();
      const first = h.createProducer(schedules);
      const start = at(8);
      const deadline = at(10);
      first.tick(at(7, 30));
      const accepted = read(first, at(7, 30));
      expect(accepted).toMatchObject([{
        strategy: 'smart', state: 'dormant', entry: { goalIdentity: { startsAtMs: start } },
      }]);

      h.learnHeatingRate();
      h.setNow(at(7, 45));
      const restarted = h.createProducer(schedules);
      restarted.tick(at(7, 45));
      const rosterAt = (timeMs: number) => collectDeviceGoals(partialDouble<TaskEvaluationSnapshot>({
        nowMs: timeMs, settings: { objectivesByDeviceId: {} },
        preparationGoals: restarted.readSmartGoalsByDevice(timeMs),
      }), new Map()).roster.objectivesByDeviceId;
      expect(read(restarted, at(7, 45))).toEqual(accepted);
      h.setNow(start - 1);
      expect(restarted.tick(start - 1)).toBe(false);
      expect(rosterAt(start - 1)).toEqual({});
      h.setNow(start);
      expect(restarted.tick(start)).toBe(true);
      expect(restarted.tick(start)).toBe(false);
      expect(read(restarted, start)).toMatchObject([{ state: 'ready' }]);
      expect(rosterAt(start)).toEqual({ smart: accepted[0]?.entry });
      h.setNow(deadline);
      expect(rosterAt(deadline)).toEqual({});
    });
  it('reports and hands off only the exact accepted standing target', async () => {
    const h = fixture();
    h.values.delete('schedule.office');
    const schedules = h.createSchedules();
    const producer = h.createProducer(schedules);
    producer.tick(at(7, 30));
    const chain = schedules.readModePreparationChain();
    if (chain === 'unavailable' || !chain[0]) throw new Error('Expected next mode occurrence');
    const first = chain[0];
    h.setNow(at(8));
    expect(producer.readFixedStartPreview(first, at(8))).toMatchObject([{ state: 'waiting_to_start' }]);
    h.acceptedTargets.set('fixed', { ...first, targetC: 21, standing: true, atMs: at(10, 30) });
    expect(producer.readFixedStartPreview(first, at(8))).toMatchObject([{ state: 'waiting_to_start' }]);
    h.acceptedTargets.set('fixed', { ...first, targetC: 21, standing: true });
    expect(producer.readFixedStartPreview(first, at(8))).toMatchObject([{ state: 'preparing' }]);
    h.setHold('manual_temperature_hold');
    expect(producer.readFixedStartPreview(first, at(8))).toMatchObject([{ state: 'manual_temperature_hold' }]);
    h.setHold(undefined);

    h.setNow(at(10));
    expect(producer.tick(at(10))).toBe(true);
    expect(read(producer, at(10))).toEqual([]);
    expect(producer.readSmartGoalsByDevice(at(10))?.size).toBe(0);
    // The observer uses this same read to recognize the prepared setpoint during handoff.
    expect(producer.readFixedStartTargets(at(10)).get('fixed')).toMatchObject({ targetC: 21 });
    h.acceptedTargets.clear();
    expect(producer.readFixedStartTargets(at(10)).size).toBe(0);
    const witness = { ...first, targetC: 21, standing: true } as const;
    const mismatches: PreparedModeTarget[] = [
      { ...first, targetC: 21 }, { ...witness, targetC: 22 }, { ...witness, atMs: at(10, 30) },
    ];
    for (const mismatch of mismatches) {
      h.acceptedTargets.set('fixed', mismatch);
      expect(producer.readFixedStartTargets(at(10)).size).toBe(0);
    }
    h.acceptedTargets.delete('fixed');
    h.acceptedTargets.set('smart', witness);
    expect(producer.readFixedStartTargets(at(10)).size).toBe(0);
    h.acceptedTargets.set('fixed', witness);
    h.setHold('manual_temperature_hold');
    expect(producer.readFixedStartTargets(at(10)).has('fixed')).toBe(false);
    h.setHold(undefined);
    expect(producer.readFixedStartTargets(at(10) + SCHEDULE_CATCH_UP_MS).has('fixed')).toBe(false);
    await schedules.tick();
    expect(producer.readFixedStartTargets(at(10)).has('fixed')).toBe(false);
  });

  it('checks the actual milestone at the mode transition and never replays a consumed occurrence', async () => {
    const h = fixture();
    const schedules = h.createSchedules();
    const producer = h.createProducer(schedules);
    producer.tick(at(7, 30));
    const chain = schedules.readModePreparationChain();
    if (chain === 'unavailable' || !chain[0]) throw new Error('Expected next mode occurrence');
    const first = chain[0];
    h.setHold('manual_temperature_hold');
    h.setNow(at(8));
    expect(producer.readFixedStartPreview(first, at(8))).toMatchObject([
      { deviceId: 'fixed', state: 'manual_temperature_hold', targetC: 21 },
    ]);
    expect(producer.readReadinessTargets(first)).toEqual([{ deviceId: 'smart', targetC: 21 }]);
    h.setHold(undefined);
    h.setNow(at(10));
    expect(read(producer, at(10)).map(({ entry }) => entry.deadlineAtMs)).toEqual([at(10, 30), at(10, 30)]);
    await schedules.tick();
    expect(h.result).toHaveReturnedWith('2 of 2 devices were ready.');
    expect(h.execute).toHaveBeenCalledOnce();
    expect(producer.readReadinessTargets(first)).toEqual([]);

    await schedules.stop();
    const restartedSchedules = h.createSchedules();
    const restarted = h.createProducer(restartedSchedules);
    h.setNow(at(10, 1));
    restarted.tick(at(10, 1));
    await restartedSchedules.tick();
    expect(read(restarted, at(10, 1)).map(({ entry }) => entry.deadlineAtMs)).toEqual([at(10, 30), at(10, 30)]);
    expect(h.execute).toHaveBeenCalledOnce();
  });

  it('carries only durable exclusions for an accepted chain and leaves scheduled actions independent', async () => {
    const h = fixture();
    const schedules = h.createSchedules();
    const links = schedules.readModePreparationChain();
    if (links === 'unavailable' || !links[0]) throw new Error('Expected scheduled preparation');
    const [anchor] = links;
    const endsAtMs = anchor.atMs + MAX_MODE_PREPARATION_LEAD_MS + SCHEDULE_CATCH_UP_MS;
    writeEarlierPreparationChain(h.db, { anchor, links, endsAtMs, participants: [] });
    writeEarlierPreparationTakeover(h.db, anchor, 'smart', endsAtMs);
    const producer = h.createProducer(schedules);
    producer.tick(at(7, 30));
    expect(read(producer, at(7, 30)).map(({ deviceId }) => deviceId)).toEqual(['fixed', 'fixed']);

    h.setDevices([]);
    h.setNow(at(9));
    producer.tick(at(9));
    expect(read(producer, at(9))).toEqual([]);
    h.setNow(at(10));
    await schedules.tick();
    expect(h.result).toHaveReturnedWith('0 of 0 devices were ready.');
    expect(h.execute).toHaveBeenCalledOnce();

    h.setNow(at(11));
    const next = modeSchedule('later', '12:00', 'Office');
    h.values.set(`schedule.${next.id}`, next);
    h.setDevices([heater('smart')]);
    await schedules.tick();
    producer.tick(at(11));
    expect(read(producer, at(11))).toMatchObject([{ deviceId: 'smart', entry: { deadlineAtMs: at(12) } }]);
    expect(h.legacy.read()).toMatchObject({ kind: 'accepted', chain: { anchor } });
  });

  it('withdraws paused occurrences and restores their accepted starts only after re-enabling', async () => {
    const h = fixture();
    const schedules = h.createSchedules();
    const producer = h.createProducer(schedules);
    producer.tick(at(7, 30));
    const original = read(producer, at(7, 30)).map(({ entry }) => entry.goalIdentity);
    schedules.write({ type: 'set_mode_schedules_enabled', enabled: false });
    h.setNow(at(7, 40));
    await schedules.tick();
    expect(producer.tick(at(7, 40))).toBe(true);
    expect(read(producer, at(7, 40))).toEqual([]);

    schedules.write({ type: 'set_mode_schedules_enabled', enabled: true });
    h.setNow(at(7, 50));
    await schedules.tick();
    const restarted = h.createProducer(schedules);
    restarted.tick(at(7, 50));
    expect(read(restarted, at(7, 50)).map(({ entry }) => entry.goalIdentity)).toEqual(original);
  });

  it('cannot issue a goal when schedule state becomes unavailable and keeps the accepted date for recovery', async () => {
    const h = fixture();
    const schedules = h.createSchedules();
    const producer = h.createProducer(schedules);
    producer.tick(at(7, 30));
    const before = read(producer, at(7, 30))[0]?.entry.goalIdentity;
    await schedules.stop();

    expect(producer.readGoals(at(7, 30))).toEqual({ kind: 'unavailable' });
    expect(producer.tick(at(7, 30))).toBe(true);

    const restarted = h.createProducer(h.createSchedules());
    h.setNow(at(7, 40));
    restarted.tick(at(7, 40));
    expect(read(restarted, at(7, 40))[0]?.entry.goalIdentity).toEqual(before);
  });
});

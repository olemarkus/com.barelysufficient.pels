import { resolveDeviceCommitment } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { allocationContextFixture } from '../helpers/activePlanFixtures';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import {
  createActivePlanPersistence,
  createActivePlanStore,
  importLegacyActivePlans,
} from '../../lib/objectives/deferredObjectives/activePlanStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING } from '../../lib/utils/settingsKeys';
import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { MockSettings } from '../mocks/homey';

const HOUR_MS = 3_600_000;

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createActivePlanStore(db) };
};

/** The plans a recorder holds after a Flow card created a task on each device. */
const plansFor = (...deviceIds: string[]): DeferredObjectiveActivePlansV2 => {
  const recorder = new DeferredObjectiveActivePlanRecorder({ load: () => null, save: () => {} });
  for (const deviceId of deviceIds) {
    recorder.markPending({
      deviceId,
      deviceName: `Device ${deviceId}`,
      objectiveKind: 'temperature',
      targetValue: 65,
      deadlineAtMs: 6 * HOUR_MS,
      enforcement: 'soft',
    }, HOUR_MS);
  }
  return recorder.getActivePlansSnapshot();
};

const totalChanges = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

const bookedPlans = (): DeferredObjectiveActivePlansV2 => {
  const plans = plansFor('heater');
  const revision: DeferredObjectiveActivePlanRevisionV1 = {
    revision: 2, revisedAtMs: HOUR_MS, computedFromPricesUpTo: null, reason: 'flow_card',
    hours: [{ startsAtMs: HOUR_MS, endsAtMs: HOUR_MS * 1.25, coversFromMs: HOUR_MS + 300_000,
      plannedKWh: 0.5, plannedAdmissionPowerKw: 3 }],
    energyNeededKWh: 0.5, planStatus: 'on_track',
  };
  plans.plansByDeviceId.heater = {
    ...plans.plansByDeviceId.heater!, pending: false,
    original: revision, latest: { ...revision, revision: 3 }, history: [revision],
    commitment: { committedAtMs: HOUR_MS, hours: revision.hours },
  };
  return plans;
};

const legacyHourlyPlans = () => {
  const plan = bookedPlans().plansByDeviceId.heater!;
  const { endsAtMs: _endsAtMs, ...hour } = plan.latest!.hours[0]!;
  const revision = { ...plan.latest!, hours: [hour] };
  return { version: 1, plansByDeviceId: { heater: {
    ...plan, original: revision, latest: revision, history: [revision],
    commitment: { committedAtMs: HOUR_MS, hours: [hour] },
  } } };
};

describe('activePlanStore', () => {
  it('answers null while empty, and round-trips the plans one row per device', () => {
    const { db, store } = open();
    expect(store.read()).toBeNull();
    const plans = plansFor('a', 'b');
    store.write(plans);
    expect(createActivePlanStore(db).read()).toEqual(plans);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_active_plans').get() as { n: number };
    expect(rows.n).toBe(2);
  });

  it('writes only the device whose plan changed, and deletes a dropped one', () => {
    const { db, store } = open();
    const plans = plansFor('a', 'b');
    store.write(plans);
    const before = totalChanges(db);
    store.write({ ...plans, plansByDeviceId: { ...plans.plansByDeviceId } });
    expect(totalChanges(db)).toBe(before);
    store.write({ ...plans, plansByDeviceId: { a: plans.plansByDeviceId.a } });
    expect(totalChanges(db)).toBe(before + 1);
    expect(Object.keys(createActivePlanStore(db).read()?.plansByDeviceId ?? {})).toEqual(['a']);
  });

  it('quarantines a row the normaliser refuses or whose plan names another device', () => {
    const { db, store } = open();
    const plans = plansFor('a', 'b', 'c');
    store.write(plans);
    db.prepare('UPDATE deferred_objective_active_plans SET plan_json = ? WHERE device_id = ?').run('{"nope":1}', 'a');
    db.prepare('UPDATE deferred_objective_active_plans SET plan_json = ? WHERE device_id = ?')
      .run(JSON.stringify(plans.plansByDeviceId.b), 'c');
    expect(Object.keys(createActivePlanStore(db).read()?.plansByDeviceId ?? {})).toEqual(['b']);
  });

  it('hands a restarted recorder the plans the previous run saved', () => {
    const { db, store } = open();
    const first = new DeferredObjectiveActivePlanRecorder(createActivePlanPersistence(store));
    first.markPending({
      deviceId: 'heater', deviceName: 'Heater', objectiveKind: 'temperature',
      targetValue: 65, deadlineAtMs: 6 * HOUR_MS, enforcement: 'soft',
    }, HOUR_MS);
    expect(first.flushIfDirty()).toBe(true);

    const restarted = new DeferredObjectiveActivePlanRecorder(
      createActivePlanPersistence(createActivePlanStore(db)),
    );
    expect(restarted.getActivePlansSnapshot()).toEqual(first.getActivePlansSnapshot());
  });

  it('migrates a bare hourly SQL row across every saved revision and commitment', () => {
    const { db } = open();
    const legacy = legacyHourlyPlans().plansByDeviceId.heater;
    db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
      .run('heater', JSON.stringify(legacy));
    const snapshot = createActivePlanStore(db).read();
    expect(snapshot?.version).toBe(2);
    const plan = snapshot!.plansByDeviceId.heater!;
    for (const hours of [plan.original!.hours, plan.latest!.hours, plan.history![0]!.hours, plan.commitment!.hours]) {
      expect(hours[0]).toMatchObject({ startsAtMs: HOUR_MS, endsAtMs: HOUR_MS * 2,
        coversFromMs: HOUR_MS + 300_000, plannedKWh: 0.5, plannedAdmissionPowerKw: 3 });
    }
    expect(plan.latest?.revision).toBe(3);
  });

  it('persists versioned quarter bookings and preserves their exact spans after restart', () => {
    const { db, store } = open();
    const plans = bookedPlans();
    store.write(plans);
    expect(createActivePlanStore(db).read()).toEqual(plans);
    const row = db.prepare('SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?')
      .get('heater') as { plan_json: string };
    expect(JSON.parse(row.plan_json)).toEqual({ version: 2, plan: plans.plansByDeviceId.heater });
  });

  it('restores legacy context authority without changing committed spans or power', () => {
    const { db, store } = open();
    const recorded = bookedPlans().plansByDeviceId.heater!;
    const startMs = HOUR_MS + 300_000;
    const endMs = HOUR_MS * 1.25;
    const goal = 'temperature obligation';
    const context = allocationContextFixture(goal);
    const signature = JSON.stringify([JSON.stringify([['device', 1, goal]]), []]);
    const hours = [{ startsAtMs: startMs, endsAtMs: endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3 }];
    const reservationSegments = [{ startMs, endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3, sourceBucketId: 'quarter' }];
    const latest = { ...recorded.latest!, allocationContextSignature: signature, hours, reservationSegments };
    const archived = { ...latest, revision: 1, allocationContext: { kind: 'revision' } };
    const plan = {
      ...recorded, latest, original: archived, history: [archived], commitment: { committedAtMs: HOUR_MS, hours },
    };
    const authority = {
      version: 1, deviceId: 'heater', revision: latest.revision, revisedAtMs: latest.revisedAtMs,
      context: signature, goals: [goal], actions: [{ ...reservationSegments[0], stepId: 'high', sponsor: 0 }],
    };
    db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
      .run('heater', JSON.stringify({ version: 2, plan, authority }));

    const loaded = store.read()!;
    const restored = loaded.plansByDeviceId.heater!;
    const rung = { id: 'high', admissionPowerKw: 3, usefulPowerKw: 3 };
    expect(resolveDeviceCommitment(restored, [goal], context, [rung]).kind).toBe('accepted');
    expect(restored.latest).toMatchObject({ allocationContext: context, hours, reservationSegments });
    expect(restored.latest).not.toHaveProperty('allocationContextSignature');
    expect(restored.commitment?.hours).toEqual(hours);
    for (const prior of [restored.original, restored.history?.[0]]) {
      expect(prior).toMatchObject({ hours, reservationSegments });
      expect(prior).not.toHaveProperty('allocationContext');
      expect(prior).not.toHaveProperty('allocationContextSignature');
    }
    store.write(loaded);
    expect(createActivePlanStore(db).read()?.plansByDeviceId.heater?.authority?.actions)
      .toEqual(authority.actions);
  });

  it('quarantines a malformed current row without inventing an hourly end or accepting a future version', () => {
    const { db } = open();
    const legacy = legacyHourlyPlans().plansByDeviceId.heater;
    db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
      .run('heater', JSON.stringify({ version: 2, plan: legacy }));
    db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
      .run('future', JSON.stringify({ version: 999, plan: { ...legacy, deviceId: 'future' } }));
    expect(createActivePlanStore(db).read()).toBeNull();
    const rows = db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_active_plans').get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it('seeds zero plans when the store cannot be read, and carries on when it cannot be written', () => {
    const { store } = open();
    const failing = {
      read: () => { throw new Error('disk gone'); },
      write: () => { throw new Error('disk gone'); },
    };
    const recorder = new DeferredObjectiveActivePlanRecorder(createActivePlanPersistence(failing));
    expect(recorder.getActivePlansSnapshot().plansByDeviceId).toEqual({});
    recorder.markPending({
      deviceId: 'heater', deviceName: 'Heater', objectiveKind: 'temperature',
      targetValue: 65, deadlineAtMs: 6 * HOUR_MS, enforcement: 'soft',
    }, HOUR_MS);
    expect(recorder.flushIfDirty()).toBe(true);
    expect(recorder.getActivePlan('heater')).toBeDefined();
    expect(store.read()).toBeNull();
  });
});

describe('importLegacyActivePlans', () => {
  const rig = () => {
    const settings = new MockSettings();
    settings.set('boot_migrations_v2_unusable_stepped_config_repaired', true);
    return { settings, ...open() };
  };

  it('imports the legacy key once into an empty store and unsets it', () => {
    const { settings, db, store } = rig();
    const legacy = plansFor('a', 'b');
    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, legacy);
    importLegacyActivePlans(settings, store);
    expect(createActivePlanStore(db).read()).toEqual(legacy);
    expect(store.hasImportedLegacy()).toBe(true);
    expect(settings.getKeys()).not.toContain(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING);
  });

  it('imports a genuine v1 settings envelope as explicit hourly intervals', () => {
    const { settings, store } = rig();
    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, legacyHourlyPlans());
    importLegacyActivePlans(settings, store);
    expect(store.read()?.version).toBe(2);
    expect(store.read()?.plansByDeviceId.heater?.latest?.hours[0]?.endsAtMs).toBe(HOUR_MS * 2);
    expect(store.hasImportedLegacy()).toBe(true);
    expect(settings.getKeys()).not.toContain(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING);
  });

  it('takes a deferred blob under the plans the recorder wrote since, which win for their device', () => {
    const { settings, store } = rig();
    const legacy = plansFor('a', 'b');
    const newerA = { ...legacy.plansByDeviceId.a, deadlineAtMs: legacy.plansByDeviceId.a.deadlineAtMs + HOUR_MS };
    store.write({ version: legacy.version, plansByDeviceId: { a: newerA } });
    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, legacy);
    importLegacyActivePlans(settings, store);
    expect(store.read()?.plansByDeviceId).toEqual({ a: newerA, b: legacy.plansByDeviceId.b });
    expect(store.hasImportedLegacy()).toBe(true);
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toBeNull();
  });

  it('leaves the key for the next boot on an unreadable read or a value that is not a plans envelope', () => {
    const { settings, store } = rig();
    const legacy = plansFor('a');
    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, legacy);
    const originalGet = settings.get.bind(settings);
    const get = vi.spyOn(settings, 'get').mockImplementation((key) => {
      if (key === DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING) throw new Error('sdk unavailable');
      return originalGet(key);
    });
    importLegacyActivePlans(settings, store);
    get.mockImplementation((key) => (key === DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING ? undefined : originalGet(key)));
    importLegacyActivePlans(settings, store);
    get.mockRestore();
    expect(store.read()).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toEqual(legacy);

    const keys = vi.spyOn(settings, 'getKeys').mockReturnValue([]);
    importLegacyActivePlans(settings, store);
    keys.mockRestore();
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toEqual(legacy);

    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, { version: 999, plansByDeviceId: {} });
    importLegacyActivePlans(settings, store);
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toEqual({ version: 999, plansByDeviceId: {} });

    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, legacy);
    importLegacyActivePlans(settings, store);
    expect(store.read()).toEqual(legacy);
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toBeNull();
  });

  it('retires the key of an import whose unset threw without importing it again', () => {
    const { settings, store } = rig();
    settings.set(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING, plansFor('a'));
    const unset = vi.spyOn(settings, 'unset').mockImplementationOnce(() => { throw new Error('sdk unavailable'); });
    importLegacyActivePlans(settings, store);
    unset.mockRestore();
    // The recorder dropped the task since; the blob must not bring it back.
    store.write({ version: 2, plansByDeviceId: {} });
    importLegacyActivePlans(settings, store);
    expect(store.read()).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_ACTIVE_PLANS_SETTING)).toBeNull();
  });
});

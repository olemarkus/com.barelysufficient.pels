import {
  actionHours, bindDeviceAuthority, planningGoalKey, resolveDeviceCommitment, sameDeviceAllocation,
  type DeviceAction, type DeviceAllocation,
} from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import {
  withTaskAllocationContexts, type OrderedDeferredObjective,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { taskCapacityContext } from '../../lib/objectives/deferredObjectives/taskCapacityContext';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import {
  planGroupedDeviceGoals, type GroupedPlanningGoal,
} from '../../lib/objectives/deferredObjectives/groupedDevicePlanning';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { partialDouble } from '../helpers/partialDouble';
import { allocationContextFixture } from '../helpers/activePlanFixtures';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import {
  createActivePlanPersistence,
  createActivePlanStore,
} from '../../lib/objectives/deferredObjectives/activePlanStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';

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

const water: StoredObjectiveEntry = {
  kind: 'temperature', enabled: true, enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs: 6 * HOUR_MS,
  goalIdentity: { version: 1, id: 'water', revision: 2, startsAtMs: HOUR_MS },
};

type StoredAction = DeviceAction & Record<string, unknown>;

/** A stored row: the plan, its revision's hours, and the authority's exact actions. */
const insertAuthorityRow = (
  db: ReturnType<typeof open>['db'], goals: readonly string[], actions: readonly StoredAction[],
  { context = allocationContextFixture(goals.join('|')), optimality }: Partial<DeviceAllocation> = {},
) => {
  const recorded = bookedPlans().plansByDeviceId.heater!;
  const hours = actionHours({ context, goals, actions });
  const latest = { ...recorded.latest!, allocationContext: context, hours };
  const archived = { ...latest, revision: 1 };
  const plan = {
    ...recorded, latest, original: archived, history: [archived], commitment: { committedAtMs: HOUR_MS, hours },
  };
  const authority = {
    version: 1, deviceId: 'heater', revision: latest.revision, revisedAtMs: latest.revisedAtMs,
    context, goals, actions, ...(optimality ? { optimality } : {}),
  };
  db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
    .run('heater', JSON.stringify({ version: 2, plan, authority }));
  return { authority, context };
};

const legacyHourlyPlans = () => {
  const plan = bookedPlans().plansByDeviceId.heater!;
  const { endsAtMs: _endsAtMs, ...hour } = plan.latest!.hours[0]!;
  const revision = { ...plan.latest!, hours: [hour] };
  return { version: 2, plansByDeviceId: { heater: {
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

  it('persists versioned quarter bookings and preserves their exact spans after restart', () => {
    const { db, store } = open();
    const plans = bookedPlans();
    store.write(plans);
    expect(createActivePlanStore(db).read()).toEqual(plans);
    const row = db.prepare('SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?')
      .get('heater') as { plan_json: string };
    expect(JSON.parse(row.plan_json)).toEqual({ version: 2, plan: plans.plansByDeviceId.heater });
  });

  it('loads a revision saved with a string context signature without a context, so it waits for its replan', () => {
    const { db, store } = open();
    const recorded = bookedPlans().plansByDeviceId.heater!;
    const startMs = HOUR_MS + 300_000;
    const endMs = HOUR_MS * 1.25;
    const goal = 'temperature obligation';
    const signature = JSON.stringify([JSON.stringify([['device', 1, goal]]), []]);
    const hours = [{ startsAtMs: startMs, endsAtMs: endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3 }];
    const reservationSegments = [{ startMs, endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3, sourceBucketId: 'quarter' }];
    const latest = { ...recorded.latest!, allocationContextSignature: signature, hours, reservationSegments };
    const archived = { ...latest, revision: 1, allocationContextSignature: '' };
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
    expect(restored.authority).toBeUndefined();
    expect(resolveDeviceCommitment(restored, [goal], allocationContextFixture(goal), [rung]).kind).toBe('waiting');
    expect(restored.commitment?.hours).toEqual(hours);
    for (const revision of [restored.latest, restored.original, restored.history?.[0]]) {
      expect(revision).toMatchObject({ hours });
      expect(revision).not.toHaveProperty('reservationSegments');
      expect(revision).not.toHaveProperty('allocationContext');
      expect(revision).not.toHaveProperty('allocationContextSignature');
    }
    store.write(loaded);
    expect(createActivePlanStore(db).read()?.plansByDeviceId.heater).toEqual(restored);
  });

  it('loads a row saved with reservation segments beside its authority, keeping the authority', () => {
    const { db, store } = open();
    const recorded = bookedPlans().plansByDeviceId.heater!;
    const goal = planningGoalKey(water);
    const context = allocationContextFixture(goal);
    const midMs = HOUR_MS * 1.25;
    const endMs = HOUR_MS * 1.5;
    const hours = [
      { startsAtMs: HOUR_MS, endsAtMs: midMs, plannedKWh: 0 },
      { startsAtMs: midMs, endsAtMs: endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3 },
    ];
    const actions = [
      { sourceBucketId: 'quarter-1', startMs: HOUR_MS, endMs: midMs, plannedKWh: 0, plannedAdmissionPowerKw: 0 },
      {
        sourceBucketId: 'quarter-2', startMs: midMs, endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3,
        stepId: 'high', sponsor: 0,
      },
    ];
    const reservationSegments = [
      { startMs: midMs, endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 3, sourceBucketId: 'quarter-2' },
    ];
    const latest = { ...recorded.latest!, allocationContext: context, hours, reservationSegments };
    const archived = { ...latest, revision: 1 };
    const plan = {
      ...recorded, latest, original: archived, history: [archived], commitment: { committedAtMs: HOUR_MS, hours },
    };
    const authority = {
      version: 1, deviceId: 'heater', revision: latest.revision, revisedAtMs: latest.revisedAtMs,
      context, goals: [goal], actions,
    };
    db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
      .run('heater', JSON.stringify({ version: 2, plan, authority }));

    const restored = store.read()!.plansByDeviceId.heater!;
    const rung = { id: 'high', admissionPowerKw: 3, usefulPowerKw: 3 };
    expect(restored.authority).toEqual(authority);
    expect(resolveDeviceCommitment(restored, [goal], context, [rung]).kind).toBe('accepted');
    for (const revision of [restored.latest, restored.original, restored.history?.[0]]) {
      expect(revision).toMatchObject({ hours });
      expect(revision).not.toHaveProperty('reservationSegments');
    }
  });

  describe('a single goal saved with its planner key, for each kind', () => {
    const hold = (startMs: number, endMs: number): StoredAction => ({
      sourceBucketId: `quarter-${startMs}`, startMs, endMs, plannedKWh: 0, plannedAdmissionPowerKw: 0,
    });
    const run = (startMs: number, endMs: number, extra: Partial<DeviceAction> = {}): StoredAction => ({
      sourceBucketId: `quarter-${startMs}`, startMs, endMs, plannedKWh: 0.5, plannedAdmissionPowerKw: 2,
      stepId: 'high', sponsor: 0, ...extra,
    });
    const rung = { id: 'high', admissionPowerKw: 2, usefulPowerKw: 2 };
    const goals: Array<[string, StoredObjectiveEntry, StoredAction[]]> = [
      ['temperature', { ...water, rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'at_risk' } }, [
        hold(HOUR_MS, HOUR_MS * 1.25), run(HOUR_MS * 1.25, HOUR_MS * 1.5),
      ]],
      ['EV', {
        kind: 'ev_soc', enabled: true, enforcement: 'hard', targetPercent: 80, departureMode: 'latest',
        deadlineAtMs: 6 * HOUR_MS, goalIdentity: { version: 1, id: 'car', revision: 1, startsAtMs: HOUR_MS / 2 },
      }, [run(HOUR_MS, HOUR_MS * 1.25, { keepCharging: true }), run(HOUR_MS * 1.25, HOUR_MS * 1.5)]],
      ['energy without identity', {
        kind: 'energy', enabled: true, enforcement: 'soft', targetEnergyKWh: 5, deadlineAtMs: 6 * HOUR_MS,
      }, [run(HOUR_MS, HOUR_MS * 1.25), hold(HOUR_MS * 1.25, HOUR_MS * 1.5)]],
    ];

    it.each(goals)('loads a %s goal with an accepted commitment', (_kind, goal, actions) => {
      const { db, store } = open();
      const key = planningGoalKey(goal);
      const { authority, context } = insertAuthorityRow(db, [key], actions);
      const restored = store.read()!.plansByDeviceId.heater!;
      expect(restored.authority).toEqual(authority);
      expect(resolveDeviceCommitment(restored, [key], context, [rung]).kind).toBe('accepted');
    });

    it('loads an energy action without a sponsor, which uses no grant', () => {
      const { db, store } = open();
      const key = planningGoalKey(water);
      const { authority, context } = insertAuthorityRow(db, [key], [run(HOUR_MS, HOUR_MS * 1.25, { sponsor: undefined })]);
      const restored = store.read()!.plansByDeviceId.heater!;
      expect(restored.authority).toEqual(authority);
      expect(restored.authority?.actions[0]).not.toHaveProperty('sponsor');
      expect(resolveDeviceCommitment(restored, [key], context, [rung]).kind).toBe('accepted');
    });

    it.each([
      ['a sponsor outside the goals', [run(HOUR_MS, HOUR_MS * 1.25, { sponsor: 1 })]],
      ['a sponsor on a 0 kWh action', [{ ...hold(HOUR_MS, HOUR_MS * 1.25), sponsor: 0 }]],
      ['an action before the goal opens', [run(HOUR_MS / 2, HOUR_MS)]],
      ['a target the goal does not have', [run(HOUR_MS, HOUR_MS * 1.25, {
        target: { kind: 'temperature', targetC: 60 },
      })]],
    ])('withholds the authority of a row with %s', (_damage, actions) => {
      const { db, store } = open();
      insertAuthorityRow(db, [planningGoalKey(water)], actions);
      expect(store.read()!.plansByDeviceId.heater!.authority).toBeUndefined();
    });
  });

  describe('a shared device saved with each action\'s grants', () => {
    const noGrants = { budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false };
    const exempt = { ...noGrants, budgetExempt: true };
    const rung = { id: 'heat', usefulPowerKw: 8, admissionPowerKw: 8 };
    const goal = (id: string, targetTemperatureC: number, need: number): GroupedPlanningGoal => {
      const user = id === 'user';
      return {
        task: partialDouble<GroupedPlanningGoal['task']>({
          deviceId: 'heater', priority: 1, chargingContinuity: { kind: 'off' }, continuousHeating: 'off',
          higherRankedLoadAccountedFor: true, lowerRankedPowerKw: 0, rescuePermissions: user ? exempt : noGrants,
          objective: {
            kind: 'temperature', enabled: true, enforcement: 'soft', targetTemperatureC, deadlineAtMs: 2 * HOUR_MS,
            goalIdentity: { version: 1, id, revision: 3, startsAtMs: HOUR_MS },
            ...(user ? { rescue: { exemptFromBudget: 'always' as const } } : {}),
          },
        }),
        profileEnergy: partialDouble<GroupedPlanningGoal['profileEnergy']>({
          reasonCode: null, energyNeededKWh: need, energyExpectedKWh: need,
        }),
        direction: 'increasing',
      };
    };
    const planned = () => {
      const result = planGroupedDeviceGoals({
        context: allocationContextFixture('shared'), goals: [goal('user', 22, 6), goal('prepare', 24, 8)],
        steps: [rung],
        horizonInputs: {
          nowMs: HOUR_MS, priceOptimizationEnabled: true,
          priceHorizon: [{ startMs: HOUR_MS, endMs: 2 * HOUR_MS, price: 2, moneyPrice: 2 }],
          budgetOverlays: [{ startMs: HOUR_MS, backgroundKWh: 0, grossBackgroundKWh: 0, controlledShareKWh: 2 }],
          powerLimits: capacityOnlyPowerLimits(10), hasSolarProduction: false,
          higherPriorityReservations: [], higherPriorityUnbookedPowerKw: 0,
        },
      });
      if (result.kind !== 'allocated') throw new Error(JSON.stringify(result));
      return result.allocation;
    };
    // Each action's grants written last: the sponsor's, or none.
    const savedWithGrants = (actions: readonly DeviceAction[], sponsored = exempt): StoredAction[] => actions.map(
      (action) => ({ ...action, permissions: action.sponsor === undefined ? noGrants : sponsored }),
    );

    it('loads every action without its saved grants, as the planner writes it, with no write back', () => {
      const allocation = planned();
      expect(allocation.actions.map(({ sponsor }) => sponsor)).toEqual([1, undefined]);
      const { db, store } = open();
      insertAuthorityRow(db, allocation.goals, savedWithGrants(allocation.actions), allocation);
      const before = totalChanges(db);
      const loaded = store.read()!;
      const restored = loaded.plansByDeviceId.heater!;
      expect(restored.authority?.actions).toEqual(allocation.actions);
      expect(restored.authority?.actions.some((action) => 'permissions' in action)).toBe(false);
      expect(resolveDeviceCommitment(restored, allocation.goals, allocation.context, [rung]).kind).toBe('accepted');
      expect(sameDeviceAllocation(restored.authority, allocation)).toBe(true);
      store.write(loaded);
      expect(totalChanges(db)).toBe(before);
    });

    it('withholds the authority when a saved grant set is not its sponsor\'s', () => {
      const allocation = planned();
      const { db, store } = open();
      insertAuthorityRow(db, allocation.goals, savedWithGrants(allocation.actions, noGrants), allocation);
      expect(store.read()!.plansByDeviceId.heater!.authority).toBeUndefined();
    });
  });

  describe('rows saved before every allocation context named each device\'s goals', () => {
    const limits = capacityOnlyPowerLimits(10);
    const rung = { id: 'high', admissionPowerKw: 3, usefulPowerKw: 3 };
    const tank: StoredObjectiveEntry = {
      ...water, targetTemperatureC: 70, goalIdentity: { version: 1, id: 'tank', revision: 1, startsAtMs: HOUR_MS },
    };
    const action = (deviceId: string): StoredAction => ({
      sourceBucketId: `${deviceId}-quarter`, startMs: HOUR_MS, endMs: HOUR_MS * 1.25, plannedKWh: 0.5,
      plannedAdmissionPowerKw: 3, stepId: 'high', sponsor: 0,
    });
    const tankSignature = buildObjectiveSignatureForEntry(tank, 'unknown');
    // The roster entries as the previous release wrote them: a device with one goal held `groupedGoalKeys: null`.
    const legacyEntry = (
      deviceId: string, priority: number, goal: StoredObjectiveEntry, groupedGoalKeys: string[] | null = null,
    ) => ({
      deviceId, priority, objectiveSignature: buildObjectiveSignatureForEntry(goal, 'unknown'), groupedGoalKeys,
      usableEvBatteryKWh: null,
    });
    const legacyTankContext = {
      kind: 'revision', operating: null, capacity: taskCapacityContext(limits), higherClaims: [],
      roster: [legacyEntry('tank', 1, tank)],
    };
    const legacyHeaterContext = {
      ...legacyTankContext, higherClaims: [['tank', tankSignature, 3, HOUR_MS]],
      roster: [legacyEntry('tank', 1, tank), legacyEntry('heater', 2, water)],
    };
    const insertLegacyRow = (
      db: ReturnType<typeof open>['db'], deviceId: string, goal: StoredObjectiveEntry, context: unknown,
    ) => {
      const recorded = bookedPlans().plansByDeviceId.heater!;
      const actions = [action(deviceId)];
      const hours = actionHours({ context: allocationContextFixture(deviceId), goals: [], actions });
      const latest = { ...recorded.latest!, allocationContext: context, hours };
      const archived = { ...latest, revision: 1 };
      const plan = {
        ...recorded, deviceId, objectiveSignature: deviceId === 'tank' ? tankSignature : recorded.objectiveSignature,
        latest, original: archived, history: [archived], commitment: { committedAtMs: HOUR_MS, hours },
      };
      const authority = {
        version: 1, deviceId, revision: latest.revision, revisedAtMs: latest.revisedAtMs,
        context, goals: [planningGoalKey(goal)], actions,
      };
      db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
        .run(deviceId, JSON.stringify({ version: 2, plan, authority }));
      return authority;
    };
    const ordered = (): OrderedDeferredObjective[] => [
      {
        deviceId: 'tank', objective: tank, goals: [tank], priority: 1, reservationEligible: true,
        higherRankedDeviceIds: [], lowerRankedDeviceIds: ['heater'],
      },
      {
        deviceId: 'heater', objective: water, goals: [water], priority: 2, reservationEligible: true,
        higherRankedDeviceIds: ['tank'], lowerRankedDeviceIds: [],
      },
    ];

    it('loads single goals with their keys from each device\'s row and serves them as before', () => {
      const { db, store } = open();
      const tankAuthority = insertLegacyRow(db, 'tank', tank, legacyTankContext);
      const heaterAuthority = insertLegacyRow(db, 'heater', water, legacyHeaterContext);
      const loaded = store.read()!;
      const live = withTaskAllocationContexts(ordered(), loaded, 0, undefined, limits);
      for (const [index, saved] of [tankAuthority, heaterAuthority].entries()) {
        const { allocationContext: context } = live[index]!;
        const restored = loaded.plansByDeviceId[saved.deviceId]!;
        expect(restored.authority).toEqual({ ...saved, context });
        expect(restored.latest?.allocationContext).toEqual(context);
        expect(resolveDeviceCommitment(restored, saved.goals, context, [rung])).toMatchObject({
          kind: 'accepted', authority: { actions: saved.actions },
        });
        expect(live[index]!.commitment.kind).toBe('accepted');
      }
      // An unchanged row is not rewritten; the next change writes it in the new shape.
      const heater = loaded.plansByDeviceId.heater!;
      store.write({ ...loaded, plansByDeviceId: { ...loaded.plansByDeviceId, heater: { ...heater, deviceName: 'Hall' } } });
      const row = db.prepare('SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?')
        .get('heater') as { plan_json: string };
      expect(JSON.parse(row.plan_json).authority.context.roster).toEqual([
        expect.objectContaining({ deviceId: 'tank', goalKeys: [planningGoalKey(tank)] }),
        expect.objectContaining({ deviceId: 'heater', goalKeys: [planningGoalKey(water)] }),
      ]);
      expect(row.plan_json).not.toContain('groupedGoalKeys');
    });

    it('keeps only the capacity policy of a context naming a device without a saved row, so it replans', () => {
      const { db, store } = open();
      insertLegacyRow(db, 'heater', water, legacyHeaterContext);
      const restored = store.read()!.plansByDeviceId.heater!;
      expect(restored.authority).toBeUndefined();
      expect(restored.latest?.allocationContext).toEqual({ kind: 'reviewed', capacity: taskCapacityContext(limits) });
      expect(restored.commitment?.hours).toHaveLength(1);
    });

    it('loads a shared device with the goal keys it saved', () => {
      const shared = [planningGoalKey(tank), planningGoalKey(water)];
      const target = { kind: 'temperature' as const, targetC: 70 };
      const context = { ...legacyTankContext, roster: [legacyEntry('tank', 1, tank, shared)] };
      const { db, store } = open();
      const recorded = bookedPlans().plansByDeviceId.heater!;
      const actions = [{ ...action('tank'), target }];
      const hours = actionHours({ context: allocationContextFixture('tank'), goals: shared, actions });
      const latest = { ...recorded.latest!, allocationContext: context, hours };
      const plan = { ...recorded, deviceId: 'tank', objectiveSignature: tankSignature, latest, original: latest,
        history: [], commitment: { committedAtMs: HOUR_MS, hours } };
      const authority = {
        version: 1, deviceId: 'tank', revision: latest.revision, revisedAtMs: latest.revisedAtMs,
        context, goals: shared, actions, optimality: 'exact', preparationProjections: [],
      };
      db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)')
        .run('tank', JSON.stringify({ version: 2, plan, authority }));
      const loaded = store.read()!;
      const [live] = withTaskAllocationContexts([{
        deviceId: 'tank', objective: tank, goals: [tank, water], priority: 1, reservationEligible: true,
        higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
      }], loaded, 0, undefined, limits);
      expect(loaded.plansByDeviceId.tank!.authority).toEqual({ ...authority, context: live!.allocationContext });
      expect(live!.commitment).toMatchObject({ kind: 'accepted', authority: { goals: shared, actions } });
    });

    it('writes a new single-goal row with its goal key', () => {
      const { db, store } = open();
      const [task] = withTaskAllocationContexts(ordered().slice(0, 1), { version: 2, plansByDeviceId: {} },
        0, undefined, limits);
      const plans = bookedPlans();
      const recorded = plans.plansByDeviceId.heater!;
      const allocation = { context: task!.allocationContext, goals: [planningGoalKey(tank)], actions: [action('tank')] };
      const latest = { ...recorded.latest!, allocationContext: allocation.context, hours: actionHours(allocation) };
      store.write({ version: 2, plansByDeviceId: { tank: {
        ...recorded, deviceId: 'tank', latest, authority: bindDeviceAuthority('tank', latest, allocation),
      } } });
      const row = db.prepare('SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?')
        .get('tank') as { plan_json: string };
      expect(JSON.parse(row.plan_json).authority.context.roster).toEqual([
        expect.objectContaining({ deviceId: 'tank', goalKeys: [planningGoalKey(tank)] }),
      ]);
    });
  });

  it('quarantines a row without interval ends, a bare unversioned plan, and a future version', () => {
    const { db } = open();
    const legacy = legacyHourlyPlans().plansByDeviceId.heater;
    const insert = db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)');
    insert.run('heater', JSON.stringify({ version: 2, plan: legacy }));
    insert.run('bare', JSON.stringify({ ...bookedPlans().plansByDeviceId.heater, deviceId: 'bare' }));
    insert.run('future', JSON.stringify({ version: 999, plan: { ...legacy, deviceId: 'future' } }));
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

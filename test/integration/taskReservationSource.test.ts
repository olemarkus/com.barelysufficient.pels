import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { describe, expect, it, vi } from 'vitest';
import type {
  DeferredObjectiveActivePlansV2, DeferredObjectiveActivePlanV1, DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveRoster, DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveDeviceInput, ObjectiveDeviceSource } from '../../lib/objectives/types';
import { ObjectiveTaskReservationSource } from '../../lib/objectives/deferredObjectives/taskReservationSource';
import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import { reservationPowerKW } from '../../lib/battery/batteryTaskReservations';
import { reservationEnergy } from '../../lib/loadForecast/taskBookings';
import { createContinuousBatteryPlanSource } from '../../lib/battery/continuousBatteryHorizon';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { BatteryControlOwner } from '../../lib/ports/batteryControlOwner';
import { createAppContextMock } from '../helpers/appContextTestHelpers';
import { withDeviceConfiguration } from '../utils/planTestUtils';
import { decoratedSnapshotFixture } from '../utils/deviceSnapshotFixture';
import { toPlanDevice } from '../../setup/appInit/toPlanDevice';
import { partialDouble } from '../helpers/partialDouble';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import {
  planningGoalKey, bindDeviceAuthority, type RecordedDevicePlan,
} from '../../lib/objectives/deferredObjectives/deviceCommitment';
import {
  orderDeferredObjectives, readCommittedTaskReservations, withTaskAllocationContexts,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { userGoalRoster } from '../../lib/objectives/deferredObjectives/deviceGoals';
import type { ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';
import { taskPlanningPowerLimits } from '../../lib/objectives/deferredObjectives/taskCapacityContext';
import { noDeliveredEnergy, noDeviceExclusion, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';

const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-11-07T11:00:00Z');
const START = NOW + HOUR_MS;
const END = START + HOUR_MS;
const objective: DeferredObjectiveSettingsEntry = {
  enabled: true, kind: 'energy', targetEnergyKWh: 0.56, enforcement: 'soft', deadlineAtMs: END,
};
type ReservationDevice = ObjectiveDeviceInput & ObjectiveDeviceSource;
const device: ReservationDevice = {
  id: 'heater', name: 'Heater', deviceType: 'onoff', isEvCharger: false,
  currentDrawKw: 0, expectedPowerKw: 3, control: { managed: true, commandAuthority: true },
  expectedPowerSource: 'manual', energyIdleCapable: false,
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: 3000 }] },
};
const limits = { limitKw: 5, marginKw: 0, periodMinutes: 60 as const, capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' as const } };
const booking = { startsAtMs: START, endsAtMs: END, plannedKWh: 0.56, plannedAdmissionPowerKw: 3 };
// The allocator's ledger for the revision's bookings, as the recorder binds it.
const booked = (record: DeferredObjectiveActivePlanV1, entry: DeferredObjectiveSettingsEntry = objective): RecordedDevicePlan => {
  const latest = record.latest!;
  const context = latest.allocationContext;
  if (context?.kind !== 'revision') return record;
  const actions = latest.hours.map((hour, index) => ({
    sourceBucketId: `price-${index + 1}`, startMs: hour.startsAtMs, endMs: hour.endsAtMs, plannedKWh: hour.plannedKWh,
    plannedAdmissionPowerKw: hour.plannedKWh > 0 ? hour.plannedAdmissionPowerKw ?? 0 : 0,
    ...(hour.plannedKWh > 0 ? { stepId: 'on', sponsor: 0 } : {}),
  }));
  const authority = bindDeviceAuthority(record.deviceId, latest, { context, goals: [planningGoalKey(entry)], actions });
  return { ...record, authority };
};
const plan = (
  latest: Partial<DeferredObjectiveActivePlanRevisionV1> = {}, entry: DeferredObjectiveSettingsEntry = objective,
  planDevice: ReservationDevice = device,
): DeferredObjectiveActivePlanV1 => booked(
  partialDouble<DeferredObjectiveActivePlanV1>({
    deviceId: device.id, objectiveKind: entry.kind, deadlineAtMs: END, pending: false,
    objectiveSignature: buildObjectiveSignatureForEntry(entry, 'increasing'),
    commitment: { committedAtMs: NOW, hours: [booking] }, liveCompletion: { kind: 'unmet', status: 'on_track' },
    latest: partialDouble<DeferredObjectiveActivePlanRevisionV1>({
      revision: 1, revisedAtMs: NOW,
      allocationContext: withTaskAllocationContexts([{
        deviceId: device.id, objective: entry, goals: [entry], device: planDevice, priority: 1, reservationEligible: true,
        higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
      }], { version: 2, plansByDeviceId: {} }, 0, undefined, limits)[0]!.allocationContext,
      hours: [booking],
      ...latest,
    }),
  }),
  entry,
);
const roster = (entry: DeferredObjectiveSettingsEntry = objective): DeferredObjectiveRoster => ({ objectivesByDeviceId: { heater: entry } });
const active = (task = plan()): DeferredObjectiveActivePlansV2 => ({ version: 2, plansByDeviceId: { heater: task } });
const reservationReaders = (tasks: DeferredObjectiveActivePlansV2, devices: ObjectiveDeviceInput[] = [device]) => ({
  ...taskSourceDefaults,
  state: { allocationRoster: reservationRoster() },
  readTrustedObjectiveSettings: () => roster(),
  getChargingPhaseEnvelopes: () => new Map(), getDeferredObjectiveActivePlans: () => tasks,
  getCapacitySettings: () => limits, getThermalDirection: () => 'heating' as const,
  getPowerTracker: () => ({}), evSmartTaskSettings: () => undefined,
  getDeliveredEnergyKWh: noDeliveredEnergy, hasObservedTask: () => false, getStallClassification: noStallEvidence,
  getPriceOptimizationEnabled: () => true,
  resolveDeviceExclusion: noDeviceExclusion,
  getPrioritiesForDevices: createFixturePriorityQuery(devices.map(({ id }, index) => ({ id, priority: index + 1 }))),
});
const reservationRoster = () => new TaskAllocationRoster(() => new Date(NOW));
const source = (
  tasks = active(),
  settings: DeferredObjectiveRoster | undefined = roster(),
  devices: ReservationDevice[] = [device],
) => new ObjectiveTaskReservationSource(
  { ...reservationReaders(tasks, devices), readTrustedObjectiveSettings: () => settings },
  () => devices, (input) => input,
);
const ids = new Set(['heater']);

const withPlanningContexts = (
  tasks: DeferredObjectiveActivePlansV2, settings: DeferredObjectiveRoster, devices: ObjectiveDeviceInput[],
): DeferredObjectiveActivePlansV2 => {
  const readers = reservationReaders(tasks, devices);
  const ordered = orderDeferredObjectives(userGoalRoster(settings), new Map(devices.map((entry) => [entry.id, entry])),
    () => false, reservationRoster().read(NOW), tasks, readers.getPrioritiesForDevices);
  return { ...tasks, plansByDeviceId: Object.fromEntries(ordered.map((entry, index) => {
    const record = tasks.plansByDeviceId[entry.deviceId];
    if (!record?.latest) throw new Error('Expected a committed fixture');
    return [entry.deviceId, booked({ ...record, latest: {
      ...record.latest, allocationContext:
        withTaskAllocationContexts(ordered.slice(0, index + 1), tasks, 0, undefined, limits)[index]!.allocationContext,
    } })];
  })) };
};

describe('objective-owned battery task reservations', () => {
  it('projects task devices without re-entering the battery plan or the home plan builder', () => {
    const readBattery = vi.fn(() => { throw new Error('Battery planning must not recurse'); });
    const ctx = createAppContextMock({ readContinuousBatteryPlan: readBattery });
    const snapshot = (id: string) => withDeviceConfiguration(decoratedSnapshotFixture({
      id, name: id, available: true, expectedPowerKw: 3, expectedPowerSource: 'default', targets: [],
      binaryControl: { on: false }, measuredPowerKw: 0,
    }));
    const input = new ObjectiveTaskReservationSource(reservationReaders(active()),
      () => [snapshot('battery'), snapshot('heater')], entry => toPlanDevice(ctx, entry));
    expect(input.read(NOW, ids).kind).toBe('ready');
    expect(readBattery).not.toHaveBeenCalled();
  });
  it('keeps economic booking energy separate from a future physical draw window', () => {
    const read = source().read(NOW, ids);
    if (read.kind !== 'ready') throw new Error('Expected reservations');
    expect(read.energy).toEqual([{ deviceId: 'heater', startMs: START, endMs: END, plannedKWh: 0.56 }]);
    expect(read.admission).toHaveLength(1);
    expect(read.admission[0].endMs).toBeCloseTo(START + 0.56 / 3 * HOUR_MS, 4);
    expect(reservationPowerKW(read.admission, START + HOUR_MS / 2, END)).toBe(0);
    expect(reservationEnergy(read.energy, START, END)).toBeCloseTo(0.56);
  });

  it('reserves each committed action with energy under its source bucket, for energy and admission', () => {
    const tasks = active(plan({ hours: [{ startsAtMs: NOW, endsAtMs: START, plannedKWh: 0 }, booking] }));
    const ordered = orderDeferredObjectives(userGoalRoster(roster()), new Map([[device.id, device]]),
      () => false, reservationRoster().read(NOW), tasks, createFixturePriorityQuery([{ id: device.id, priority: 1 }]));
    const [task] = withTaskAllocationContexts(ordered, tasks, 0, undefined, limits);
    if (task?.commitment.kind !== 'accepted') throw new Error('Expected an accepted commitment');
    const reservation = {
      deviceId: device.id, topologyKey: 'price-2', startsAtMs: START, plannedKWh: 0.56, admissionPowerKw: 3,
      exemptFromBudget: true,
    };
    expect(readCommittedTaskReservations(task, task.commitment, NOW, true)).toEqual({
      bookings: [{ ...reservation, energySegments: [{ startMs: START, endMs: END, plannedKWh: 0.56 }] }],
      admission: [{ ...reservation, energySegments: [{
        startMs: START, endMs: expect.closeTo(START + 0.56 / 3 * HOUR_MS, 4), plannedKWh: 0.56,
      }] }],
    });
  });

  it('slides started admission from now without squeezing its full energy into the remaining period', () => {
    const nowMs = END - HOUR_MS / 6;
    const read = source().read(nowMs, ids);
    if (read.kind !== 'ready') throw new Error('Expected reservations');
    expect(read.admission).toEqual([{ startMs: nowMs, endMs: END, admissionPowerKw: 3 }]);
    expect(reservationEnergy(read.energy, nowMs, END)).toBeCloseTo(0.56 / 6);
  });

  it('uses useful delivery for duration and rejects an incompatible admission rung', () => {
    const calibrated = { ...device, stepPowerCalibration: { on: 1.5 } };
    const task = plan({ hours: [{ ...booking, plannedAdmissionPowerKw: 7 }] });
    expect(source(active(task), roster(), [calibrated]).read(NOW, ids)).toEqual({ kind: 'waiting' });
    const read = source(active(), roster(), [calibrated]).read(NOW, ids);
    if (read.kind !== 'ready') throw new Error('Expected reservations');
    expect(read.admission[0].admissionPowerKw).toBe(3);
    expect(read.admission[0].endMs).toBeCloseTo(START + 0.56 / 1.5 * HOUR_MS, 4);
  });

  it.each(['pending', 'signature', 'commitment', 'kind', 'deadline'] as const)('waits for an incoherent %s commitment', (reason) => {
    const overrides = {
      pending: { pending: true }, signature: { objectiveSignature: 'old' }, commitment: { commitment: undefined },
      kind: { objectiveKind: 'ev_soc' as const }, deadline: { deadlineAtMs: END + HOUR_MS },
    };
    expect(source(active({ ...plan(), ...overrides[reason] })).read(NOW, ids)).toEqual({ kind: 'waiting' });
  });

  it('waits for a new obligation even when an older persisted task was satisfied', () => {
    const stale = { ...plan(), objectiveSignature: 'older obligation', liveCompletion: { kind: 'satisfied' as const } };
    expect(source(active(stale)).read(NOW, ids)).toEqual({ kind: 'waiting' });
  });

  it('waits for a legacy commitment to receive its coordinated planning context', () => {
    expect(source(active(plan({ allocationContext: undefined }))).read(NOW, ids))
      .toEqual({ kind: 'waiting' });
  });

  it('rejects reservations from a changed or deselected tariff until their next planning turn', () => {
    const selected: ScheduledPowerLimits = {
      ...limits,
      tariffSchedule: { fingerprint: 'initial-static', at: () => 5, transitions: () => [] },
    };
    const ordered = orderDeferredObjectives(userGoalRoster(roster()), new Map([[device.id, device]]),
      () => false, new TaskAllocationRoster(() => new Date(NOW)).read(NOW),
      active(), createFixturePriorityQuery([{ id: device.id, priority: 1 }]));
    const signed = withTaskAllocationContexts(ordered, active(), 0, undefined, selected)[0];
    if (!signed) throw new Error('Expected task context');
    const plans = active(plan({ allocationContext: signed.allocationContext }));
    let current = selected;
    const read = new ObjectiveTaskReservationSource({
      ...reservationReaders(plans), getCapacitySettings: () => current,
    }, () => [device], (input) => input);
    expect(read.read(NOW, ids).kind).toBe('ready');

    current = { ...selected, tariffSchedule: { fingerprint: 'changed-static', at: () => 3, transitions: () => [] } };
    expect(read.read(NOW + 30_000, ids)).toEqual({ kind: 'waiting' });
    current = limits;
    expect(read.read(NOW + 30_000, ids)).toEqual({ kind: 'waiting' });
  });

  it('ignores configured tariffs in price-only Main when reading compatible reservations', () => {
    const ordered = orderDeferredObjectives(userGoalRoster(roster()), new Map([[device.id, device]]),
      () => false, new TaskAllocationRoster(() => new Date(NOW)).read(NOW),
      active(), createFixturePriorityQuery([{ id: device.id, priority: 1 }]));
    const signed = withTaskAllocationContexts(ordered, active(), 2, 'price-only-revision', taskPlanningPowerLimits(limits, true))[0];
    if (!signed) throw new Error('Expected task context');
    const plans = active(plan({ allocationContext: signed.allocationContext }));
    const read = new ObjectiveTaskReservationSource({
      ...reservationReaders(plans),
      getCapacitySettings: () => ({
        ...limits, tariffSchedule: { fingerprint: 'installed-tariff', at: () => 1, transitions: () => [] },
      }),
      getOperatingMode: () => ({ mode: 'price_only', generation: 2 }),
      getNativeTaskPriceRevision: () => 'price-only-revision',
    }, () => [device], (input) => input);
    expect(read.read(NOW, ids).kind).toBe('ready');
  });

  it('does not spend bookings while the task is explicitly waiting for a plan', () => {
    const queued = { ...plan(), diagnosticReasonCode: 'objective_waiting_for_plan' as const };
    expect(source(active(queued)).read(NOW, ids)).toEqual({ kind: 'waiting' });
  });

  it('books nothing and leaves the draw as standing load for a task with no creditable session', () => {
    const unplugged = {
      ...plan(), pending: true, commitment: undefined, latest: null,
      diagnosticReasonCode: 'objective_invalid_session' as const,
    };
    expect(source(active(unplugged)).read(NOW, ids))
      .toEqual({ kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] });
  });

  it('detects an incompatible higher revision before the waiting overlay is recorded', () => {
    const lowerDevice = { ...device, id: 'lower', name: 'Lower' };
    const settings = { objectivesByDeviceId: { heater: objective, lower: objective } };
    const coordinated = withPlanningContexts({ version: 2, plansByDeviceId: {
      heater: plan(), lower: { ...plan(), deviceId: lowerDevice.id },
    } }, settings, [device, lowerDevice]);
    const managedIds = new Set(['heater', 'lower']);
    expect(source(coordinated, settings, [device, lowerDevice]).read(NOW, managedIds).kind).toBe('ready');
    const high = coordinated.plansByDeviceId.heater;
    if (!high.latest) throw new Error('Expected higher revision');
    const changed: DeferredObjectiveActivePlansV2 = { ...coordinated, plansByDeviceId: {
      ...coordinated.plansByDeviceId, heater: booked({ ...high, latest: {
        ...high.latest, revision: high.latest.revision + 1, revisedAtMs: NOW + 30_000,
        hours: [{ ...booking, plannedKWh: 0.8 }],
      } }),
    } };
    expect(changed.plansByDeviceId.lower.diagnosticReasonCode).toBeUndefined();

    expect(source(changed, settings, [device, lowerDevice]).read(NOW + 30_000, managedIds))
      .toEqual({ kind: 'waiting' });

    // The lower task's own turn could not replan and recorded that it reviewed the new context.
    const lower = changed.plansByDeviceId.lower;
    const current = withPlanningContexts(changed, settings, [device, lowerDevice])
      .plansByDeviceId.lower.latest?.allocationContext;
    if (!lower.latest || current === undefined) throw new Error('Expected lower revision');
    const reviewed: DeferredObjectiveActivePlansV2 = { ...changed, plansByDeviceId: {
      ...changed.plansByDeviceId,
      lower: { ...lower, latest: { ...lower.latest, allocationContext: { kind: 'reviewed', capacity: current.capacity } } },
    } };
    expect(source(reviewed, settings, [device, lowerDevice]).read(NOW + 30_000, managedIds).kind).toBe('waiting');

    // A revision saved before planning turns: the roster, then device and topology pairs.
    if (current.kind !== 'revision') throw new Error('Expected revision context');
    const earlier: DeferredObjectiveActivePlansV2 = { ...changed, plansByDeviceId: {
      ...changed.plansByDeviceId,
      lower: { ...lower, latest: {
        ...lower.latest, allocationContext: { ...current, kind: 'topology', higherClaims: [['heater', 'main']] },
      } },
    } };
    expect(source(earlier, settings, [device, lowerDevice]).read(NOW + 30_000, managedIds).kind).toBe('waiting');
  });

  it('includes managed non-task devices when resolving the task priority', () => {
    const ordinary = { ...device, id: 'ordinary', name: 'Ordinary' };
    const coordinated = withPlanningContexts(active(), roster(), [ordinary, device]);

    expect(source(coordinated, roster(), [ordinary, device]).read(NOW, new Set(['ordinary', 'heater'])).kind)
      .toBe('ready');
  });

  it('waits for unavailable settings and excludes paused, cleared and out-of-scope tasks', () => {
    const readers = reservationReaders(active());
    expect(new ObjectiveTaskReservationSource(
      { ...readers, readTrustedObjectiveSettings: () => undefined }, () => [device], input => input,
    ).read(NOW, ids))
      .toEqual({ kind: 'waiting' });
    const empty = { kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] };
    expect(source(active(), roster({ ...objective, enabled: false })).read(NOW, ids)).toEqual(empty);
    expect(source(active(), { objectivesByDeviceId: {} }).read(NOW, ids)).toEqual(empty);
    expect(source().read(NOW, new Set())).toEqual(empty);
  });

  it('books nothing for a task that reached its target but keeps its device under the task until the deadline', () => {
    // The task holds its device in the hours it did not book, so its draw there is zero, not its history.
    const reached = (stored: DeferredObjectiveActivePlanV1['liveCompletion']) => new ObjectiveTaskReservationSource({
      ...reservationReaders(active({ ...plan(), liveCompletion: stored })), getDeliveredEnergyKWh: () => 0.56,
    }, () => [device], (input) => input).read(NOW, ids);
    const governed = { kind: 'ready', taskDeadlineMsByDeviceId: new Map([['heater', END]]), energy: [], admission: [] };
    expect(reached({ kind: 'satisfied' })).toEqual(governed);
    // The live reading answers before the task's next evaluation saves it.
    expect(reached({ kind: 'unmet', status: 'on_track' })).toEqual(governed);
  });

  describe('a heating task accepted near its target', () => {
    const heating: DeferredObjectiveSettingsEntry = {
      enabled: true, kind: 'temperature', targetTemperatureC: 65, enforcement: 'soft', deadlineAtMs: END,
    };
    const thermostat: ReservationDevice = { ...device, deviceType: 'temperature', currentTemperature: 63 };
    // The observer's hold at the task's own setpoint, two degrees short of it.
    const parked = () => ({
      classification: 'near_target_idle' as const, classifiedAgainstTargetValue: 65, temperatureGapC: 2,
    });
    const read = (task: DeferredObjectiveActivePlanV1, planDevice = thermostat) => new ObjectiveTaskReservationSource({
      ...reservationReaders(active(task), [planDevice]),
      readTrustedObjectiveSettings: () => roster(heating),
      hasObservedTask: () => true, getStallClassification: parked,
    }, () => [planDevice], (input) => input).read(NOW, ids);

    it('feeds its booked top-up energy and admission like an unmet task', () => {
      // The saved summary folds the accepted hold into satisfied; the top-up is still booked.
      const result = read({ ...plan({}, heating, thermostat), liveCompletion: { kind: 'satisfied' } });
      if (result.kind !== 'ready') throw new Error('Expected reservations');
      expect(result.taskDeadlineMsByDeviceId).toEqual(new Map([['heater', END]]));
      expect(result.energy).toEqual([{ deviceId: 'heater', startMs: START, endMs: END, plannedKWh: 0.56 }]);
      expect(result.admission).toEqual([{
        startMs: START, endMs: expect.closeTo(START + 0.56 / 3 * HOUR_MS, 4), admissionPowerKw: 3,
      }]);
    });

    it('keeps the saved answer while its temperature cannot be read', () => {
      const { currentTemperature: _unread, ...unread } = thermostat;
      expect(read({ ...plan({}, heating, thermostat), liveCompletion: { kind: 'satisfied' } }, unread))
        .toEqual({ kind: 'ready', taskDeadlineMsByDeviceId: new Map([['heater', END]]), energy: [], admission: [] });
    });
  });

  it('retains task ownership with zero bookings so standing draw is not counted twice', () => {
    const read = source(active(plan({ hours: [] }))).read(NOW, ids);
    expect(read).toEqual({ kind: 'ready', taskDeadlineMsByDeviceId: new Map([['heater', END]]), energy: [], admission: [] });
  });

  it('frees future battery charge room after projected drawing while preserving the booked economic energy', () => {
    const tasks = source();
    const horizon = createContinuousBatteryPlanSource({
      getNowMs: () => NOW,
      getDevices: () => [partialDouble<DeviceSurfaces>({
        id: 'battery', managed: true, available: true, isBatteryOrSolar: true,
        batteryLevel: { percent: 40, observedAtMs: NOW }, batteryPower: { signedW: 0, observedAtMs: NOW },
      }), partialDouble<DeviceSurfaces>({ id: 'heater', managed: true, isBatteryOrSolar: false })],
      getControl: () => partialDouble<BatteryControlOwner>({ readControl: () => ({
        kind: 'setpoint', admissible: true, range: { minW: -5000, maxW: 5000, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
        chargeCeiling: { everyLevelW: 5000, taper: [], planningTaper: [] }, deliveryCeilingW: 5000,
        claimEngaged: false, claimHeld: false, handBackDeferred: false, verdict: 'responding', sent: { kind: 'none' as const }, keepAliveFor: () => ({ kind: 'none' }), pacing: { kind: 'unpaced' }, response: { kind: 'delivers_setpoint' }, ownModeBalancesMeter: false, gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' },
      }) }),
      isBatteryPowerLimitEnabled: () => true, getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => limits.limitKw }),
      getPrioritiesForDevices: () => ({ getPriority: () => 1 }),
      managedLoad: new ManagedLoadForecaster({
        read: () => ({ kind: 'insufficient_history' }), dayStartAt: (atMs) => atMs - (atMs % (24 * 3_600_000)),
        dateKeyAt: (atMs) => new Date(atMs).toISOString().slice(0, 10),
      }, tasks, { read: () => new Map() }),
      solarScope: { mainDevices: () => [], allDevices: () => [] },
      getBackgroundForecast: () => ({ meanKWh: 0.5, positiveErrorKWh: 0 }),
      getSolarForecast: () => ({ forecast: () => [] }),
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: [NOW, START].map(start => ({ startsAt: new Date(start).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' })),
      }),
    }).readHorizons(NOW, [{ deviceId: 'battery', config: {
      enabled: true, usableCapacityKWh: 10, minimumReservePercent: 20, roundTripEfficiency: 0.9,
      wearCostPerKWh: 0.03, priceUnit: 'EUR/kWh', exportPolicy: { kind: 'household_only' },
    } }]).get('battery');
    if (horizon?.kind !== 'ready') throw new Error('Expected horizon');
    const future = horizon.horizon.periods.filter(period => period.startsAtMs >= START);
    expect(future.map(period => period.maxChargeKW)).toEqual([1.5, 4.5]);
    expect(future.reduce((total, period) => total + period.otherManagedDemandKWh, 0)).toBeCloseTo(0.56);
  });
});

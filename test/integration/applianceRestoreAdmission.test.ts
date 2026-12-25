// An appliance's start or resume with a Maximum power, admitted by the
// last-resort start rule inside the restore pass: room for the full maximum
// plus the restore buffer on every live axis, after the meter has read, with
// every startup reserve and pending swap standing, and never through a swap.
import { describe, expect, it } from 'vitest';
import { APPLIANCE_ADMISSION_GRANT_MS } from '../../lib/plan/applianceAdmissionInbox';
import { buildPlannedBinaryCommand } from '../../lib/plan/planExecutionProjection';
import type { DevicePlanDevice } from '../../lib/plan/planTypes';
import type { PlanEngineState } from '../../lib/plan/planState';
import type { ApplianceAdmissionRequest } from '../../lib/ports/appliance';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { partialDouble } from '../helpers/partialDouble';
import { buildMeasuredPower, buildPlanContextFixture } from '../utils/planContextPowerFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { applyRestorePlanForSpec, buildPlanDevice } from '../utils/planTestUtils';
import { seedSwapReservation } from '../utils/swapLedgerFixture';
import { testLogger } from '../utils/testLogger';

const now = 1_800_000_000_000;
const SESSION_MS = now - 600_000;

const request = (overrides: Partial<ApplianceAdmissionRequest> = {}): ApplianceAdmissionRequest => ({
  deviceId: 'dw', name: 'Dishwasher', action: 'start', sinceMs: SESSION_MS, maximumW: 2000, limitedAtMs: null,
  ...overrides,
});

const relay = buildPlanDevice({
  id: 'relay', name: 'Relay', priority: 1, unmetered: true, control: { managed: true, commandAuthority: true },
  lastResort: { maximumW: 6000, observedOffAtMs: now - 600_000 }, lastResortOwnedOffAtMs: now - 600_000,
  currentOn: false, commandableNow: true,
});
const smallerLoad = buildPlanDevice({
  id: 'smaller', name: 'Heater', priority: 2, currentOn: false, currentDrawKw: 0, expectedPowerKw: 1,
  control: { managed: true, commandAuthority: true }, commandableNow: true, shedAction: 'turn_off',
});

type Axes = { capacityKw?: number | null; gridKw?: number | null; budgetKw?: number | null };

const restore = (params: {
  state: PlanEngineState;
  planDevices?: DevicePlanDevice[];
  axes?: Axes;
  nowTs?: number;
  measurementTs?: number;
}) => {
  const { state, planDevices = [], nowTs = now, measurementTs = nowTs } = params;
  const { capacityKw = 7, gridKw = null, budgetKw = null } = params.axes ?? {};
  const headroomKw = Math.min(...[capacityKw, gridKw, budgetKw].filter((kw): kw is number => kw !== null), 99);
  return applyRestorePlanForSpec({
    planDevices, context: buildPlanContextFixture({ nowTs }),
    power: buildMeasuredPower({
      headroomKw, capacityHeadroomKw: capacityKw, gridHeadroomKw: gridKw, budgetHeadroomKw: budgetKw,
    }),
    state, sheddingActive: false,
    deps: {
      getShedBehavior: () => ({ action: 'turn_off' }),
      powerTracker: partialDouble<PowerTrackerState>({ lastTimestamp: measurementTs }),
      temperatureSetpoints: new Map(),
      structuredLog: testLogger,
    },
  });
};

const stateWith = (...requests: ApplianceAdmissionRequest[]) => {
  const state = createPlanEngineState(now - 600_000);
  state.applianceAdmissions.submit(requests, now);
  return state;
};

const admittedIds = (result: ReturnType<typeof restore>) => result.applianceVerdicts
  .filter(({ admitted }) => admitted).map(({ request: { deviceId, action } }) => `${deviceId}:${action}`);

const commandOf = (result: ReturnType<typeof restore>, id: string) => {
  const device = result.planDevices.find((candidate) => candidate.id === id);
  return device === undefined ? undefined : buildPlannedBinaryCommand(device);
};

describe('appliance admission in the restore pass', () => {
  it('admits at the full Maximum power plus the restore buffer, on the tightest axis', () => {
    // 2 kW plus a 0.3 kW buffer needs 2.3 kW.
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: 2.2 } }))).toEqual([]);
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: 2.4 } }))).toEqual(['dw:start']);
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: 7, gridKw: 2.2 } }))).toEqual([]);
    // The daily budget is a live limit too.
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: 7, budgetKw: 2.2 } }))).toEqual([]);
  });

  it('asks more for a resume PELS limited within the last minutes', () => {
    // Limited just now: the 2.3 kW requirement is raised to 2.645 kW.
    const resume = request({ action: 'resume', sinceMs: now - 120_000, limitedAtMs: now - 120_000 });
    expect(admittedIds(restore({ state: stateWith(resume), axes: { capacityKw: 2.5 } }))).toEqual([]);
    expect(admittedIds(restore({ state: stateWith(resume), axes: { capacityKw: 2.7 } }))).toEqual(['dw:resume']);
  });

  it('gates on any live limit with Capacity limit off, and admits with no limit on at all', () => {
    const offWithGrid = { capacityKw: null, gridKw: 1 };
    expect(admittedIds(restore({ state: stateWith(request()), axes: offWithGrid }))).toEqual([]);
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: null, gridKw: 3 } })))
      .toEqual(['dw:start']);
    expect(admittedIds(restore({ state: stateWith(request()), axes: { capacityKw: null } }))).toEqual(['dw:start']);
  });

  it('goes ahead of a relay target and ordinary restores, and holds them once admitted', () => {
    const result = restore({ state: stateWith(request()), planDevices: [smallerLoad, relay], axes: { capacityKw: 7 } });
    expect(admittedIds(result)).toEqual(['dw:start']);
    expect(result.lastResortPriorityHold).toEqual({ code: 'reserved_for_start', targetName: 'Dishwasher' });
    expect(commandOf(result, 'relay')).toBeUndefined();
    expect(commandOf(result, 'smaller')).toBeUndefined();
    expect(result.planDevices.find(({ id }) => id === 'smaller')?.reason)
      .toEqual({ code: 'reserved_for_start', targetName: 'Dishwasher' });
    // With no request the relay takes its turn as before.
    const without = restore({ state: stateWith(), planDevices: [smallerLoad, relay], axes: { capacityKw: 7 } });
    expect(without.applianceVerdicts).toEqual([]);
    expect(commandOf(without, 'relay')).toMatchObject({ desiredOn: true });
  });

  it('holds nothing while it waits', () => {
    const large = request({ maximumW: 4000 });
    const result = restore({ state: stateWith(large), planDevices: [smallerLoad], axes: { capacityKw: 3 } });
    expect(result.applianceVerdicts).toEqual([{ request: large, admitted: false }]);
    expect(result.lastResortPriorityHold).toBeNull();
    expect(commandOf(result, 'smaller')).toMatchObject({ desiredOn: true });
  });

  it('tries a resume before a start, then the earlier session, and admits one per build', () => {
    const start = request({ deviceId: 'a', name: 'A', sinceMs: SESSION_MS - 60_000 });
    const resume = request({ deviceId: 'b', name: 'B', action: 'resume', limitedAtMs: SESSION_MS });
    const later = request({ deviceId: 'c', name: 'C' });
    expect(admittedIds(restore({ state: stateWith(later, start, resume), axes: { capacityKw: 9 } }))).toEqual(['b:resume']);
    expect(admittedIds(restore({ state: stateWith(later, start), axes: { capacityKw: 9 } }))).toEqual(['a:start']);
  });

  it('waits for a reading after its session began and after the last restore', () => {
    const fresh = request({ sinceMs: now - 5_000 });
    expect(admittedIds(restore({ state: stateWith(fresh), measurementTs: now - 10_000 }))).toEqual([]);
    expect(admittedIds(restore({ state: stateWith(fresh), measurementTs: now }))).toEqual(['dw:start']);
    const restored = stateWith(request());
    restored.actuation.markRestore('other', now - 5_000);
    expect(admittedIds(restore({ state: restored, measurementTs: now - 10_000, nowTs: now + 900_000 }))).toEqual([]);
  });

  it('leaves room promised to a device starting up, and waits behind a pending swap', () => {
    const reserving = buildPlanDevice({
      id: 'reserving', name: 'Water heater', priority: 9, currentOn: false, currentDrawKw: 0, expectedPowerKw: 1.5,
      reservesStartupPower: true, control: { managed: true, commandAuthority: true }, commandableNow: true,
      shedAction: 'turn_off',
    });
    const reserved = restore({ state: stateWith(request()), planDevices: [reserving], axes: { capacityKw: 3 } });
    expect(reserved.headroomReserves).not.toEqual([]);
    expect(admittedIds(reserved)).toEqual([]);
    expect(admittedIds(restore({ state: stateWith(request()), planDevices: [reserving], axes: { capacityKw: 4 } })))
      .toEqual(['dw:start']);

    const swapping = stateWith(request());
    seedSwapReservation(swapping, { targetId: 'smaller', openedAtMs: now - 1_000 });
    const donor = buildPlanDevice({
      id: 'donor', priority: 3, currentOn: false, currentDrawKw: 0, control: { managed: true, commandAuthority: true },
      commandableNow: true, shedAction: 'turn_off',
    });
    expect(admittedIds(restore({ state: swapping, planDevices: [smallerLoad, donor], axes: { capacityKw: 7 } })))
      .toEqual([]);
    expect(admittedIds(restore({ state: stateWith(request()), planDevices: [smallerLoad, donor], axes: { capacityKw: 7 } })))
      .toEqual(['dw:start']);
  });

  it('never sheds another device to make room', () => {
    const donor = buildPlanDevice({
      id: 'donor', priority: 3, currentDrawKw: 3, control: { managed: true, commandAuthority: true },
      currentOn: true, commandableNow: true, shedAction: 'turn_off',
    });
    const result = restore({ state: stateWith(request()), planDevices: [donor], axes: { capacityKw: 1 } });
    expect(admittedIds(result)).toEqual([]);
    expect(result.planDevices.find(({ id }) => id === 'donor')?.plannedState).toBe('keep');
  });

  it('holds other restores for a bounded time when the admitted request never goes out', () => {
    const state = createPlanEngineState(now - 600_000);
    const build = (atMs: number) => {
      state.applianceAdmissions.submit([request()], atMs);
      return restore({ state, planDevices: [smallerLoad], axes: { capacityKw: 7 }, nowTs: atMs });
    };
    expect(commandOf(build(now), 'smaller')).toBeUndefined();
    expect(commandOf(build(now + APPLIANCE_ADMISSION_GRANT_MS), 'smaller')).toBeUndefined();
    // The grant ran out: the same request no longer holds the home.
    const expired = build(now + APPLIANCE_ADMISSION_GRANT_MS + 1);
    expect(admittedIds(expired)).toEqual([]);
    expect(commandOf(expired, 'smaller')).toMatchObject({ desiredOn: true });
    expect(commandOf(build(now + 10 * APPLIANCE_ADMISSION_GRANT_MS), 'smaller')).toMatchObject({ desiredOn: true });
  });

  it('admits a request again once room returns after a build that found none', () => {
    const state = createPlanEngineState(now - 600_000);
    const build = (atMs: number, capacityKw: number) => {
      state.applianceAdmissions.submit([request()], atMs);
      return admittedIds(restore({ state, axes: { capacityKw }, nowTs: atMs }));
    };
    expect(build(now, 7)).toEqual(['dw:start']);
    // Room is gone before the owner's tick read the verdict, past the grant.
    expect(build(now + 30_000, 1)).toEqual([]);
    expect(build(now + APPLIANCE_ADMISSION_GRANT_MS + 30_000, 1)).toEqual([]);
    expect(build(now + 2 * APPLIANCE_ADMISSION_GRANT_MS, 7)).toEqual(['dw:start']);
  });

  it('judges no request the appliance owner has stopped handing over', () => {
    const state = stateWith(request());
    const stale = restore({
      state, planDevices: [smallerLoad], axes: { capacityKw: 7 }, nowTs: now + APPLIANCE_ADMISSION_GRANT_MS + 1,
    });
    expect(stale.applianceVerdicts).toEqual([]);
    expect(commandOf(stale, 'smaller')).toMatchObject({ desiredOn: true });
  });
});

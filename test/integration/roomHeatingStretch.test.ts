import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyDeferredAdmissionToInput, type DeferredAdmissionDecision,
} from '../../lib/objectives/deferredObjectives/admission';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { inputDevice } from '../utils/planConvergenceFixtures';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { runHeaterTask, type HeaterCycle } from '../helpers/heaterTaskSimulation';

// A whole room-heating task through the real evaluator, recorder, delivery
// checkpoint and admission, one minute at a time.
const ROOM = { steps: [2], targetC: 22 } as const;

const runs = (cycles: readonly HeaterCycle[]): string => cycles
  .filter((cycle, index) => cycle.kind !== cycles[index - 1]?.kind)
  .map((cycle) => `${cycle.minute} ${cycle.kind}`).join(', ');

describe('a room keeps heating once it has started', () => {
  it('holds the target from the first booked hour to the deadline at a flat price', () => {
    const { cycles, remainingKWh } = runHeaterTask({ ...ROOM, prices: [50, 50, 50, 50, 50], needKWh: 3 });
    expect(runs(cycles)).toBe('0 planned');
    expect(remainingKWh).toBeCloseTo(0);
  });

  it('starts at the cheapest hours, and stays on in the dearer ones after them', () => {
    const { cycles } = runHeaterTask({ ...ROOM, prices: [90, 40, 90, 90, 90], needKWh: 1 });
    expect(runs(cycles)).toBe('0 idle, 60 planned');
  });

  it('pauses only when the energy ahead is at least 15 % cheaper', () => {
    // The heater gives less than planned, so the 01:00 replan still needs energy.
    const slow = { ...ROOM, needKWh: 5, deliveredKw: 1.2 };
    const near = runHeaterTask({ ...slow, prices: [80, 100, 90, 90, 100, 100] });
    expect(runs(near.cycles)).toBe('0 planned');
    const far = runHeaterTask({ ...slow, prices: [60, 100, 60, 60, 100, 100] });
    expect(runs(far.cycles)).toMatch(/^0 planned, \d+ idle, 1\d\d planned$/);
    expect(far.cycles.filter(({ price, kind }) => price === 100 && kind === 'idle').length).toBeGreaterThan(30);
    expect(far.remainingKWh).toBeCloseTo(0);
  });

  it.each([30, 90, 150])('survives a restart at minute %i', (restartAtMinute) => {
    const scenario = { ...ROOM, prices: [50, 60, 60, 60, 60], needKWh: 1 };
    const { cycles } = runHeaterTask({ ...scenario, restartAtMinute });
    expect(runs(cycles)).toBe('0 planned');
  });

  it('heats again when the room cools after reaching its target', () => {
    const { cycles, remainingKWh } = runHeaterTask({
      ...ROOM, prices: [50, 60, 60, 60, 60], needKWh: 1, remainingKWhAtMinute: { 100: 1.5 },
    });
    expect(runs(cycles)).toBe('0 planned');
    expect(remainingKWh).toBeCloseTo(0);
  });

  it('releases a water tank between its bookings as before', () => {
    const { cycles } = runHeaterTask({ steps: [2], targetC: 35, prices: [50, 60, 60, 60, 60], needKWh: 1 });
    expect(cycles.some(({ kind }) => kind === 'idle')).toBe(true);
  });
});

describe('a capacity shortage with one warm and one warming heater', () => {
  beforeEach(() => {
    // An ordinary minute, outside the end-of-hour drain.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 37));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('takes the capacity from the warm one', async () => {
    const limits = {
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
      limitKw: 5, marginKw: 0.2, periodMinutes: 60,
    } as const;
    const heater = (id: string, priority: number) => inputDevice({
      id, name: id, priority, binaryCapabilityId: 'onoff', binaryControl: { on: true }, currentState: 'on',
      currentDrawKw: 2, expectedPowerKw: 2, controllable: true, managed: true,
    });
    // What a 0 kWh booking and a booking with energy resolve to under full permissions.
    const decisions = new Map<string, DeferredAdmissionDecision>([
      ['warm', { kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false }],
      ['warming', { kind: 'planned', budgetExempt: true, engageBoost: true, reservesStartupPower: true }],
    ]);
    const plan = await new PlanBuilder({
      ...planBuilderWiring(),
      capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
      getCapacitySettings: () => configuredHardCap(limits),
      getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 4000 }, limits, 2.5),
      decorateDeferredObjectives: ({ devices }: { devices: PlanInputDevice[] }) => ({
        ...applyDeferredAdmissionToInput(devices, decisions), evTaskBooking: 'not_booked' as const,
      }),
    }, createPlanEngineState()).buildDevicePlanSnapshot([heater('warming', 1), heater('warm', 2)]);
    expect(Object.fromEntries(plan.devices.map(({ id, plannedState }) => [id, plannedState])))
      .toEqual({ warming: 'keep', warm: 'shed' });
  });
});

import { expect, test } from 'vitest';
import {
  admitChargerCurrentHandoff, reservePendingChargerHandoffs,
} from '../../lib/plan/restore/chargerCurrentHandoff';
import { buildRestoreHeadroomLedger } from '../../lib/plan/restore/headroomLedger';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildPlanDevice, restoreCycleFixture, steppedPlanDevice } from '../utils/planTestUtils';
import { partialDouble } from '../helpers/partialDouble';
import type { PowerTrackerState } from '../../lib/power/tracker';

const step = { id: '16a', planningCurrentA: 16, planningPowerW: 3680 };
const charger = (state: 'available' | 'pending') => steppedPlanDevice({
  id: 'wall-charger', isEvCharger: true, isBatteryOrSolar: false, plannedState: 'keep', currentState: 'on',
  currentDrawKw: 1.15, phaseFootprint: { kind: 'single', phase: 'L1' }, selectedStepId: step.id, reportedStepId: step.id,
  steppedLoadProfile: { steps: [step] },
  chargerCurrentHandoff: { state, step },
});
const room = (gridKw: number) => buildRestoreHeadroomLedger({
  grid: { kind: 'on', kw: gridKw }, capacity: { kind: 'on', kw: 5 }, budget: { kind: 'off' }, phase: { kind: 'off' },
});

function setup(state: 'available' | 'pending') {
  const device = charger(state);
  const cycle = restoreCycleFixture(new Map([[device.id, device]]), createPlanEngineState());
  cycle.deps.powerTracker = partialDouble<PowerTrackerState>({
    heldReading: partialDouble<NonNullable<PowerTrackerState['heldReading']>>({ replacedSinceMs: 1 }),
  });
  cycle.deps.drawEvidence = { ...cycle.deps.drawEvidence, getLiveDrawFloorSince: () => 1.15 };
  return { device, cycle };
}

test('withholds the handoff if the charger might draw more than the grid limit allows', () => {
  const { device, cycle } = setup('available');
  const ledger = room(2);
  expect(admitChargerCurrentHandoff(cycle, ledger)).toBe(false);
  expect(cycle.deviceMap.get(device.id)?.admittedChargerCurrentHandoff).toBeUndefined();
  expect(ledger.availableFor(device)).toBe(2);
});

test('grants the settled step with room for its unarrived draw', () => {
  const { device, cycle } = setup('available');
  const ledger = room(4);
  expect(admitChargerCurrentHandoff(cycle, ledger)).toBe(true);
  expect(cycle.deviceMap.get(device.id)?.admittedChargerCurrentHandoff).toMatchObject({
    deviceId: device.id, step, accountedDrawKw: 1.15,
  });
  expect(ledger.availableFor(device)).toBeLessThan(4 - 2.53);
  expect(cycle.restoredThisCycle.has(device.id)).toBe(true);
});

test('keeps reserving the unarrived draw while the raised vehicle current is pending', () => {
  const { device, cycle } = setup('pending');
  const ledger = room(4);
  reservePendingChargerHandoffs(ledger, [device], cycle.deps);
  expect(ledger.availableFor(device)).toBeCloseTo(4 - 2.53);
});


test('reserves the entire pending rung if the charger power reading is unavailable', () => {
  const { device, cycle } = setup('pending');
  const unmetered = buildPlanDevice({
    id: device.id, unmetered: true, chargerCurrentHandoff: device.chargerCurrentHandoff,
  });
  const ledger = room(4);
  reservePendingChargerHandoffs(ledger, [unmetered], cycle.deps);
  expect(ledger.availableFor(unmetered)).toBeCloseTo(4 - 3.68);
});

test('withholds the handoff if L1 cannot cover the full charger load independently of the total meter', () => {
  const { device, cycle } = setup('available');
  const ledger = buildRestoreHeadroomLedger({
    grid: { kind: 'on', kw: 5 }, capacity: { kind: 'on', kw: 5 }, budget: { kind: 'off' },
    phase: { kind: 'on', roomKw: { L1: 3.2, L2: 5, L3: 5 } },
  });
  expect(admitChargerCurrentHandoff(cycle, ledger)).toBe(false);
  expect(ledger.availableFor(device)).toBe(3.2);
});

test('holds the handoff while another previously kept device is waiting to resume', () => {
  const { device, cycle } = setup('available');
  const relay = buildPlanDevice({ id: 'relay', currentState: 'off', plannedState: 'keep', controllable: true });
  cycle.deviceMap.set(relay.id, relay);
  cycle.state.shedDecisions.lastPlannedKeptIds = new Set([relay.id]);
  const ledger = room(4);
  expect(admitChargerCurrentHandoff(cycle, ledger)).toBe(false);
  expect(ledger.availableFor(device)).toBe(4);
});

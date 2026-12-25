import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { buildSheddingPlanForSpec } from '../helpers/sheddingPlanForSpec';
import { capacityGuardSpy, sheddingWiring } from '../helpers/sheddingWiring';
import { buildPlanCycle } from '../utils/planContextPowerFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import {
  applyRestorePlanForSpec, buildPlanDevice, buildPlanInputDevice, steppedPlanDevice,
} from '../utils/planTestUtils';
import { partialDouble } from '../helpers/partialDouble';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { testLogger } from '../utils/testLogger';
import { noDrawEvidence } from '../helpers/observedDeviceReadsDouble';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';

const start = 1_000_000;

const load = (id: string, priority: number) => buildPlanInputDevice({
  id, priority, currentDrawKw: 2, expectedPowerKw: 2, binaryControl: { on: true },
});
// The device answered PELS's stop with an error, and the reachability owner
// holds it uncommandable until its backoff ends.
const refused = (id: string, priority: number) => ({
  ...load(id, priority), commandableNow: false, commandabilityReason: 'binary_command_refused' as const,
});

function setup() {
  const state = createPlanEngineState(start);
  state.currentRebuildTrigger = 'hard_cap_breach';
  const guard = capacityGuardSpy();
  async function decide(atMs: number, devices: PlanInputDevice[], deficitKw = 2) {
    const total = 5 + deficitKw;
    const { context, power } = buildPlanCycle({
      devices, nowTs: atMs, sampledAtMs: atMs, total, softLimit: 5, headroom: -deficitKw,
      capacitySoftLimit: 5, softLimitSource: 'capacity',
    });
    const plan = await buildSheddingPlanForSpec(context, power, state, {
      ...sheddingWiring(state), capacityGuard: guard, shortfallThresholdKw: 5,
      powerTracker: { lastTimestamp: atMs, lastPowerW: total * 1000 },
    });
    state.applySheddingOutcome(plan.outcome, plan.recoveredAtMs);
    return plan;
  }
  return { guard, decide };
}

describe('a device that refused its stop', () => {
  it('is not offered again, so the next ranked load takes the cut', async () => {
    const { decide } = setup();
    const plan = await decide(start, [refused('socket', 3), load('backup', 1)]);
    expect(plan.shedSet).toEqual(new Set(['backup']));
  });

  it('lets the shortfall open once nothing else can be limited', async () => {
    const { guard, decide } = setup();
    const plan = await decide(start, [refused('socket', 3)]);
    expect(plan.shedSet.size).toBe(0);
    expect(guard.recordPlanVerdict).toHaveBeenLastCalledWith(7, 5, expect.objectContaining({
      remainingActionableControlledLoadW: 0, shedReliefInFlight: false,
    }));
  });

  it('stops counting a refused shed as relief on its way after the first refusal', async () => {
    const { guard, decide } = setup();
    const first = await decide(start, [load('socket', 3)]);
    expect(first.shedSet).toEqual(new Set(['socket']));
    const later = await decide(start + 30_000, [refused('socket', 3)]);
    expect(later.shedSet.has('socket')).toBe(false);
    expect(guard.recordPlanVerdict).toHaveBeenLastCalledWith(7, 5, expect.objectContaining({
      remainingActionableControlledLoadW: 0, shedReliefInFlight: false,
    }));
  });

  it('is no swap donor, and is not parked as off while it keeps running', () => {
    const state = createPlanEngineState(start);
    const restoreDeps = {
      drawEvidence: noDrawEvidence, structuredLog: testLogger,
      powerTracker: partialDouble<PowerTrackerState>({ lastTimestamp: start }),
      temperatureSetpoints: new Map(), getShedBehavior: () => ({ action: 'turn_off' as const }), admissionCeiling: null,
    };
    const socket = buildPlanDevice({
      id: 'socket', name: 'Socket', priority: 90, currentState: 'on', measuredPowerKw: 3, expectedPowerKw: 3,
      commandableNow: false, commandabilityReason: 'binary_command_refused',
    });
    const heater = buildPlanDevice({
      id: 'heater', name: 'Heater', priority: 10, currentState: 'off', measuredPowerKw: 0, expectedPowerKw: 1,
    });
    state.shedDecisions.lastPlannedShedIds = new Set(['heater']);
    state.shedDecisions.lastPlannedDeviceIds = new Set(['heater', 'socket']);
    // No room: a swap would stop the socket for the heater, but the socket gets
    // no stop while it waits, so the heater waits for power instead.
    const noRoom = applyRestorePlanForSpec({
      planDevices: [heater, socket], ...buildPlanCycle({ total: 3, headroomRaw: 0, headroom: 0 }),
      state, sheddingActive: false, deps: restoreDeps,
    });
    const byId = (devices: { id: string }[], id: string) => devices.find((device) => device.id === id);
    expect(byId(noRoom.planDevices, 'socket')).toMatchObject({ plannedState: 'keep' });
    expect(byId(noRoom.planDevices, 'heater')).toMatchObject({
      plannedState: 'shed', reason: { code: PLAN_REASON_CODES.insufficientHeadroom },
    });
    // Shed in the last plan and still on: kept, not `inactive` ("Off for now").
    state.shedDecisions.lastPlannedShedIds = new Set(['socket']);
    const room = applyRestorePlanForSpec({
      planDevices: [socket], ...buildPlanCycle({ total: 3, headroomRaw: 2, headroom: 2 }),
      state, sheddingActive: false, deps: restoreDeps,
    });
    expect(byId(room.planDevices, 'socket')).toMatchObject({ plannedState: 'keep' });
  });

  it('keeps a stepped device that is still on, and lets it step up', () => {
    const state = createPlanEngineState(start);
    const restoreDeps = {
      drawEvidence: noDrawEvidence, structuredLog: testLogger,
      powerTracker: partialDouble<PowerTrackerState>({ lastTimestamp: start }),
      temperatureSetpoints: new Map(), getShedBehavior: () => ({ action: 'turn_off' as const }), admissionCeiling: null,
    };
    // Stepped down to 1.25 kW under the last limit; its stop was refused, so it
    // still runs and waits out the back-off.
    const charger = steppedPlanDevice({
      id: 'charger', name: 'Charger', priority: 10, currentState: 'on', selectedStepId: 'low', desiredStepId: 'low',
      currentDrawKw: 1.25, planningPowerKw: 1.25, shedAction: 'turn_off',
      commandableNow: false, commandabilityReason: 'binary_command_refused',
    });
    state.shedDecisions.lastPlannedShedIds = new Set(['charger']);
    state.shedDecisions.lastPlannedDeviceIds = new Set(['charger']);
    const result = applyRestorePlanForSpec({
      planDevices: [charger], ...buildPlanCycle({ total: 3, headroomRaw: 2, headroom: 2 }),
      state, sheddingActive: false, deps: restoreDeps,
    });
    const planned = result.planDevices.find((device) => device.id === 'charger');
    // Not `inactive` ("Off for now (device refused the command)"), and its step rises.
    expect(planned).toMatchObject({ plannedState: 'keep', desiredStepId: 'medium' });
    expect(planned?.reason.code).not.toBe(PLAN_REASON_CODES.inactive);
  });
});

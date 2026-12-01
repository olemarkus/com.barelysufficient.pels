import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { buildSheddingPlanForSpec } from '../helpers/sheddingPlanForSpec';
import { capacityGuardSpy, sheddingWiring } from '../helpers/sheddingWiring';
import { buildPlanCycle } from '../utils/planContextPowerFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildPlanInputDevice } from '../utils/planTestUtils';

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
});

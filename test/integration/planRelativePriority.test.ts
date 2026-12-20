import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { buildIdentityDecorationBundle } from '../../lib/plan/planBuilderDecoration';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { type PlanInputDevice, withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { buildPlanInputDevice } from '../utils/planTestUtils';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { configuredHardCap } from '../helpers/configuredHardCap';

const buildDevice = (id: string, priority: number): PlanInputDevice => withBinaryDiscriminant({
  ...buildPlanInputDevice({
    id,
    controllable: true,
    currentState: 'off',
    expectedPowerKw: 1,
    priority,
  }),
  binaryCapabilityId: 'onoff',
  currentOn: false,
}) as PlanInputDevice;

describe('PlanBuilder relative priority constraint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-08T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps producer-resolved ranks consistent through smart-task decoration and materialization', async () => {
    let lastPowerW = 0;
    const capacityGuard = createTestCapacityGuard({ homeId: 'main' });
    lastPowerW = (0) * 1000;
    const decoratedPriorities: Record<string, number | undefined> = {};
    const builder = new PlanBuilder({
      ...planBuilderWiring(),
      capacityGuard: capacityGuard,
      getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0, periodMinutes: 60 }),
      getPowerTracker: () => ({ lastTimestamp: Date.now() , lastPowerW }),
      // The live dependency is intentionally stale: every consumer in this
      // cycle must use the relative ranks snapshotted on the input devices.
      getShedBehavior: () => ({ action: 'turn_off' }),
      decorateDeferredObjectives: (input) => {
        for (const device of input.devices) decoratedPriorities[device.id] = device.priority;
        return buildIdentityDecorationBundle(input.devices);
      },
    }, createPlanEngineState());

    const plan = await builder.buildDevicePlanSnapshot([
      buildDevice('z-unconfigured', 3),
      buildDevice('configured', 1),
      buildDevice('a-unconfigured', 2),
    ]);

    expect(decoratedPriorities).toEqual({
      'z-unconfigured': 3,
      configured: 1,
      'a-unconfigured': 2,
    });
    expect(Object.fromEntries(plan.devices.map((device) => [device.id, device.priority]))).toEqual(
      decoratedPriorities,
    );
    expect(new Set(plan.devices.map((device) => device.priority)).size).toBe(plan.devices.length);
  });
});

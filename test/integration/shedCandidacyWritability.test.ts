import { buildPlanCycleObject, type PlanCycle } from '../utils/planContextPowerFixture';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import CapacityGuard from '../../lib/power/capacityGuard';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { buildSheddingPlanForSpec } from '../helpers/sheddingPlanForSpec';
import { withFixtureResidualKw } from '../utils/planTestUtils';
import { testLogger } from '../utils/testLogger';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

// A plain, unremarkable meter reading: fixtures that only need power to be
// MEASURED say so through the reading, the way production does.
const FIXTURE_TOTAL_KW = 3;

// Regression coverage for the shed-candidacy writability gate.
//
// A device that survives the capability gate via a target capability but has no
// resolvable binary control (`binaryCapabilityId === undefined` — e.g. a
// thermostat on the default `turn_off` shed behaviour that lost its `onoff`
// capability) must NOT be offered as a binary shed candidate: the executor would
// no-op the turn_off (`getBinaryControlPlan === null`), so crediting its power in
// the cascade wastes the shed slot and leaves the overshoot unrelieved while a
// writable, lower-priority device goes unshed.

const buildContext = (devices: PlanInputDevice[], headroom: number): PlanCycle => buildPlanCycleObject({
  devices,
  total: FIXTURE_TOTAL_KW,
  softLimit: 4,
  capacitySoftLimit: 4,
  dailySoftLimit: null,
  budgetPaceKw: null,
  projectedExemptKw: null,
  softLimitSource: 'capacity',
  capacityHeadroomKw: 1,
  budgetHeadroomKw: null,
  hourBucketKey: '2026-01-01T00',
  budgetKWh: 0,
  usedKWh: 0,
  minutesRemaining: 60,
  headroomRaw: headroom,
  headroom,
});

const buildDeps = (state: ReturnType<typeof createPlanEngineState>, capacityGuard: CapacityGuard) => ({
  capacityGuard,
  shortfallThresholdKw: Number.POSITIVE_INFINITY,
  powerTracker: { lastTimestamp: 100, lastPowerW: FIXTURE_TOTAL_KW * 1000 } as PowerTrackerState,
  pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
  getShedBehavior: () => ({ action: 'turn_off' as const }),
  // Cap-less device sorts first (higher number sheds first).
  structuredLog: testLogger,
});

const buildCapacityGuard = (): CapacityGuard => ({
  recordPlanVerdict: vi.fn().mockResolvedValue(undefined),
  isShortfallAlertConditionActive: vi.fn().mockReturnValue(false),
  recordReading: vi.fn().mockResolvedValue(undefined),
  recordCompletePeriodReading: vi.fn().mockResolvedValue(undefined),
  isInShortfall: vi.fn().mockReturnValue(false),
  getRestoreMargin: vi.fn().mockReturnValue(0.2),
} as unknown as CapacityGuard);

// A thermostat-class device that survives the capability gate (target +
// measure_temperature) but lost `onoff`. Its control capability is gone this
// cycle, so the producer revokes binary status (`binaryCapabilityId` undefined,
// `binaryControl` undefined — see `resolveBinaryControl`) while `resolvedOn`
// keeps it managed. Its default shed behaviour is turn_off, so it still routes
// through the binary candidate path despite being unwritable.
const capLessTargetBearing: PlanInputDevice = withFixtureResidualKw({
  id: 'unwritable',
  name: 'Heater (lost onoff)',
  targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
  binaryCapabilityId: undefined,
  controllable: true,
  expectedPowerKw: 2,
  // Both devices carry real load; the test is about which one PELS can
  // actually act on, so neither may resolve to zero relief.
  currentDrawKw: 2,
  residualKw: { shed: 2 },
}) as unknown as PlanInputDevice;

const writableBinary: PlanInputDevice = withFixtureResidualKw({
  id: 'writable',
  name: 'Socket',
  targets: [],
  binaryCapabilityId: 'onoff',
  binaryControl: { on: true },
  currentOn: true,
  controllable: true,
  expectedPowerKw: 2,
  // Both devices carry real load; the test is about which one PELS can
  // actually act on, so neither may resolve to zero relief.
  currentDrawKw: 2,
  residualKw: { shed: 2 },
}) as unknown as PlanInputDevice;

describe('shed candidacy gates on writability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('sheds the writable device, not a cap-less target-bearing one credited first', async () => {
    const state = createPlanEngineState();
    const cycle = buildContext([capLessTargetBearing, writableBinary], -2);
    const result = await buildSheddingPlanForSpec(
      cycle,
      cycle,
      state,
      buildDeps(state, buildCapacityGuard()),
      { actionable: true, shedActionable: true },
    );

    // The writable device is the only one PELS can actually turn off, so it must
    // be the one shed to relieve the overshoot.
    expect(result.shedSet.has('writable')).toBe(true);
    // The cap-less device must not consume the shed slot.
    expect(result.shedSet.has('unwritable')).toBe(false);
  });

  it('does not shed a cap-less target-bearing device even when it is the only candidate', async () => {
    const state = createPlanEngineState();
    const cycle = buildContext([capLessTargetBearing], -2);
    const result = await buildSheddingPlanForSpec(
      cycle,
      cycle,
      state,
      buildDeps(state, buildCapacityGuard()),
      { actionable: true, shedActionable: true },
    );

    // Nothing writable to shed: the cap-less device is excluded rather than
    // credited as phantom relief.
    expect(result.shedSet.size).toBe(0);
  });
});

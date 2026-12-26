import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import type { MeteredPlanInputDevice } from '../../lib/plan/planTypes';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { fixtureModeRead, fixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import { createPlanEngineState, getTestExecutionFacts } from '../utils/planEngineStateFixture';
import { buildPlanInputDevice } from '../utils/planTestUtils';

const NOW_MS = Date.UTC(2026, 0, 15, 12, 30);
const LIMIT_C = 19;
const REQUESTED_C = 22;
const LIMIT = { action: 'set_temperature' as const, temperature: LIMIT_C };
const SETTINGS = {
  capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' as const },
  limitKw: 20, marginKw: 0.2, periodMinutes: 60 as const,
};
const LADDER = {
  steps: [
    { id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 1000 }, { id: 'max', planningPowerW: 3000 },
  ],
};

const relay = (id: string, priority: number) => buildPlanInputDevice({
  id, name: id, deviceType: 'onoff', priority,
  binaryCapabilityId: 'onoff', binaryControl: { on: false }, currentDrawKw: 0, expectedPowerKw: 0.5,
});
const thermostat = (hasSwitch: boolean, currentTarget = LIMIT_C) => buildPlanInputDevice({
  id: 'waiting', name: 'waiting', deviceType: 'temperature', priority: 2,
  binaryCapabilityId: hasSwitch ? 'onoff' : undefined,
  ...(hasSwitch ? { binaryControl: { on: true } } : {}),
  currentTarget, currentTemperature: 18,
  targets: [{ id: 'target_temperature', value: currentTarget, unit: '°C', min: 5, max: 30, step: 0.5 }],
  currentDrawKw: 1, expectedPowerKw: 1, shedBehavior: LIMIT,
});

const waiting = {
  'an on/off device': () => relay('waiting', 2),
  'a stepped device that is off': () => buildPlanInputDevice({
    id: 'waiting', name: 'waiting', deviceType: 'onoff', priority: 2,
    binaryCapabilityId: 'onoff', binaryControl: { on: false }, currentDrawKw: 0,
    steppedLoadProfile: LADDER, selectedStepId: 'off',
  }),
  'a thermostat with a switch': () => thermostat(true),
  'a setpoint-only thermostat': () => thermostat(false),
} as const;
type Waiting = keyof typeof waiting;

/** One full plan with ample room, where the device under test was limited in the plan before. */
async function planWaiting(device: MeteredPlanInputDevice, otherUnconfirmed: boolean) {
  const devices = [relay('other', 1), device];
  const state = createPlanEngineState();
  state.shedDecisions.lastPlannedDeviceIds = new Set(['other', 'waiting']);
  state.shedDecisions.lastPlannedShedIds = new Set(['waiting']);
  state.shedDecisions.lastPlannedKeptIds = new Set(['other']);
  const { pendingBinaryCommands } = getTestExecutionFacts(state);
  if (otherUnconfirmed) {
    pendingBinaryCommands.other = {
      dispatchState: 'accepted', desired: true, startedMs: NOW_MS - 1_000, confirmationWindowMs: 90_000,
    };
  }
  const getShedBehavior = (id: string) => (
    id === 'waiting' && isTemperaturePlanDevice(device) ? LIMIT : { action: 'turn_off' as const });
  const plan = await new PlanBuilder({
    ...planBuilderWiring(),
    pendingBinaryCommandStore: createPendingBinaryCommandStore(pendingBinaryCommands, fixedConfirmationWindows),
    capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
    getCapacitySettings: () => configuredHardCap(SETTINGS),
    getPowerTracker: () => withCapacityPace({ lastTimestamp: NOW_MS, lastPowerW: 1000 }, SETTINGS, 12),
    getShedBehavior,
    prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
      getShedBehavior, modes: fixtureModeRead({ Home: { waiting: REQUESTED_C } }),
    }),
  }, state).buildDevicePlanSnapshot(devices);
  return plan.devices.find(({ id }) => id === 'waiting');
}

describe('a restore waits while another device has not confirmed its switch-on', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => vi.useRealTimers());

  it.each(Object.keys(waiting) as Waiting[])('%s waits', async (kind) => {
    expect(await planWaiting(waiting[kind](), true)).toMatchObject({
      plannedState: 'shed', reason: { code: 'waiting_for_other_devices' },
    });
  });

  it.each(Object.keys(waiting) as Waiting[])('%s resumes once nothing is unconfirmed', async (kind) => {
    expect((await planWaiting(waiting[kind](), false))?.plannedState).toBe('keep');
  });

  it.each([true, false])('a waiting thermostat stays held at its limit (switch: %s)', async (hasSwitch) => {
    expect(await planWaiting(thermostat(hasSwitch), true)).toMatchObject({
      plannedState: 'shed', shedAction: 'set_temperature', plannedTarget: LIMIT_C,
    });
  });

  it.each([true, false])('a thermostat not yet at its limit keeps being sent there (switch: %s)', async (hasSwitch) => {
    expect(await planWaiting(thermostat(hasSwitch, 20), true)).toMatchObject({
      plannedState: 'shed', shedAction: 'set_temperature', plannedTarget: LIMIT_C, reason: { code: 'capacity' },
    });
  });
});

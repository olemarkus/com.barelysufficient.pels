// The appliance's room question through the real plan builder and the plan
// read the appliance owner takes: with Capacity limit off the request still
// goes to the planner, a grid import target on gates it, and with no limit on
// at all it is admitted.
import { describe, expect, it } from 'vitest';
import { readApplianceGrid } from '../../lib/plan/applianceGridRead';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import type { ApplianceAdmissionRequest } from '../../lib/ports/appliance';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { createPlanEngineState } from '../utils/planEngineStateFixture';

const CAPACITY_OFF = {
  capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2,
  periodMinutes: 60,
} as const satisfies PowerLimitSettings;
const GRID_TARGET_ON: PowerLimitSettings = {
  ...CAPACITY_OFF, gridImportLimitKw: 10, gridImportCeiling: { kind: 'on', limitKw: 10, source: 'grid_import_limit' },
};

const roomRead = async (limits: PowerLimitSettings, drawKw: number) => {
  const nowMs = Date.now();
  const state = createPlanEngineState(nowMs - 3_600_000);
  const request: ApplianceAdmissionRequest = {
    deviceId: 'dw', name: 'Dishwasher', action: 'start', sinceMs: nowMs - 600_000, maximumW: 2000, limitedAtMs: null,
  };
  state.applianceAdmissions.submit([request], nowMs);
  const builder = new PlanBuilder({
    ...planBuilderWiring(),
    capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
    getCapacitySettings: () => configuredHardCap(limits),
    getPowerTracker: () => ({ buckets: {}, lastTimestamp: nowMs, lastPowerW: drawKw * 1000 }),
  }, state);
  const plan = await builder.buildDevicePlanSnapshot([]);
  // The plan service stamps the build time as it publishes the plan.
  return { request, room: readApplianceGrid({ ...plan, generatedAtMs: nowMs }, nowMs).room };
};

describe('appliance room through the plan builder', () => {
  it('gates on the grid import target with Capacity limit off', async () => {
    const tight = await roomRead(GRID_TARGET_ON, 8);
    expect(tight.room).toEqual({ kind: 'judged', verdicts: [{ request: tight.request, admitted: false }] });
    const roomy = await roomRead(GRID_TARGET_ON, 2);
    expect(roomy.room).toEqual({ kind: 'judged', verdicts: [{ request: roomy.request, admitted: true }] });
  });

  it('admits with no limit on at all', async () => {
    const unlimited = await roomRead(CAPACITY_OFF, 40);
    expect(unlimited.room).toEqual({ kind: 'judged', verdicts: [{ request: unlimited.request, admitted: true }] });
  });
});

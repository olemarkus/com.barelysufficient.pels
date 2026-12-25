import { describe, expect, it } from 'vitest';
import { readApplianceGrid } from '../../lib/plan/applianceGridRead';
import type { DevicePlan, PlanMeta } from '../../lib/plan/planTypes';
import type { ApplianceAdmissionRequest } from '../../lib/ports/appliance';
import { partialDouble } from '../helpers/partialDouble';

const MINUTE = 60_000;
const HOUR_START = Date.UTC(2026, 0, 10, 20);
const BUILT = HOUR_START + 40 * MINUTE;
const plan = (meta: Partial<Record<keyof PlanMeta | string, unknown>>, exhausted = false): DevicePlan => ({
  generatedAtMs: BUILT,
  meta: partialDouble<PlanMeta>({
    powerIsMeasured: true, capacitySoftLimitKw: 5, capacityPeriodMinutes: 60, ...meta,
  } as Partial<PlanMeta>),
  devices: [], inverterDecisions: [], chargingPhaseDecisions: [], storageReleases: [],
  ...(exhausted ? { lastResortExhausted: true as const } : {}),
});

const request: ApplianceAdmissionRequest = {
  deviceId: 'dw', name: 'Dishwasher', action: 'start', sinceMs: BUILT, maximumW: 2000, limitedAtMs: null,
};

describe('appliance grid read', () => {
  it('reads the verdicts of the plan built in this period, and its last resort', () => {
    const judgedPlan = { ...plan({}, true), applianceVerdicts: [{ request, admitted: true }] };
    expect(readApplianceGrid(judgedPlan, BUILT + 5 * MINUTE)).toEqual({
      room: { kind: 'judged', verdicts: [{ request, admitted: true }] }, lastResortExhausted: true,
    });
    expect(readApplianceGrid(plan({}), BUILT).room).toEqual({ kind: 'judged', verdicts: [] });
  });

  it('reads a quarter-hour period from its own boundaries', () => {
    const quarter = plan({ capacityPeriodMinutes: 15 });
    expect(readApplianceGrid(quarter, HOUR_START + 44 * MINUTE).room.kind).toBe('judged');
    expect(readApplianceGrid(quarter, HOUR_START + 45 * MINUTE).room).toEqual({ kind: 'unavailable' });
  });

  it('leaves the judgement to the plan with Capacity limit off, and reads no limit only under price-only control', () => {
    expect(readApplianceGrid(plan({ capacitySoftLimitKw: null }), BUILT).room).toEqual({ kind: 'judged', verdicts: [] });
    expect(readApplianceGrid(plan({ operatingMode: 'price_only', powerIsMeasured: false }), BUILT))
      .toEqual({ room: { kind: 'no_limit' }, lastResortExhausted: false });
  });

  it('reads nothing to start on without a measured plan for this period', () => {
    expect(readApplianceGrid(null, BUILT)).toEqual({ room: { kind: 'unavailable' }, lastResortExhausted: false });
    expect(readApplianceGrid(plan({ powerIsMeasured: false }), BUILT).room).toEqual({ kind: 'unavailable' });
    expect(readApplianceGrid(plan({ capacitySoftLimitKw: null, powerIsMeasured: false }), BUILT).room)
      .toEqual({ kind: 'unavailable' });
  });

  it('reads an earlier period as no judgement, its last resort included', () => {
    expect(readApplianceGrid(plan({}, true), HOUR_START + 60 * MINUTE))
      .toEqual({ room: { kind: 'unavailable' }, lastResortExhausted: false });
  });
});

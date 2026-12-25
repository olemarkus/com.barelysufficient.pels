import { describe, expect, it } from 'vitest';
import { readApplianceGrid } from '../../lib/plan/applianceGridRead';
import type { DevicePlan, PlanMeta } from '../../lib/plan/planTypes';
import { partialDouble } from '../helpers/partialDouble';

const MINUTE = 60_000;
const HOUR_START = Date.UTC(2026, 0, 10, 20);
const BUILT = HOUR_START + 40 * MINUTE;
const plan = (meta: Partial<Record<keyof PlanMeta | string, unknown>>, exhausted = false): DevicePlan => ({
  generatedAtMs: BUILT,
  meta: partialDouble<PlanMeta>({
    powerIsMeasured: true, capacitySoftLimitKw: 5, capacityPeriodMinutes: 60, budgetKWh: 5,
    capacityPeriodProjection: { kind: 'projected', projectedKWh: 3.8, overHardCap: false }, ...meta,
  } as Partial<PlanMeta>),
  devices: [], inverterDecisions: [], chargingPhaseDecisions: [], storageReleases: [],
  ...(exhausted ? { lastResortExhausted: true as const } : {}),
});

describe('appliance grid read', () => {
  it('reads the room the planner projects for the period the plan was built in', () => {
    const read = readApplianceGrid(plan({}, true), BUILT + 5 * MINUTE);
    expect(read.lastResortExhausted).toBe(true);
    expect(read.capacity).toMatchObject({ kind: 'room', periodEndMs: HOUR_START + 60 * MINUTE });
    expect(read.capacity.kind === 'room' && read.capacity.roomKWh).toBeCloseTo(1.2);
  });

  it('reads a quarter-hour period from its own boundaries', () => {
    expect(readApplianceGrid(plan({ capacityPeriodMinutes: 15 }), BUILT).capacity)
      .toMatchObject({ kind: 'room', periodEndMs: HOUR_START + 45 * MINUTE });
  });

  it('reads no limit with Capacity limit off, also on a silent meter, or price-only control', () => {
    expect(readApplianceGrid(plan({ capacitySoftLimitKw: null }), BUILT).capacity).toEqual({ kind: 'no_limit' });
    expect(readApplianceGrid(plan({ capacitySoftLimitKw: null, powerIsMeasured: false }), BUILT).capacity)
      .toEqual({ kind: 'no_limit' });
    expect(readApplianceGrid(plan({ operatingMode: 'price_only', powerIsMeasured: false }), BUILT).capacity)
      .toEqual({ kind: 'no_limit' });
  });

  it('reads nothing to start on without the planner judging this period', () => {
    expect(readApplianceGrid(null, BUILT)).toEqual({ capacity: { kind: 'unavailable' }, lastResortExhausted: false });
    expect(readApplianceGrid(plan({ powerIsMeasured: false }), BUILT).capacity).toEqual({ kind: 'unavailable' });
    expect(readApplianceGrid(plan({ capacityPeriodProjection: { kind: 'none' } }), BUILT).capacity)
      .toEqual({ kind: 'unavailable' });
  });

  it('reads an earlier period as no judgement, its last resort included', () => {
    expect(readApplianceGrid(plan({}, true), HOUR_START + 60 * MINUTE))
      .toEqual({ capacity: { kind: 'unavailable' }, lastResortExhausted: false });
  });
});

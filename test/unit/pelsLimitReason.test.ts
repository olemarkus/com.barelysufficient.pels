import { buildPelsStatus } from '../../lib/plan/pelsStatus';
import { PriceLevel } from '../../lib/price/priceLevels';
import { NEUTRAL_STARTUP_HOLD_REASON } from '../../lib/plan/restore/devices';
import type { DevicePlan } from '../../lib/plan/planTypes';
import { withTemperatureDiscriminant } from '../../lib/plan/planTypes';
import { PLAN_REASON_CODES, type DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { fixtureControlPosture, buildPlanMeta, withFixtureResidualKw, buildUnmeasuredPlanMeta } from '../utils/planTestUtils';

describe('pels status limit reason', () => {
  const baseDevice = {
    commandableNow: true,
    boostSupported: false,
    boostRequested: false,
    hasStandingDemand: true,
    surplusTracking: false,
    confirmedNotDrawing: false,
    id: 'dev-1',
    name: 'Living Room Heater',
    deviceType: 'temperature',
    isEvCharger: false,
    isBatteryOrSolar: false,
    storageHold: { kind: 'none' as const },
    currentState: 'on' as const,
    plannedState: 'shed',
    boostActive: false,
    currentTarget: 21,
    currentTemperature: 21,
    plannedTarget: 15,
    control: fixtureControlPosture({ controllable: true }),
    available: true,
    shedAction: 'set_temperature',
    shedTemperature: 15,
  } as const;

  const buildPlan = (params: {
    softLimitSource: 'capacity' | 'daily' | 'grid';
    reason: string | DeviceReason;
    headroomKw?: number;
    /** The producer-resolved flag; false = the unmeasured fail-closed build, which carries no headroom. */
    powerIsMeasured?: boolean;
  }): DevicePlan => ({
    meta: params.powerIsMeasured === false
      ? buildUnmeasuredPlanMeta({ totalKw: 4.2, softLimitKw: 6, softLimitSource: params.softLimitSource })
      : buildPlanMeta({
        totalKw: 4.2,
        softLimitKw: 6,
        softLimitSource: params.softLimitSource,
        headroomKw: params.headroomKw ?? 1.8,
      }),
    devices: [
      withFixtureResidualKw({ expectedPowerKw: 1, expectedPowerSource: 'default', currentDrawKw: 0,
        recordRestoreOnTargetApply: false,
        priceTargetShift: { kind: 'none' as const },
        binaryCommandPending: false,
        ...baseDevice,
        reason: typeof params.reason === 'string' ? fixtureDeviceReason(params.reason)! : params.reason,
      }),
    ],
    chargingPhaseDecisions: [],
    inverterDecisions: [],
    storageReleases: [],
  });

  it.each([
    ['capacity', 'hourly'],
    ['daily', 'daily'],
    ['grid', 'grid'],
  ] as const)('reports %s limit when a device is still shed in cooldown', (softLimitSource, expected) => {
    const plan = buildPlan({
      softLimitSource,
      reason: 'cooldown (shedding, 45s remaining)',
    });

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.limitReason).toBe(expected);
  });

  it.each([
    ['capacity', 'meter settling (45s remaining)'],
    ['capacity', 'cooldown (restore, 45s remaining)'],
    ['capacity', 'restore throttled'],
    ['capacity', NEUTRAL_STARTUP_HOLD_REASON],
    ['daily', 'meter settling (45s remaining)'],
    ['daily', 'cooldown (restore, 45s remaining)'],
    ['daily', 'restore throttled'],
    ['daily', NEUTRAL_STARTUP_HOLD_REASON],
  ] as const)('reports none for %s source when shed reason is "%s"', (softLimitSource, reason) => {
    const plan = buildPlan({
      softLimitSource,
      reason,
    });

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    // The held device still counts in devicesOff even though the reason is a
    // transient restore/settling hold, not the cap — this is exactly the pair
    // (devicesOff>0 + limitReason 'none') the per-home status copy must not
    // attribute to the cap (see homeLimitsStatus composeHomeLimitsStateLine).
    expect(status.limitReason).toBe('none');
    expect(status.devicesOff).toBe(1);
  });

  const statusOf = (plan: DevicePlan) => buildPelsStatus(plan, PriceLevel.NORMAL, Date.UTC(2026, 1, 7, 12, 0, 0), false);

  it.each([
    ['capacity', PLAN_REASON_CODES.gridImport, 'grid'],
    ['capacity', PLAN_REASON_CODES.dailyBudget, 'daily'],
    ['daily', PLAN_REASON_CODES.capacity, 'hourly'],
    ['grid', PLAN_REASON_CODES.dailyBudget, 'daily'],
  ] as const)('under the %s pace, a hold naming %s reports only that limit', (softLimitSource, code, expected) => {
    // The pace-setting limit holds nothing here: the one held device names its own limit.
    expect(statusOf(buildPlan({ softLimitSource, reason: { code } })).limitReason).toBe(expected);
  });

  it('names the grid import limit when it sets the pace and the house is over it', () => {
    expect(statusOf(buildPlan({ softLimitSource: 'grid', reason: 'keep', headroomKw: -0.4 })).limitReason)
      .toBe('grid');
  });

  it.each([
    ['the capacity limit and the daily budget', PLAN_REASON_CODES.capacity, PLAN_REASON_CODES.dailyBudget],
    ['the daily budget and the grid import limit', PLAN_REASON_CODES.dailyBudget, PLAN_REASON_CODES.gridImport],
    ['the capacity limit and the grid import limit', PLAN_REASON_CODES.capacity, PLAN_REASON_CODES.gridImport],
  ] as const)('reports both when %s each hold a device back', (_label, firstCode, secondCode) => {
    const plan = buildPlan({ softLimitSource: 'capacity', reason: { code: firstCode } });
    plan.devices.push({ ...plan.devices[0], id: 'dev-2', name: 'Hall Heater', reason: { code: secondCode } });

    expect(statusOf(plan).limitReason).toBe('both');
  });

  it('reports none when the only shed device is held off by its smart task or start policy', () => {
    // `nonCapacityHoldShed`: a deferred smart-task hour or "Only PELS starts this
    // device", and nothing else. No limit drives it (owner ruling, 2026-09-25).
    const plan = buildPlan({ softLimitSource: 'capacity', reason: 'waiting for cheaper hours' });
    plan.devices[0] = { ...plan.devices[0], nonCapacityHoldShed: true };

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.limitReason).toBe('none');
  });

  it.each(['capacity', 'daily'] as const)(
    'reports none for %s source when a smart task holds a device it lends authority to',
    (softLimitSource) => {
      // Power-limit control off: the task's hold carries its reason but no
      // `nonCapacityHoldShed`, and no limit drives it either.
      const plan = buildPlan({ softLimitSource, reason: { code: PLAN_REASON_CODES.deferredObjectiveAvoid } });

      const status = buildPelsStatus(
        plan,
        PriceLevel.NORMAL,
        Date.UTC(2026, 1, 7, 12, 0, 0),
        false,
      );

      expect(status.limitReason).toBe('none');
    },
  );

  it.each([
    ['capacity', PLAN_REASON_CODES.capacity],
    ['daily', PLAN_REASON_CODES.dailyBudget],
  ] as const)('reports none for %s source when a held device carries a %s reason', (softLimitSource, code) => {
    // The hold decides, not the wording: a device held only by its smart task or
    // start policy is not driven by any limit, whatever reason text it carries.
    const plan = buildPlan({ softLimitSource, reason: { code } });
    plan.devices[0] = { ...plan.devices[0], nonCapacityHoldShed: true };

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.limitReason).toBe('none');
  });

  it('reports none for the unmeasured fail-closed build, and publishes no measured figure for it', () => {
    const plan = buildPlan({
      softLimitSource: 'capacity',
      reason: 'keep',
      // No measurement this cycle: the meta carries no headroom at all, so the
      // status has nothing to read as a limit — and the persisted blob must
      // omit every measured figure rather than write a stand-in number an
      // automation could compare against (owner ruling 2026-09-02).
      powerIsMeasured: false,
    });

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.limitReason).toBe('none');
    expect(status.powerKnown).toBe(false);
    expect(status.powerNowKw).toBeNull();
    for (const key of ['headroomKw', 'shortfallBudgetHeadroomKw', 'hardCapHeadroomKw', 'controlledKw', 'uncontrolledKw']) {
      expect(status).not.toHaveProperty(key);
    }
  });

  it('does not count inactive EV devices as shed or active', () => {
    const plan: DevicePlan = {
      meta: buildPlanMeta({
        totalKw: 0.4,
        softLimitKw: 6,
        softLimitSource: 'capacity',
        headroomKw: 5.6}),
      devices: [
        withTemperatureDiscriminant(withFixtureResidualKw({ expectedPowerKw: 1, expectedPowerSource: 'default' as const, currentDrawKw: 0,
          recordRestoreOnTargetApply: false,
          priceTargetShift: { kind: 'none' as const },
          binaryCommandPending: false,
          id: 'ev-1',
          name: 'EV Charger',
          deviceType: 'onoff' as const,
          isEvCharger: true,
          isBatteryOrSolar: false,
          storageHold: { kind: 'none' as const },
          commandableNow: true,
          boostSupported: false,
          boostRequested: false,
          hasStandingDemand: true,
          surplusTracking: false,
          confirmedNotDrawing: false,
          currentState: 'off' as const,
          plannedState: 'inactive' as const,
          boostActive: false,
          control: fixtureControlPosture({ controllable: true }),
          available: true,
          reason: fixtureDeviceReason('inactive (charger is unplugged)')!,
        })),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.limitReason).toBe('none');
    expect(status.devicesOn).toBe(0);
    expect(status.devicesOff).toBe(0);
  });

  it('copies hard-cap shortfall fields into status', () => {
    const plan: DevicePlan = {
      meta: buildPlanMeta({
        totalKw: 7.2,
        softLimitKw: 4.8,
        softLimitSource: 'capacity',
        headroomKw: -2.4,
        capacityShortfall: true,
        shortfallBudgetThresholdKw: 6,
        shortfallBudgetHeadroomKw: -1.2,
        hardCapHeadroomKw: -1.2}),
      devices: [],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    const status = buildPelsStatus(
      plan,
      PriceLevel.NORMAL,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );

    expect(status.capacityShortfall).toBe(true);
    expect(status.shortfallBudgetThresholdKw).toBe(6);
    expect(status.shortfallBudgetHeadroomKw).toBe(-1.2);
    expect(status.hardCapHeadroomKw).toBe(-1.2);
  });

  // The status carries the level the PRICE SERVICE resolved; it no longer
  // re-derives one from the two raw flags plus a shape check of the combined
  // price blob (the #646 regression this used to pin — a V2 payload the check
  // did not understand collapsed the level to UNKNOWN and fired
  // `price_level_changed` spuriously — is gone with that check). Whether the
  // producer answers UNKNOWN is pinned at the producer, in
  // `test/integration/priceLevelSingleSeriesBuild.test.ts`.
  it.each([
    PriceLevel.CHEAP,
    PriceLevel.EXPENSIVE,
    PriceLevel.NORMAL,
    PriceLevel.UNKNOWN,
  ] as const)('carries the producer-resolved price level through to the status', (priceLevel) => {
    const plan = buildPlan({ softLimitSource: 'capacity', reason: 'keep' });
    const status = buildPelsStatus(
      plan,
      priceLevel,
      Date.UTC(2026, 1, 7, 12, 0, 0),
      false,
    );
    expect(status.priceLevel).toBe(priceLevel);
  });
});

describe('pels status effective dry-run posture (per-home Limits card)', () => {
  const emptyPlan: DevicePlan = {
    meta: buildPlanMeta({ totalKw: 0, softLimitKw: 6, headroomKw: 1 }),
    devices: [],
    chargingPhaseDecisions: [],
    inverterDecisions: [],
    storageReleases: [],
  };
  const statusWith = (dryRunEffective: boolean) => buildPelsStatus(
    emptyPlan,
    PriceLevel.NORMAL,
    1_745_000_000_000,
    dryRunEffective,
  );

  it('emits the posture every home supplies, whichever way it reads', () => {
    expect(statusWith(true).dryRunEffective).toBe(true);
    expect(statusWith(false).dryRunEffective).toBe(false);
  });

  it('always writes the key: a home without a posture is not expressible', () => {
    const persisted = JSON.parse(JSON.stringify(statusWith(false)));
    expect(Object.prototype.hasOwnProperty.call(persisted, 'dryRunEffective')).toBe(true);
  });
});

describe('pels status hourly usage', () => {
  it('stays the whole hour on a 15-minute capacity period', () => {
    const meta = buildPlanMeta({ capacityPeriodMinutes: 15, usedKWh: 1.2, hourUsedKWh: 3 });
    const status = buildPelsStatus(
      { meta, devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] },
      PriceLevel.NORMAL,
      1_745_000_000_000,
      false,
    );
    expect(status.hourlyUsageKwh).toBe(3);
  });
});

describe('pels status meter total (Limits "Power now")', () => {
  const drawPlan: DevicePlan = {
    meta: buildPlanMeta({ totalKw: 5.2, softLimitKw: 6, headroomKw: 0.8 }),
    devices: [],
    chargingPhaseDecisions: [],
    inverterDecisions: [],
    storageReleases: [],
  };
  const statusWith = (dryRunEffective: boolean) => buildPelsStatus(
    drawPlan,
    PriceLevel.NORMAL,
    1_745_000_000_000,
    dryRunEffective,
  );

  it('emits the meter total so a card renders Power now without per-device attribution', () => {
    expect(statusWith(true).totalKw).toBe(5.2);
    expect(statusWith(false).totalKw).toBe(5.2);
  });

  it('omits the total only when the plan was unmeasured — measurement, not home kind', () => {
    const status = buildPelsStatus(
      { meta: buildUnmeasuredPlanMeta({ totalKw: 5.2, softLimitKw: 6 }), devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] },
      PriceLevel.NORMAL,
      1_745_000_000_000,
      false,
    );
    expect(status.totalKw).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(JSON.parse(JSON.stringify(status)), 'totalKw')).toBe(false);
  });
});

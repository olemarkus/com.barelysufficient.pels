// A home battery as a ranked limiting candidate (owner ruling, 2026-10-06):
// its candidate and what it is spent for, the limit hold shedding's choice
// becomes, the credit split between pending relief and the storage term, and
// the restore hand-back.
import { buildStorageCandidate, resolveStorageSpend } from '../../lib/plan/shedding/storageCandidate';
import { selectShedDevices } from '../../lib/plan/shedding/selection';
import { resolvePendingShedRelief } from '../../lib/plan/shedding/pendingRelief';
import { resumeStorageAfterLimit, applyStorageLimits } from '../../lib/plan/battery/storageLimit';
import {
  sumWithheldKw,
  type StorageRelief,
} from '../../lib/plan/battery/storageRelief';
import { decideStorageReliefFixture as decideStorageRelief } from '../helpers/storageReliefFixture';
import type { StorageDecision } from '../../lib/planContract/storageDecision';
import { resolveStorageHandBack } from '../../lib/plan/restore/devices';
import type { StorageLeverState } from '../../lib/plan/planState';
import type { StorageSurplusOffer } from '../../lib/plan/planSurplusAbsorb';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import type { ShedCandidate, StorageShedCandidate } from '../../lib/plan/shedding/types';
import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { STORAGE_RELIEF_SETTLE_WINDOW_MS } from '../../lib/plan/battery/storageLadder';
import { buildMeasuredPower } from '../utils/planContextPowerFixture';
import { buildPlanDevice, buildPlanInputDevice } from '../utils/planTestUtils';

const NOW = 10_000_000;

/** The decisions the relief carries, by battery (`StorageStateSummary.decision`). */
const decisionsOf = (relief: StorageRelief): Map<string, StorageDecision> => new Map(relief.batteries.flatMap(
  (battery) => (battery.decision.kind === 'none' ? [] : [[battery.deviceId, battery.decision] as const]),
));
/** What restore and admission may not spend for the batteries, kW. */
const withheldKwOf = (relief: StorageRelief): number => sumWithheldKw(relief.batteries);
/** No willing device, and the house short of its pace: nothing offered to the battery. */
const NO_OFFERS: ReadonlyMap<string, StorageSurplusOffer> = new Map([
  ['battery', { availableW: -5000, demandAbove: 'none', addedBackW: 0, belowW: 0 }],
]);

const battery = (overrides: Partial<ObservedStorageInput> = {}): PlanInputDevice & { storage: ObservedStorageInput } => ({
  ...buildPlanInputDevice({
    id: 'battery',
    name: 'Battery',
    isBatteryOrSolar: true,
    commandAuthority: false,
    binaryControllable: false,
    currentDrawKw: 0,
    priority: 3,
  }),
  storage: {
    reading: 'observed',
    range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    handBackDeferred: false,
    signedPowerW: 0,
    observedAtMs: 0,
    claimHeld: false,
    admissible: true,
    powerLimitControl: true,
    verdict: 'unverified', sent: { kind: 'none' as const },
    deliveryCeilingW: 2500, canSetDischargePower: true, ownModeBalancesMeter: false,
    chargeCeilingW: 2500,
    ownModeGridCharge: { kind: 'observed' },
    ...overrides,
  },
});

const lever = (overrides: Partial<StorageLeverState> = {}): StorageLeverState => ({
  setpointW: 0,
  dischargeRaisedAtMs: 0, chargeIncreasedAtMs: 0,
  purpose: 'limit',
  increaseDecidedAtMs: NOW - 10 * 60_000,
  creditBaseW: 0,
  lastDecreaseAtMs: NOW - 10 * 60_000,
  chargeRaisedAtMs: NOW - 10 * 60_000,
  lastNeedAtMs: NOW,
  limitedChargeW: 0,
  stepW: 5,
  reading: { kind: 'read' },
  ...overrides,
});

const candidateFor = (
  device: PlanInputDevice & { storage: ObservedStorageInput },
  drawKw: number,
  held?: StorageLeverState,
): StorageShedCandidate => {
  const built = buildStorageCandidate(device, held, drawKw, false, NOW);
  if (typeof built === 'string') throw new Error(`expected a candidate, got ${built}`);
  return built;
};

const heater = (priority: number, kw: number, id = `heater-${priority}`): ShedCandidate => ({
  ...buildPlanInputDevice({ id, name: id, controllable: true, currentDrawKw: kw, priority }),
  kind: 'binary',
  priority,
  effectivePower: kw,
  recentlyRestored: false,
  unconfirmedRelief: false,
});

const CAPACITY = { code: PLAN_REASON_CODES.capacity };

describe('phase pass battery relief', () => {
  it('limits only the charge when asked, whatever the discharge could add', () => {
    const device = battery({ signedPowerW: 1500 });
    const built = buildStorageCandidate(device, undefined, 6, false, NOW, true);
    expect(built).toMatchObject({ kind: 'storage', effectivePower: 1.5 });
    const full = buildStorageCandidate(device, undefined, 6, false, NOW);
    expect(typeof full !== 'string' && full.effectivePower).toBeGreaterThan(1.5);
  });

  it('offers nothing charge-only from a battery that is already discharging', () => {
    expect(buildStorageCandidate(battery({ signedPowerW: -500 }), undefined, 6, false, NOW, true))
      .toBe('storage_nothing_to_release');
  });
});

describe('the battery candidate', () => {
  it('prices its whole ladder: its charge, then its discharge, bounded by the draw less half the deadband', () => {
    // Charging 2 kW in a house drawing 6 kW: 2 kW of charge and 2.5 kW of discharge.
    expect(candidateFor(battery({ signedPowerW: 2000 }), 6).effectivePower).toBeCloseTo(4.5);
    // Never into export: a house drawing 1 kW offers 0.9 kW.
    expect(candidateFor(battery(), 1).effectivePower).toBeCloseTo(0.9);
    expect(candidateFor(battery({ deliveryCeilingW: 900 }), 6).effectivePower).toBeCloseTo(0.9);
  });

  it('starts below a hold already decided: credited relief is never offered again', () => {
    // Held at 500 W of charge while it still charges 2 kW: 1.5 kW is pending relief.
    const held = candidateFor(battery({ signedPowerW: 2000 }), 6, lever({ setpointW: 500 }));
    expect(held.baseW).toBe(500);
    expect(held.effectivePower).toBeCloseTo(3);
  });

  it.each([
    ['not admissible (Managed off, simulation, claim lost)', { admissible: false }],
    ['a hand-back deferred', { handBackDeferred: true }],
    ['not responding', { verdict: 'not_responding' as const }],
    ['sign-inverted', { verdict: 'sign_inverted' as const }],
  ])('is not offered while %s', (_label, overrides) => {
    expect(buildStorageCandidate(battery(overrides), undefined, 6, false, NOW))
      .toBe('storage_not_drivable');
  });

  it('offers a re-probing battery without banking its relief', () => {
    expect(candidateFor(battery({ verdict: 'reprobing' }), 6).unconfirmedRelief).toBe(true);
  });

  it('banks nothing once it has not followed its limit within the credit\'s window', () => {
    const chosenAt = (atMs: number) => lever({ setpointW: -1300, lastNeedAtMs: atMs });
    expect(candidateFor(battery({ signedPowerW: 0 }), 6, chosenAt(NOW - 5_000)).unconfirmedRelief).toBe(false);
    expect(candidateFor(battery({ signedPowerW: 0 }), 6, chosenAt(NOW - STORAGE_RELIEF_SETTLE_WINDOW_MS)).unconfirmedRelief)
      .toBe(true);
    expect(candidateFor(battery({ signedPowerW: -1300 }), 6, chosenAt(NOW - STORAGE_RELIEF_SETTLE_WINDOW_MS)).unconfirmedRelief)
      .toBe(false);
  });

  it('is not offered when it could not visibly answer anything', () => {
    expect(buildStorageCandidate(battery(), undefined, 0.2, false, NOW))
      .toBe('storage_nothing_to_release');
  });
});

describe('spending the battery', () => {
  it('caps part of its charge for a deficit its charge covers', () => {
    const spend = resolveStorageSpend(candidateFor(battery({ signedPowerW: 2000 }), 6), 0.8);
    // The 0.8 kW deficit plus half the 200 W deadband: capped at 1.1 kW, no discharge.
    expect(spend).toEqual({ setpointW: 1100, reliefKw: 0.9, chargeReliefKw: 0.9 });
  });

  it('caps its charge and discharges in one decision for a deficit beyond its charge', () => {
    const spend = resolveStorageSpend(candidateFor(battery({ signedPowerW: 1000 }), 6), 2.2);
    expect(spend).toEqual({ setpointW: -1300, reliefKw: 2.3, chargeReliefKw: 1 });
  });

  it('asks at least a step it could visibly answer', () => {
    const spend = resolveStorageSpend(candidateFor(battery({ signedPowerW: -1500 }), 6, lever({ setpointW: -1500 })), 0.01);
    expect(spend?.setpointW).toBe(-1670);
  });

  it('caps additional discharge independently of the charge it can stop', () => {
    const cycling = candidateFor(battery({ signedPowerW: 1000 }), 6);
    expect(resolveStorageSpend(cycling, 2, 303)).toEqual({
      setpointW: -300, reliefKw: 1.3, chargeReliefKw: 1,
    });
    const supplying = candidateFor(battery({ signedPowerW: -1000 }), 6);
    expect(resolveStorageSpend(supplying, 2, 303)).toEqual({
      setpointW: -1300, reliefKw: 0.3, chargeReliefKw: 0,
    });
  });

  it('rounds up when the nearest step would cut into a reserved solar charge', () => {
    const charging = candidateFor(battery({
      signedPowerW: 1000,
      range: { minW: -2500, maxW: 2500, stepW: 100, excludeMinW: 0, excludeMaxW: 0 },
    }), 6);
    const bounded = { ...charging, effectivePower: 0.57 };
    expect(resolveStorageSpend(bounded, 1)).toEqual({
      setpointW: 500, reliefKw: 0.5, chargeReliefKw: 0.5,
    });
  });

  it('offers the full meter-following mode only when its maximum fits the need and the shared room', () => {
    const device = battery({ canSetDischargePower: false });
    const idle = candidateFor(device, 6);
    const ratedW = -device.storage.range.minW;
    expect(resolveStorageSpend(idle, ratedW / 1000 - 0.1)).toBeNull();
    expect(resolveStorageSpend(idle, ratedW / 1000, ratedW - 1)).toBeNull();
    expect(resolveStorageSpend(idle, ratedW / 1000, ratedW)).toMatchObject({ setpointW: -ratedW });
    expect(buildStorageCandidate(
      battery({ canSetDischargePower: false, deliveryCeilingW: ratedW - 1 }), undefined, 6, false, NOW,
    )).toBe('storage_nothing_to_release');
    const charging = candidateFor(battery({ canSetDischargePower: false, signedPowerW: 1000 }), 6);
    expect(resolveStorageSpend({ ...charging, effectivePower: 0.57 }, 1)).toBeNull();
    expect(resolveStorageSpend(charging, 0.4)).toEqual({
      setpointW: 0, reliefKw: 1, chargeReliefKw: 1,
    });
  });

  it('never asks past its ladder', () => {
    expect(resolveStorageSpend(candidateFor(battery(), 6), 10)).toEqual({
      setpointW: -2500, reliefKw: 2.5, chargeReliefKw: 0,
    });
  });
});

describe('the battery in the priority order', () => {
  const charging = (): StorageShedCandidate => candidateFor(battery({ signedPowerW: 2000 }), 6);

  it('last in the list (the default), it is limited first and covers the deficit alone', () => {
    const selection = selectShedDevices([charging(), heater(2, 2), heater(1, 2)], 1.5, CAPACITY, false, { kind: 'capacity', deficitKw: 1 });

    expect(selection.shedSet.size).toBe(0);
    expect(selection.storageSetpoints.get('battery')).toMatchObject({ setpointW: 400, banked: true });
    // The stopped charge is banked for pending relief, as a load's relief is.
    expect(selection.reliefByDevice.get('battery')?.creditedKw).toBeCloseTo(1.6);
  });

  it('first in the list, the devices below it are limited first and it discharges only for what they leave', () => {
    const candidates = [heater(5, 1, 'lamp'), heater(4, 2, 'heater'), { ...charging(), priority: 1 }];
    const selection = selectShedDevices(candidates, 4, CAPACITY, false, { kind: 'capacity', deficitKw: 1 });

    expect([...selection.shedSet]).toEqual(['lamp', 'heater']);
    // 1 kW left: covered by its charge alone.
    expect(selection.storageSetpoints.get('battery')).toMatchObject({ setpointW: 900, banked: true });
  });

  it('is never in the shed set: the executor never sees a shed for it', () => {
    const selection = selectShedDevices([charging()], 4, CAPACITY, true, { kind: 'capacity', deficitKw: 1 });
    expect(selection.shedSet.has('battery')).toBe(false);
    expect(selection.shedReasons.has('battery')).toBe(false);
  });

  it('a re-probing battery is still asked, but the next device sheds as without it', () => {
    const reprobing = candidateFor(battery({ signedPowerW: 2000, verdict: 'reprobing' }), 6);
    const selection = selectShedDevices([reprobing, heater(1, 2)], 1.5, CAPACITY, false, { kind: 'capacity', deficitKw: 1 });

    expect(selection.storageSetpoints.get('battery')).toMatchObject({ banked: false });
    expect([...selection.shedSet]).toEqual(['heater-1']);
    expect(selection.reliefByDevice.get('battery')).toEqual({ kind: 'electrical', creditedKw: 0 });
  });
});

describe('an unconfirmed battery PELS already holds', () => {
  it('is held where it is, unbanked, never asked deeper', () => {
    const held = lever({ setpointW: -1300, lastNeedAtMs: NOW - STORAGE_RELIEF_SETTLE_WINDOW_MS });
    const unanswered = candidateFor(battery({ signedPowerW: 0 }), 6, held);
    const selection = selectShedDevices([unanswered, heater(1, 2)], 1.5, CAPACITY, false, { kind: 'capacity', deficitKw: 1 });

    expect(selection.storageSetpoints.get('battery')).toMatchObject({ setpointW: -1300, banked: false });
    expect([...selection.shedSet]).toEqual(['heater-1']);
  });

  it('re-asserts a re-probing battery at its hold, never at a deeper reading', () => {
    const reprobing = candidateFor(battery({ signedPowerW: -1500, verdict: 'reprobing' }), 6, lever({ setpointW: -1300 }));
    const selection = selectShedDevices([reprobing], 1, CAPACITY, false, { kind: 'capacity', deficitKw: 1 });
    expect(selection.storageSetpoints.get('battery')).toMatchObject({ setpointW: -1300, banked: false });
  });

  it('opens no credit window and keeps when it was last banked', () => {
    const device = battery({ signedPowerW: 0 });
    const held = lever({ setpointW: -1300, lastNeedAtMs: NOW - 40_000, increaseDecidedAtMs: NOW - 40_000 });
    const relief = applyStorageLimits(
      decideStorageRelief([device], buildMeasuredPower({ drawKw: 6, headroomKw: -2 }), { battery: held },
        NO_OFFERS, NOW, 0),
      new Map([['battery', { setpointW: -1300, banked: false, storage: device.storage }]]), NOW,
    );
    expect(relief.levers.battery).toMatchObject({ lastNeedAtMs: NOW - 40_000, creditBaseW: 1300 });
    const next = decideStorageRelief(
      [device], buildMeasuredPower({ drawKw: 6, headroomKw: -2 }), relief.levers,
      NO_OFFERS, NOW + 5_000, 0,
    );
    expect(next.shed.netCreditKw).toBe(0);
  });
});

describe('the limit hold and its credit', () => {
  // A plan period that keeps its energy, so the limit alone asks for discharge.
  const held = (
    device: PlanInputDevice & { storage: ObservedStorageInput },
    levers: Record<string, StorageLeverState> = {},
  ): StorageRelief => {
    const keeping: PlanInputDevice & { storage: ObservedStorageInput } = {
      ...device,
      storage: {
        ...device.storage,
        continuousPlan: { setpointW: 0, validUntilMs: NOW + 3_600_000, reason: 'hold_energy', storesSurplus: false },
      },
    };
    return decideStorageRelief([keeping], buildMeasuredPower({ drawKw: 6, headroomKw: -2 }), levers, NO_OFFERS, NOW, 0);
  };

  it('turns the chosen setpoint into a limit hold with bounded relief', () => {
    const device = battery({ signedPowerW: 1000 });
    const relief = applyStorageLimits(held(device), new Map([['battery', { setpointW: -1300, banked: true, storage: device.storage }]]), NOW);

    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'setpoint', setpointW: -1300, stepW: 5 });
    expect(relief.levers.battery).toMatchObject({
      purpose: 'limit', setpointW: -1300, increaseDecidedAtMs: NOW, creditBaseW: 0, limitedChargeW: 1000,
    });
    // Restore may not spend the discharge it now holds.
    expect(withheldKwOf(relief)).toBeCloseTo(1.3);
  });

  it('splits the credit: the stopped charge is pending relief, the discharge is the storage term', () => {
    const device = battery({ signedPowerW: 1000 });
    const limited = applyStorageLimits(held(device), new Map([['battery', { setpointW: -1300, banked: true, storage: device.storage }]]), NOW);
    // Five seconds on the battery has not moved yet.
    const later = decideStorageRelief(
      [device], buildMeasuredPower({ drawKw: 6, headroomKw: -2.3 }), limited.levers, NO_OFFERS, NOW + 5_000, 0,
    );
    expect(later.shed.netCreditKw).toBeCloseTo(1.3);

    const latch = { powerW: 6000, decisions: new Map([['battery', [{ kind: 'electrical' as const, decidedAtMs: NOW, creditedKw: 1 }]]]), stepTargets: new Map() };
    const pending = resolvePendingShedRelief(latch, [device], 6000, NOW + 5_000, later.levers, { kind: 'capacity', deficitKw: 1 });
    expect(pending?.totalKw).toBeCloseTo(1);
    // Together exactly the 2.3 kW it was spent for, never a watt twice.
    expect((pending?.totalKw ?? 0) + later.shed.netCreditKw).toBeCloseTo(2.3);
  });

  it('keeps an earlier discharge\'s window when shedding deepens it while it settles', () => {
    const device = battery({ signedPowerW: -200 });
    const settling = { battery: lever({ setpointW: -1000, increaseDecidedAtMs: NOW - 20_000, creditBaseW: 0 }) };
    const relief = applyStorageLimits(held(device, settling), new Map([['battery', { setpointW: -2000, banked: true, storage: device.storage }]]), NOW);

    expect(relief.levers.battery).toMatchObject({ increaseDecidedAtMs: NOW - 20_000, creditBaseW: 0 });
  });

  it('credits nothing to pending relief for a battery PELS no longer holds', () => {
    const latch = { powerW: 6000, decisions: new Map([['battery', [{ kind: 'electrical' as const, decidedAtMs: NOW, creditedKw: 1 }]]]), stepTargets: new Map() };
    const pending = resolvePendingShedRelief(latch, [battery({ signedPowerW: 2000 })], 6000, NOW + 5_000, {}, { kind: 'capacity', deficitKw: 1 });
    expect(pending?.totalKw).toBe(0);
    expect(pending?.held.size).toBe(0);
  });

  it('opens no settle window for a hold that only caps the charge', () => {
    const device = battery({ signedPowerW: 2000 });
    const relief = applyStorageLimits(held(device), new Map([['battery', { setpointW: 400, banked: true, storage: device.storage }]]), NOW);

    expect(relief.levers.battery?.increaseDecidedAtMs).toBe(NOW - STORAGE_RELIEF_SETTLE_WINDOW_MS);
    expect(relief.batteries[0]).toMatchObject({ claim: 'charge_limit', heldBackChargeW: 1600 });
  });
});

describe('the restore hand-back', () => {
  const planBattery = (managed = true) => buildPlanDevice({
    id: 'battery', name: 'Battery', isBatteryOrSolar: true, controllable: managed, managed,
  });

  it('is the limit hold, which the lane sizes on the charge its own mode takes once handed back', () => {
    const limit = lever({ limitedChargeW: 2000 });
    expect(resolveStorageHandBack(planBattery(), { battery: limit })).toBe(limit);
  });

  it('is offered only for a read limit hold on a managed battery', () => {
    expect(resolveStorageHandBack(planBattery(), { battery: lever({ purpose: 'continuous' }) })).toBeNull();
    expect(resolveStorageHandBack(planBattery(), { battery: lever({ reading: { kind: 'unread', sinceMs: NOW } }) }))
      .toBeNull();
    expect(resolveStorageHandBack(planBattery(), {})).toBeNull();
  });

  it('resumes managed idle when the limit hold is restored', () => {
    const device = battery({ signedPowerW: 0, claimHeld: true });
    const relief = decideStorageRelief(
      [device], buildMeasuredPower({ drawKw: 1, headroomKw: 4 }), { battery: lever() },
      NO_OFFERS, NOW, 0,
    );
    const handedBack = resumeStorageAfterLimit(relief, new Set(['battery']), [device], NOW);

    expect(decisionsOf(handedBack).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: 0, restored: true });
    expect(handedBack.levers.battery).toMatchObject({ baseline: true });
    expect(handedBack.batteries[0]).toMatchObject({ claim: 'cover_house', setpointW: 0 });
  });
});

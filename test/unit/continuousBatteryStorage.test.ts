import { storageDischargeObservationsFixture, storageSurplusFixture as resolveStorageSurplus } from '../helpers/storageSurplusFixture';
import { describe, expect, it } from 'vitest';
import { decideStorageReliefFixture as decideStorageRelief } from '../helpers/storageReliefFixture';
import { resolveSurplusEligibility } from '../../lib/plan/planSurplusAbsorb';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { resolveStorageSurplus as readStorageSurplus } from '../../lib/plan/planBuilderSurplus';
import { StorageDeficitCover } from '../../lib/plan/battery/storageDeficitCover';
import { resumeStorageAfterLimit, applyStorageLimits, simulateFollowedHolds } from '../../lib/plan/battery/storageLimit';
import { buildStorageCandidate, resolveStorageSpend } from '../../lib/plan/shedding/storageCandidate';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import type { StorageLeverState } from '../../lib/plan/planState';
import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import { buildPlanInputDevice, resolveSurplusEligibilityForSpec } from '../utils/planTestUtils';
import { buildMeasuredPower } from '../utils/planContextPowerFixture';
import { drawMarginWFor } from '../../lib/plan/battery/storageLadder';

const NOW = 1_000_000;
const battery = (overrides: Partial<ObservedStorageInput> = {}, id = 'battery'): PlanInputDevice & { storage: ObservedStorageInput } => ({
  ...buildPlanInputDevice({ id, name: id, isBatteryOrSolar: true, commandAuthority: false, currentDrawKw: 0 }),
  storage: {
    reading: 'observed', range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    handBackDeferred: false, signedPowerW: 0, observedAtMs: 0, claimHeld: true, admissible: true,
    verdict: 'responding', sent: { kind: 'none' }, deliveryCeilingW: 2500, canSetDischargePower: true, ownModeBalancesMeter: false,
    chargeCeilingW: 2500, powerLimitControl: true,
    ownModeGridCharge: { kind: 'observed' },
    continuousPlan: { setpointW: 0, validUntilMs: NOW + 60_000, reason: 'hold_energy', storesSurplus: true },
    ...overrides,
  },
});
const offers = (ids = ['battery']) => new Map(ids.map(id => [id, {
  availableW: 0, addedBackW: 0, fundedChargeW: 0, demandAbove: 'none' as const,
}]));

/** The setpoint the lane sent the battery, and when. */
const sentAt = (setpointW: number, sentAtMs: number) => ({ kind: 'sent' as const, setpointW, sentAtMs });

describe('continuous battery execution decisions', () => {
  it('counts a meter-following discharge only after its own power reports supply', () => {
    const waiting = battery({
      canSetDischargePower: false,
      continuousPlan: { setpointW: -600, validUntilMs: NOW + 60_000, reason: 'supply_house', storesSurplus: false },
    });
    const power = buildMeasuredPower({ drawKw: 1.1 });
    const requested = decideStorageRelief([waiting], power, {}, offers(), NOW, 0);

    expect(requested.batteries[0].setpointW).toBeLessThan(0);
    expect(requested.shed).toEqual({ netCreditKw: 0, relieving: false, drawMarginKw: 0 });
    expect(simulateFollowedHolds([waiting], requested.levers).undeliveredW).toBe(0);

    const supplying = { ...waiting, storage: { ...waiting.storage, signedPowerW: -800 } };
    const exporting = buildMeasuredPower({ drawKw: -0.5 });
    const followed = decideStorageRelief([supplying], exporting, requested.levers, offers(), NOW + 1000, 0);
    expect(followed.batteries[0].setpointW).toBe(-200);
    expect(followed.shed).toEqual({ netCreditKw: 0, relieving: true, drawMarginKw: 0.1 });
  });

  it('restores a limit to managed idle, and covers the house after the price period ends', () => {
    const native = battery();
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 3 });
    const original = decideStorageRelief([native], power, {}, offers(), NOW, 0);
    const limited = applyStorageLimits(original,
      new Map([['battery', { setpointW: -1000, banked: true, storage: native.storage }]]), NOW);
    const supplying = battery({ signedPowerW: -1000,
      continuousPlan: { setpointW: -1000, validUntilMs: NOW + 60_000, reason: 'supply_house', storesSurplus: true },
    });
    const resumed = resumeStorageAfterLimit(limited, new Set(['battery']), [supplying], NOW + 1000);
    expect(resumed.batteries[0].decision).toMatchObject({ kind: 'setpoint', setpointW: 0, restored: true });
    // The limit raised the discharge at NOW: the next raise waits for the battery to answer it.
    const released = decideStorageRelief([battery({ signedPowerW: -1000, continuousPlan: undefined })],
      power, resumed.levers, offers(), NOW + 10_000, 0);
    // 3 kW from the grid with the battery supplying 1 kW: up to its 2.5 kW ceiling.
    expect(released.batteries[0]).toMatchObject({ claim: 'cover_house', decision: { kind: 'setpoint', setpointW: -2500 } });
  });

  it('opens a fresh discharge credit after a long zero hold without extending an unanswered window', () => {
    const until = NOW + 600_000;
    const hold = { setpointW: 0, validUntilMs: until, reason: 'hold_energy' as const, storesSurplus: true };
    const supply = { setpointW: -500, validUntilMs: until, reason: 'supply_house' as const, storesSurplus: true };
    // Supply follows the house's measured draw, less the 100 W response margin.
    // The battery reports every cycle, and has not followed: it reads 0 W each time.
    const idle = decideStorageRelief([battery({ continuousPlan: hold, observedAtMs: NOW })],
      buildMeasuredPower(), {}, offers(), NOW, 0);
    const supplying = decideStorageRelief([battery({ continuousPlan: supply, observedAtMs: NOW + 60_000 })],
      buildMeasuredPower({ drawKw: 1.1 }), idle.levers, offers(), NOW + 60_000, 0);
    expect(supplying.batteries[0].setpointW).toBe(-1000);
    expect(supplying.shed.netCreditKw).toBe(1);
    expect(supplying.levers.battery.increaseDecidedAtMs).toBe(NOW + 60_000);
    const deeper = decideStorageRelief([battery({ continuousPlan: supply, observedAtMs: NOW + 70_000 })],
      buildMeasuredPower({ drawKw: 1.6 }), supplying.levers, offers(), NOW + 70_000, 0);
    expect(deeper.batteries[0].setpointW).toBe(-1500);
    expect(deeper.levers.battery.increaseDecidedAtMs).toBe(NOW + 60_000);
    const unanswered = decideStorageRelief([battery({ continuousPlan: supply, observedAtMs: NOW + 91_000 })],
      buildMeasuredPower({ drawKw: 2.1 }), deeper.levers, offers(), NOW + 91_000, 0);
    expect(unanswered.shed.netCreditKw).toBe(0);
    // Delivering 1.5 kW, the meter shows 0.6 kW: the house still draws 2.1 kW.
    const delivered = decideStorageRelief([battery({ signedPowerW: -1500, continuousPlan: supply, observedAtMs: NOW + 91_000 })],
      buildMeasuredPower({ drawKw: 0.6 }), deeper.levers, offers(), NOW + 91_000, 0);
    expect(delivered.shed.netCreditKw).toBe(0.5);
  });

  it('supplies what the house draws when that is more than the period forecast', () => {
    const supply = { setpointW: -900, validUntilMs: NOW + 60_000, reason: 'supply_house' as const, storesSurplus: true };
    const setpointAt = (drawKw: number, overrides: Partial<ObservedStorageInput> = {}) => decideStorageRelief(
      [battery({ continuousPlan: supply, ...overrides })], buildMeasuredPower({ drawKw }), {}, offers(), NOW, 0,
    ).batteries[0].setpointW;
    // An oven on top of a 0.9 kW forecast: the battery covers it, less the 100 W response margin.
    expect(setpointAt(3)).toBe(-2500);
    expect(setpointAt(2)).toBe(-1900);
    // A house that draws less than forecast gets only what it draws.
    expect(setpointAt(0.5)).toBe(-400);
    // The delivery ceiling, which carries the reserve, still bounds it.
    expect(setpointAt(3, { deliveryCeilingW: 1200 })).toBe(-1200);
  });

  it('retains a zero-watt hold between windows, including a full battery', () => {
    const result = decideStorageRelief([battery({ chargeCeilingW: 0 })], buildMeasuredPower(), {}, offers(), NOW, 0);
    expect(result.batteries[0].decision).toEqual({ kind: 'setpoint', setpointW: 0, stepW: 5 });
    expect(result.levers.battery.purpose).toBe('continuous');
  });

  it('never invents capacity discharge when a charging window has no room', () => {
    const result = decideStorageRelief([battery({
      continuousPlan: { setpointW: 2000, validUntilMs: NOW + 60_000, reason: 'charge_grid' },
    })], buildMeasuredPower({ headroomKw: 0 }), {}, offers(), NOW, 0);
    expect(result.batteries[0].setpointW).toBe(0);
    expect(result.levers.battery.purpose).toBe('continuous');
  });

  it('bounds economic discharge to actual house import and the configured reserve ceiling', () => {
    const input = battery({ continuousPlan: { setpointW: -2500, validUntilMs: NOW + 60_000, reason: 'supply_house', storesSurplus: true } });
    const power = buildMeasuredPower({ drawKw: 0.5 });
    expect(decideStorageRelief([input], power, {}, offers(), NOW, 0).batteries[0].setpointW).toBe(-400);
    const reserved = battery({
      deliveryCeilingW: 0,
      continuousPlan: { setpointW: -2500, validUntilMs: NOW + 60_000, reason: 'supply_house', storesSurplus: true },
    });
    expect(decideStorageRelief([reserved], power, {}, offers(), NOW, 0).batteries[0].setpointW).toBe(0);
  });

  describe('measured deficit in a hold period', () => {
    const cover = {
      reason: 'hold_energy', setpointW: 0, validUntilMs: NOW + 60_000, storesSurplus: false, deficitDischargeCeilingW: 2000,
    } as const;
    const importing = buildMeasuredPower({ drawKw: 1.1 });

    it('covers only measured import and keeps the hold otherwise', () => {
      const device = battery({ continuousPlan: cover, deliveryCeilingW: 625 });
      const result = decideStorageRelief([device], importing, {}, offers(), NOW, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: -625, claim: 'plan_supply' });
      expect(result.levers.battery.continuousReason).toBe('supply_house');
      expect(decideStorageRelief([device], buildMeasuredPower({ drawKw: 0.2 }), {}, offers(), NOW, 0)
        .batteries[0]).toMatchObject({ setpointW: 0, claim: 'plan_wait' });
      expect(decideStorageRelief([device], buildMeasuredPower({ drawKw: -1 }), {}, offers(), NOW, 0)
        .batteries[0]).toMatchObject({ setpointW: 0, claim: 'plan_wait' });
    });

    it('bounds measured deficit cover by the owner’s economic discharge ceiling', () => {
      const device = battery({ continuousPlan: { ...cover, deficitDischargeCeilingW: 375 } });
      const result = decideStorageRelief([device], importing, {}, offers(), NOW, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: -375, claim: 'plan_supply' });
    });

    it('supplies only the import left by a scheduled battery, even if the hold has higher priority', () => {
      const hold = { ...battery({ continuousPlan: cover }, 'hold'), priority: 1 };
      const plan = { ...battery({
        continuousPlan: { reason: 'supply_house', setpointW: -500, validUntilMs: cover.validUntilMs, storesSurplus: false },
        deliveryCeilingW: 500,
      }, 'scheduled'), priority: 2 };
      const result = decideStorageRelief([hold, plan], importing, {}, offers(['hold', 'scheduled']), NOW, 0);
      expect(result.levers.scheduled.setpointW).toBe(-500);
      expect(result.levers.hold.setpointW).toBe(-500);
    });

    it('waits while another battery is charging, has a pending charge or is scheduled to start', () => {
      const covering = battery({ continuousPlan: cover }, 'a');
      const otherBatteries = [
        battery({ signedPowerW: 400 }, 'b'),
        battery({ sent: sentAt(400, NOW - 1000) }, 'b'),
        battery({ continuousPlan: { reason: 'charge_grid', setpointW: 400, validUntilMs: NOW + 60_000 } }, 'b'),
      ];
      for (const other of otherBatteries) {
        const result = decideStorageRelief([covering, other], importing, {}, offers(['a', 'b']), NOW, 0);
        expect(result.levers.a.setpointW).toBe(0);
      }
    });

    it('waits when a later battery can start storing solar during the same cycle', () => {
      const covering = battery({ continuousPlan: cover }, 'a');
      const storing = battery({}, 'b');
      const solar = offers(['a', 'b']);
      solar.set('b', { availableW: 600, addedBackW: 0, fundedChargeW: 500, demandAbove: 'none' });
      const result = decideStorageRelief([covering, storing], importing, {}, solar, NOW, 0);
      expect(result.levers.b.setpointW).toBe(500);
      expect(result.levers.a.setpointW).toBe(0);
    });

    it('does not replace a pending discharge while a cut is on its way', () => {
      const covering = battery({ continuousPlan: cover }, 'a');
      const stopping = battery({ sent: sentAt(-1000, NOW - 5000) }, 'b');
      const result = decideStorageRelief([covering, stopping], importing, {}, offers(['a', 'b']), NOW, 0);
      expect(result.levers.b.setpointW).toBe(0);
      expect(result.levers.a.setpointW).toBe(0);
    });

    it('does not spend import the meter will show only after another battery stops discharging', () => {
      const covering = battery({ continuousPlan: cover }, 'a');
      const stopping = battery({ signedPowerW: -1000 }, 'b');
      const fromMeter = buildMeasuredPower({ drawKw: 0.1 });
      const result = decideStorageRelief([covering, stopping], fromMeter, {}, offers(['a', 'b']), NOW, 0);
      expect(result.levers.b.setpointW).toBe(0);
      expect(result.levers.a.setpointW).toBe(0);
    });

    it('keeps settled cover while a scheduled peer reduces its discharge', () => {
      const covering = battery({ continuousPlan: cover, signedPowerW: -1000, observedAtMs: NOW }, 'a');
      const peer = battery({
        signedPowerW: -1000, observedAtMs: NOW, deliveryCeilingW: 500,
        continuousPlan: { reason: 'supply_house', setpointW: -500, validUntilMs: cover.validUntilMs, storesSurplus: false },
      }, 'b');
      const result = decideStorageRelief([covering, peer], buildMeasuredPower({ drawKw: 1.1, sampledAtMs: NOW }),
        {}, offers(['a', 'b']), NOW, 0);

      expect(result.levers.b.setpointW).toBe(-500);
      expect(result.levers.a.setpointW).toBe(-1000);
    });

    it.each(['missing', 'absent'])('does not replace an unread peer’s unsettled discharge when %s', (carrier) => {
      const peer = battery({ continuousPlan: cover }, 'b');
      const first = decideStorageRelief([peer], importing, {}, offers(['b']), NOW, 0);
      const covering = battery({ continuousPlan: cover }, 'a');
      const missing = { ...peer, storage: {
        reading: 'missing', handBackDeferred: false, claimHeld: true, admissible: true,
      } } as const;
      const devices = carrier === 'missing' ? [covering, missing] : [covering];
      const stopped = decideStorageRelief(devices, importing, first.levers, offers(['a', 'b']), NOW + 1000, 0);
      const waiting = decideStorageRelief(devices, importing, stopped.levers, offers(['a', 'b']), NOW + 2000, 0);

      expect(stopped.levers.b.setpointW).toBe(0);
      expect(stopped.levers.a.setpointW).toBe(0);
      expect(waiting.levers.a.setpointW).toBe(0);

      // A claimed battery may be missing even before the planner has a hold
      // for it (for example after a restart).
      const recovering = decideStorageRelief([covering, missing], importing, {}, offers(['a', 'b']), NOW, 0);
      expect(recovering.levers.a.setpointW).toBe(0);

      const returned = decideStorageRelief([covering, battery({}, 'b')], importing, waiting.levers,
        offers(['a', 'b']), NOW + 3000, 0);
      expect(returned.levers.a.setpointW).toBe(-1000);
    });

    it('keeps both Auto batteries through small readings and stops cover for a funded peer charge', () => {
      const auto = {
        continuousPlan: { ...cover, storesSurplus: true, deficitDischargeCeilingW: 2500 },
        ownModeBalancesMeter: true,
      };
      const before = [battery(auto, 'a'), battery(auto, 'b')];
      const initial = decideStorageRelief(before, importing, {}, offers(['a', 'b']), NOW, 0);
      const quiet = before.map(device => ({ ...device, storage: {
        ...device.storage, signedPowerW: 5, sent: { kind: 'own_mode', sentAtMs: NOW } as const,
      } }));
      const balanced = buildMeasuredPower({ drawKw: 0, headroomKw: 4 });
      const follow = decideStorageRelief(quiet, balanced, initial.levers, offers(['a', 'b']), NOW + 1000, 0);
      expect(follow.levers.a.ownMode).toBe(true);
      expect(follow.levers.b.ownMode).toBe(true);

      const solar = offers(['a', 'b']);
      solar.set('b', { availableW: 600, addedBackW: 0, fundedChargeW: 500, demandAbove: 'none' });
      const charging = decideStorageRelief(quiet, balanced, follow.levers, solar, NOW + 2000, 0);
      expect(charging.levers.a).toMatchObject({ setpointW: 0 });
      expect(charging.levers.a.ownMode).toBeUndefined();
      expect(charging.levers.b).toMatchObject({ setpointW: 500 });
    });

    it('waits for an earlier positive actuator delta and ignores a target already on the meter', () => {
      const covering = battery({ continuousPlan: cover }, 'a');
      const peer = battery({}, 'b');
      const footprint = { kind: 'unknown' } as const;
      const stage = new StorageDeficitCover(
        [covering, peer], {}, offers(['a', 'b']),
        { headroomW: 1000, netImportW: 1100, sampledAtMs: NOW }, NOW, { kind: 'off' },
      );
      stage.record(peer.id, peer.storage, footprint, 500, 0);
      expect(stage.ceilings(covering.storage, undefined, footprint).setpointW).toBe(2000);

      stage.record(peer.id, peer.storage, footprint, 500, 500);
      expect(stage.ceilings(covering.storage, undefined, footprint).setpointW).toBe(0);
    });

    it.each([-1, 0])('keeps solar charging in priority order with net power of %s kW', (drawKw) => {
      const first = { ...battery({ continuousPlan: { ...cover, storesSurplus: true } }, 'a'), priority: 1 };
      const second = { ...battery({}, 'b'), priority: 2 };
      const solar = offers(['a', 'b']);
      for (const id of solar.keys()) solar.set(id, { availableW: 1000, addedBackW: 0, fundedChargeW: 900, demandAbove: 'none' });
      const power = buildMeasuredPower({ drawKw, headroomKw: 0.65 });
      const result = decideStorageRelief([first, second], power, {}, solar, NOW, 0);
      expect(result.levers.a.setpointW).toBe(550);
      expect(result.levers.b.setpointW).toBe(0);
    });

    it('does not start covering on a phase with no export room', () => {
      const device = { ...battery({ continuousPlan: cover }), phaseFootprint: { kind: 'single', phase: 'L1' } } as const;
      const power = buildMeasuredPower({
        drawKw: 2,
        phase: { kind: 'on', phases: [
          { phase: 'L1', drawKw: -2, targetKw: 2, roomKw: 4, breached: false, exportBreached: false, exportExcessKw: 0 },
          { phase: 'L2', drawKw: 2, targetKw: 3, roomKw: 1, breached: false, exportBreached: false, exportExcessKw: 0 },
          { phase: 'L3', drawKw: 2, targetKw: 3, roomKw: 1, breached: false, exportBreached: false, exportExcessKw: 0 },
        ] },
      });
      expect(decideStorageRelief([device], power, {}, offers(), NOW, 0).levers.battery.setpointW).toBe(0);
    });

    it('stops a measured-deficit discharge when the battery becomes unread', () => {
      const device = battery({ continuousPlan: cover });
      const first = decideStorageRelief([device], importing, {}, offers(), NOW, 0);
      const missing = { ...device, storage: {
        reading: 'missing', handBackDeferred: false, claimHeld: true, admissible: true,
      } } as const;
      const result = decideStorageRelief([missing], importing, first.levers, offers(), NOW + 1000, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: 0, claim: 'plan_wait', withheldW: 1000 });
    });
  });

  describe('measured export in a supply or hold period', () => {
    const supply = (storesSurplus: boolean, setpointW = -2500) => (
      { setpointW, validUntilMs: NOW + 60_000, reason: 'supply_house' as const, storesSurplus }
    );
    const exporting = buildMeasuredPower({ drawKw: -1, headroomKw: 10 });
    const offer = (availableW: number, fundedChargeW = Math.max(0, availableW - 100)) => new Map([['battery', {
      availableW, addedBackW: 0, fundedChargeW, demandAbove: 'none' as const,
    }]]);

    const allocateExport = (devices: PlanInputDevice[], watts: number, levers: Record<string, StorageLeverState> = {}, nowTs = NOW) => {
      const power = buildMeasuredPower({ drawKw: -watts / 1000, headroomKw: 10, sampledAtMs: nowTs });
      const eligible = resolveSurplusEligibility(
        [], createPlanEngineState(nowTs), power.drawKw, 0,
        readStorageSurplus(devices, levers, power, storageDischargeObservationsFixture(devices), nowTs), nowTs, power.phase,
      );
      return decideStorageRelief(devices, power, levers, eligible.storageOffers(), nowTs, 0);
    };

    it('shares a sudden export across continuous batteries in priority order', () => {
      const devices = [
        { ...battery({ chargeCeilingW: 1000 }, 'first'), priority: 1 },
        { ...battery({ chargeCeilingW: 800 }, 'second'), priority: 2 },
        { ...battery({}, 'third'), priority: 3 },
      ];
      const result = allocateExport(devices, 2490);
      expect(result.batteries.map(({ setpointW }) => setpointW)).toEqual([1000, 800, 590]);
    });

    it('funds opportunistic solar once across pending and reflected meter samples', () => {
      const exportW = 1625;
      const devices = ['first', 'second', 'third'].map((id, index) => ({
        ...battery({ observedAtMs: NOW, chargeCeilingW: 600 }, id), priority: index + 1,
        phaseFootprint: { kind: 'single' as const, phase: 'L1' as const },
      }));
      const targets = (result: ReturnType<typeof allocateExport>) => result.batteries.map(({ setpointW }) => setpointW);
      const first = allocateExport(devices, exportW);
      const funded = targets(first);
      const chargeW = funded.reduce((sum, watts) => sum + watts, 0);
      expect(funded.every(watts => watts > 0)).toBe(true);
      expect(chargeW).toBeGreaterThan(0);
      expect(chargeW).toBeLessThanOrEqual(exportW - drawMarginWFor(devices[0].storage));

      const pending = devices.map(device => ({
        ...device, storage: {
          ...device.storage, sent: sentAt(first.levers[device.id].setpointW, NOW + 1),
        },
      }));
      const second = allocateExport(pending, exportW, first.levers, NOW + 5000);
      expect(targets(second)).toEqual(funded);

      const answeredAt = NOW + 11_000;
      const answered = pending.map(device => ({
        ...device, storage: {
          ...device.storage, signedPowerW: first.levers[device.id].setpointW, observedAtMs: answeredAt,
        },
      }));
      const third = allocateExport(answered, exportW - chargeW, second.levers, answeredAt);
      expect(targets(third)).toEqual(funded);
    });

    it.each([
      { exportW: 1625, observedW: 0, previousW: 1525, elapsedMs: 5_000, expectedW: 1525, targetW: 1525 },
      { exportW: 100, observedW: 0, previousW: 1525, elapsedMs: 10_000, expectedW: 1525, targetW: 1525 },
      { exportW: 100, observedW: 0, previousW: 1475, elapsedMs: 10_000, expectedW: 1475, targetW: 1475 },
      { exportW: 100, observedW: 800, previousW: 1525, elapsedMs: 15_000, expectedW: 1525, targetW: 825 },
      { exportW: 3000, observedW: 0, previousW: 1525, elapsedMs: 15_000, expectedW: 2900, targetW: 1525 },
      { exportW: -300, observedW: 0, previousW: 1525, elapsedMs: 10_000, expectedW: 0, targetW: 0 },
      { exportW: 100, observedW: 0, previousW: 1525, elapsedMs: 61_001, expectedW: 0, targetW: 0 },
    ])('retains only the pending solar commitment at export $exportW W, observed $observedW W after $elapsedMs ms', (scenario) => {
      const { exportW, observedW, previousW, elapsedMs, expectedW, targetW } = scenario;
      const storage = battery({
        continuousPlan: { reason: 'hold_energy', setpointW: 0, storesSurplus: true, validUntilMs: NOW + 120_000 },
        observedAtMs: NOW,
      });
      const first = allocateExport([storage], 1625);
      expect(first.levers.battery.setpointW).toBe(1525);
      const previous = { battery: { ...first.levers.battery, setpointW: previousW } };
      const pending = { ...storage, priority: 3, storage: {
        ...storage.storage, sent: sentAt(1525, NOW + 1), signedPowerW: observedW,
        observedAtMs: observedW > 0 ? NOW + elapsedMs : NOW,
      } };
      const higher = { ...battery({}, 'higher'), priority: 1 };
      const tank = buildPlanInputDevice({
        id: 'tank', priority: 2, deviceType: 'temperature', currentTemperature: 50,
        currentDrawKw: 0, expectedPowerKw: 1,
        targets: [{ id: 'target_temperature', value: 20, unit: 'C', min: 0, max: 95, step: 0.5 }],
      });
      const devices = [higher, tank, pending];
      const nowTs = NOW + elapsedMs;
      const power = buildMeasuredPower({ drawKw: -exportW / 1000, headroomKw: 10, sampledAtMs: nowTs });
      const state = createPlanEngineState(nowTs);
      const allocated = resolveSurplusEligibilityForSpec({
        devices, state, signedNetKw: power.drawKw, inferredSurplusKw: 0,
        storage: readStorageSurplus(devices, previous, power, storageDischargeObservationsFixture(devices), nowTs),
        excludeIds: new Set(), getConfig: () => ({ enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusLiftC: 2 }),
        nowTs,
      });
      const result = decideStorageRelief(devices, power, previous, allocated, nowTs, 0);
      // Partial reported charge can be reassigned at its ranked turn. The
      // outstanding, unreported portion cannot fund new demand.
      expect(result.levers.battery.setpointW + result.levers.higher.setpointW).toBe(expectedW);
      expect(result.levers.battery.setpointW).toBe(targetW);
      expect(state.surplusEligibilityByDevice.tank).toBeUndefined();
    });

    it('preserves a running surplus device while an unanswered solar command is already on the meter', () => {
      const storage = battery();
      const first = allocateExport([storage], 1625);
      const pending = { ...storage, storage: {
        ...storage.storage, sent: sentAt(1525, NOW + 1), observedAtMs: NOW,
      } };
      const tank = buildPlanInputDevice({
        id: 'tank', priority: 2, deviceType: 'temperature', currentTemperature: 50,
        currentDrawKw: 1, expectedPowerKw: 1,
        targets: [{ id: 'target_temperature', value: 20, unit: 'C', min: 0, max: 95, step: 0.5 }],
      });
      const nowTs = NOW + 10_000;
      const state = createPlanEngineState(nowTs);
      state.surplusEligibilityByDevice.tank = { eligible: true, sinceMs: NOW - 60_000 };
      const power = buildMeasuredPower({ drawKw: -0.1, headroomKw: 10, sampledAtMs: nowTs });
      const devices = [tank, pending];
      const allocated = resolveSurplusEligibilityForSpec({
        devices, state, signedNetKw: power.drawKw, inferredSurplusKw: 0,
        storage: readStorageSurplus(devices, first.levers, power, storageDischargeObservationsFixture(devices), nowTs),
        excludeIds: new Set(), getConfig: () => ({ enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusLiftC: 2 }),
        nowTs,
      });
      expect(state.surplusEligibilityByDevice.tank?.eligible).toBe(true);
      expect(allocated.get(pending.id)?.fundedChargeW).toBe(1525);
    });

    it('stops retaining an outstanding solar target when the active period declines solar storage', () => {
      const storage = battery();
      const first = allocateExport([storage], 1625);
      const revoked = { ...storage, storage: {
        ...storage.storage, sent: sentAt(1525, NOW + 1), observedAtMs: NOW,
        continuousPlan: { setpointW: 0, validUntilMs: NOW + 60_000, reason: 'hold_energy' as const, storesSurplus: false },
      } };
      const next = allocateExport([revoked, battery({}, 'peer')], 1625, first.levers, NOW + 10_000);
      expect(next.batteries.map(({ setpointW }) => setpointW)).toEqual([0, 0]);
    });

    it.each([
      { batteryRank: 1, tankRank: 2, fundedW: 1525, tankClaims: false, phaseLimited: false },
      { batteryRank: 2, tankRank: 1, fundedW: 525, tankClaims: true, phaseLimited: false },
      { batteryRank: 1, tankRank: 2, fundedW: 1350, tankClaims: false, phaseLimited: true },
      { batteryRank: 2, tankRank: 1, fundedW: 350, tankClaims: true, phaseLimited: true },
    ])('funds new opportunistic charge at battery rank $batteryRank (phase limit $phaseLimited)', (scenario) => {
      const { batteryRank, tankRank, fundedW, tankClaims, phaseLimited } = scenario;
      const footprint = { kind: 'single', phase: 'L1' } as const;
      const storage = { ...battery(), priority: batteryRank, phaseFootprint: footprint };
      const tank = buildPlanInputDevice({
        id: 'tank', priority: tankRank, phaseFootprint: footprint, deviceType: 'temperature', currentTemperature: 50,
        currentDrawKw: 0, expectedPowerKw: 1,
        targets: [{ id: 'target_temperature', value: 20, unit: 'C', min: 0, max: 95, step: 0.5 }],
      });
      const devices = [tank, storage];
      const power = buildMeasuredPower({
        drawKw: -1.625, headroomKw: 10, sampledAtMs: NOW,
        phase: phaseLimited ? { kind: 'on', phases: [
          { phase: 'L1', drawKw: 0, targetKw: 1.5, roomKw: 1.5, breached: false, exportBreached: false, exportExcessKw: 0 },
          { phase: 'L2', drawKw: -1.625, targetKw: 5, roomKw: 6.625, breached: false, exportBreached: false, exportExcessKw: 0 },
          { phase: 'L3', drawKw: 0, targetKw: 5, roomKw: 5, breached: false, exportBreached: false, exportExcessKw: 0 },
        ] } : { kind: 'off' },
      });
      const state = createPlanEngineState(NOW);
      const allocated = resolveSurplusEligibilityForSpec({
        devices, state, signedNetKw: power.drawKw, inferredSurplusKw: 0,
        storage: readStorageSurplus(devices, {}, power, storageDischargeObservationsFixture(devices), NOW),
        excludeIds: new Set(), getConfig: () => ({ enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusLiftC: 2 }),
        nowTs: NOW, phase: power.phase,
      });
      expect(allocated.get(storage.id)?.fundedChargeW).toBe(fundedW);
      expect(state.surplusEligibilityByDevice.tank !== undefined).toBe(tankClaims);
      expect(decideStorageRelief(devices, power, {}, allocated, NOW, 0).levers[storage.id].setpointW).toBe(fundedW);
    });

    it('reserves a scheduled solar charge once while its command is still in flight', () => {
      const first = { ...battery({
        continuousPlan: { setpointW: 1000, validUntilMs: NOW + 60_000, reason: 'store_solar' },
      }, 'first'), priority: 1 };
      const second = { ...battery({}, 'second'), priority: 2 };
      const firstBuild = allocateExport([first, second], 1000);
      expect(firstBuild.batteries.map(({ setpointW }) => setpointW)).toEqual([900, 0]);
      const pending = { ...first, storage: { ...first.storage, sent: sentAt(900, NOW - 500) } };
      const next = allocateExport([pending, second], 1000, firstBuild.levers);
      expect(next.batteries.map(({ setpointW }) => setpointW)).toEqual([900, 0]);
      const answered = { ...pending, storage: { ...pending.storage, signedPowerW: 900, observedAtMs: NOW } };
      const settled = allocateExport([answered, second], 100, next.levers);
      expect(settled.batteries.map(({ setpointW }) => setpointW)).toEqual([900, 0]);
    });

    it('stores the export its offer leaves instead of waiting at 0 W, less the draw margin', () => {
      const result = decideStorageRelief([battery({ continuousPlan: supply(true) })], exporting, {}, offer(1000), NOW, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: 900, claim: 'plan_solar' });
      expect(result.levers.battery.continuousReason).toBe('supply_house');
      const hold = battery({ continuousPlan: { setpointW: 0, validUntilMs: NOW + 60_000, reason: 'hold_energy', storesSurplus: true } });
      expect(decideStorageRelief([hold], exporting, {}, offer(1000), NOW, 0).batteries[0].setpointW).toBe(900);
    });

    it('bounds unforecast solar charging by the owner’s economic charge ceiling', () => {
      const hold = {
        setpointW: 0, validUntilMs: NOW + 60_000, reason: 'hold_energy' as const,
        storesSurplus: true, surplusChargeCeilingW: 375,
      };
      const result = decideStorageRelief([battery({ continuousPlan: hold })], exporting, {}, offer(1000, 375), NOW, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: 375, claim: 'plan_solar' });
    });

    it('keeps storing what it already charges once the meter no longer shows it', () => {
      // Charging 900 W: the pool counts that charge back, so the meter's last 100 W does not shrink it.
      const charging = battery({ signedPowerW: 900, continuousPlan: supply(true) });
      const steady = new Map([['battery', { availableW: 1000, addedBackW: 900, fundedChargeW: 900, demandAbove: 'none' as const }]]);
      expect(decideStorageRelief([charging], buildMeasuredPower({ drawKw: -0.1, headroomKw: 10 }), {}, steady, NOW, 0)
        .batteries[0].setpointW).toBe(900);
    });

    it('respects its funded share, and stays within its charge ceiling', () => {
      expect(decideStorageRelief([battery({ continuousPlan: supply(true) })], exporting, {}, offer(1000, 500), NOW, 0)
        .batteries[0].setpointW).toBe(500);
      expect(decideStorageRelief([battery({ chargeCeilingW: 300, continuousPlan: supply(true) })], exporting, {},
        offer(1000), NOW, 0).batteries[0].setpointW).toBe(300);
      // Under the deadband the battery waits rather than chase noise.
      expect(decideStorageRelief([battery({ continuousPlan: supply(true) })], exporting, {}, offer(1000, 50), NOW, 0)
        .batteries[0].setpointW).toBe(0);
    });

    it('exports when the export is worth more than storing it, and never discharges into the export', () => {
      const result = decideStorageRelief([battery({ continuousPlan: supply(false) })], exporting, {}, offer(1000), NOW, 0);
      expect(result.batteries[0]).toMatchObject({ setpointW: 0, claim: 'plan_wait' });
    });

    it('still supplies the house, not storage, when the house imports', () => {
      const importing = buildMeasuredPower({ drawKw: 0.5 });
      expect(decideStorageRelief([battery({ continuousPlan: supply(true) })], importing, {}, offer(0), NOW, 0)
        .batteries[0].setpointW).toBe(-400);
    });

    it('never stores export in a selling period', () => {
      const sale = { setpointW: -2000, validUntilMs: NOW + 60_000, reason: 'export_energy' as const, netExportCeilingW: 1500 };
      expect(decideStorageRelief([battery({ continuousPlan: sale })], exporting, {}, offer(1000), NOW, 0)
        .batteries[0].setpointW).toBeLessThan(0);
    });
  });

  it('lets a selling period export up to the owner ceiling on top of the house, never past the plan or reserve', () => {
    const sell = (setpointW: number, netExportCeilingW: number) => (
      { setpointW, validUntilMs: NOW + 60_000, reason: 'export_energy' as const, netExportCeilingW }
    );
    const power = buildMeasuredPower({ drawKw: 0.5 });
    // 0.5 kW of house draw plus 1.5 kW of export, less the 100 W response margin.
    const selling = decideStorageRelief([battery({ continuousPlan: sell(-2500, 1500) })], power, {}, offers(), NOW, 0);
    expect(selling.batteries[0]).toMatchObject({ setpointW: -1900, claim: 'plan_export' });
    expect(selling.levers.battery.continuousReason).toBe('export_energy');
    // The plan's own setpoint and the reserve ceiling still bound the sale.
    expect(decideStorageRelief([battery({ continuousPlan: sell(-1000, 1500) })], power, {}, offers(), NOW, 0)
      .batteries[0].setpointW).toBe(-1000);
    expect(decideStorageRelief([battery({ deliveryCeilingW: 0, continuousPlan: sell(-2500, 1500) })], power, {},
      offers(), NOW, 0).batteries[0].setpointW).toBe(0);
  });

  it('takes measured house demand out of a sale rather than raising discharge to keep the forecast export', () => {
    const plan = { setpointW: -2000, validUntilMs: NOW + 60_000, reason: 'export_energy' as const, netExportCeilingW: 1500 };
    const quiet = decideStorageRelief([battery({ continuousPlan: plan })], buildMeasuredPower({ drawKw: 0 }), {}, offers(), NOW, 0);
    expect(quiet.batteries[0].setpointW).toBe(-1400);
    const busy = decideStorageRelief([battery({ continuousPlan: plan })], buildMeasuredPower({ drawKw: 1.8 }), {}, offers(), NOW, 0);
    expect(busy.batteries[0].setpointW).toBe(-2000);
  });

  it('banks no speculative credit for a sale and withholds its discharge from restores', () => {
    const plan = { setpointW: -1500, validUntilMs: NOW + 600_000, reason: 'export_energy' as const, netExportCeilingW: 3000 };
    const idle = decideStorageRelief([battery()], buildMeasuredPower({ drawKw: 3 }), {}, offers(), NOW, 0);
    const selling = decideStorageRelief([battery({ continuousPlan: plan })], buildMeasuredPower({ drawKw: 3 }),
      idle.levers, offers(), NOW + 60_000, 0);
    expect(selling.batteries[0].setpointW).toBe(-1500);
    expect(selling.shed.netCreditKw).toBe(0);
    expect(selling.batteries[0].withheldW).toBe(1500);
  });

  describe('a sale PELS cannot read', () => {
    const sale = { setpointW: -2000, validUntilMs: NOW + 600_000, reason: 'export_energy' as const, netExportCeilingW: 3000 };
    const selling = () => decideStorageRelief([battery({ continuousPlan: sale })],
      buildMeasuredPower({ drawKw: 0 }), {}, offers(), NOW, 0);
    const unread = (id = 'battery') => ({
      ...battery({}, id), storage: { reading: 'missing' as const, handBackDeferred: false, claimHeld: true as const, admissible: true },
    });

    it('steps a missing sale to 0 W at once, and keeps it there, rather than resending it for the window', () => {
      const first = selling();
      expect(first.levers.battery.setpointW).toBe(-2000);
      const missing = decideStorageRelief([unread()], buildMeasuredPower({ drawKw: -2 }), first.levers, offers(), NOW + 10_000, 0);
      expect(missing.batteries[0]).toMatchObject({
        decision: { kind: 'setpoint', setpointW: 0 }, claim: 'plan_wait', withheldW: 2000,
      });
      // Whatever happened to the plan meanwhile, an unread sale stays stopped until its hold is released.
      const later = decideStorageRelief([unread()], buildMeasuredPower({ drawKw: 0 }), missing.levers, offers(),
        NOW + 20_000, 0);
      expect(later.batteries[0]).toMatchObject({ decision: { kind: 'setpoint', setpointW: 0 }, claim: 'plan_wait' });
    });

    it('stops the sale of a battery that left the plan too, sending nothing', () => {
      const absent = decideStorageRelief([], buildMeasuredPower({ drawKw: -2 }), selling().levers, offers(), NOW + 10_000, 0);
      expect(absent.levers.battery.setpointW).toBe(0);
      expect(absent.batteries[0]).toMatchObject({ decision: { kind: 'none' }, claim: 'plan_wait' });
    });

    it('never lets an unread held discharge look like solar surplus', () => {
      const { levers } = selling();
      expect(resolveStorageSurplus([unread()], levers, -2000).dischargeW).toBe(2000);
      expect(resolveStorageSurplus([], levers, -2000).dischargeW).toBe(2000);
      // A battery read this cycle counts its own observed discharge instead.
      expect(resolveStorageSurplus([battery({ signedPowerW: -1500 })], levers, -1500).dischargeW).toBe(1500);
    });
  });

  it('follows a load step with a battery that reports rarely, from the meter and its own setpoint', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    // The battery last reported 0 W a minute before PELS asked it for 1 kW, and has not reported since.
    const silent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply });
    const covering = decideStorageRelief([silent], buildMeasuredPower({ drawKw: 1.1 }), {}, offers(), NOW, 0);
    expect(covering.batteries[0].setpointW).toBe(-1000);
    // It answered: the meter shows 0.1 kW. A 2 kW washing machine starts a minute later.
    const sent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply, sent: sentAt(-1000, NOW) });
    const washing = decideStorageRelief([sent], buildMeasuredPower({ drawKw: 2.1 }), covering.levers,
      offers(), NOW + 60_000, 0);
    expect(washing.batteries[0].setpointW).toBe(-2500);
  });

  it('counts only the setpoint the lane sent, not one it has not sent yet', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    // The lane sent 2 kW; the plan then cut to 500 W, which a paced battery has not been sent.
    const held = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply, sent: sentAt(-2000, NOW) });
    const cut = decideStorageRelief([held], buildMeasuredPower({ drawKw: 0.6 }), {}, offers(), NOW, 0);
    const decided = { battery: { ...cut.levers.battery, setpointW: -500 } };
    // The battery still delivers 2 kW, so the meter exports 1 kW: the cover is the 1 kW it needs.
    const exporting = decideStorageRelief([held], buildMeasuredPower({ drawKw: -1 }), decided,
      offers(), NOW + 30_000, 0);
    expect(exporting.batteries[0].setpointW).toBe(-900);
  });

  it('raises again only on a meter sample dated after the response wait', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    const silent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply });
    const sample = buildMeasuredPower({ drawKw: 1.1, sampledAtMs: NOW });
    const raised = decideStorageRelief([silent], sample, {}, offers(), NOW, 0);
    expect(raised.batteries[0].setpointW).toBe(-1000);
    // A settings rebuild 20 s later reuses the same sample: it shows nothing of the raise yet.
    const sent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply, sent: sentAt(-1000, NOW) });
    const rebuilt = decideStorageRelief([sent], sample, raised.levers, offers(), NOW + 20_000, 0);
    expect(rebuilt.batteries[0].setpointW).toBe(-1000);
  });

  it('leaves the import a discharge still on its way was sent for to that battery, not a second one', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    // The first battery started charging 2.5 kW on its own and was sent a 2.5 kW
    // discharge 20 s ago; it applies it late and has not reported since. The
    // meter still imports its charge and the 250 W house.
    const late = battery({
      signedPowerW: 2500, observedAtMs: NOW - 30_000, continuousPlan: supply, sent: sentAt(-2500, NOW - 20_000),
    }, 'first');
    const idle = battery({ continuousPlan: supply }, 'second');
    const levers = { first: { ...decideStorageRelief([late], buildMeasuredPower({ drawKw: 2.75 }), {},
      offers(['first']), NOW - 20_000, 0).levers.first, setpointW: -2500, dischargeRaisedAtMs: NOW - 20_000 } };
    const relief = decideStorageRelief([late, idle], buildMeasuredPower({ drawKw: 2.75 }), levers,
      offers(['first', 'second']), NOW, 0);
    const second = relief.batteries.find((decision) => decision.deviceId === 'second');
    expect(second?.setpointW ?? 0).toBeGreaterThan(-500);
  });

  it('lets another battery cover once a discharge has gone a minute unanswered', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    // Sent a minute ago, and its reading never changed: the battery did not take it.
    const ignoring = battery({
      signedPowerW: 2500, observedAtMs: NOW - 70_000, continuousPlan: supply, sent: sentAt(-2500, NOW - 61_000),
    }, 'first');
    const idle = battery({ continuousPlan: supply }, 'second');
    const levers = { first: { ...decideStorageRelief([ignoring], buildMeasuredPower({ drawKw: 2.75 }), {},
      offers(['first']), NOW - 61_000, 0).levers.first, setpointW: -2500, dischargeRaisedAtMs: NOW - 61_000 } };
    const relief = decideStorageRelief([ignoring, idle], buildMeasuredPower({ drawKw: 2.75 }), levers,
      offers(['first', 'second']), NOW, 0);
    expect(relief.batteries.find((decision) => decision.deviceId === 'second')?.setpointW).toBeLessThan(-2000);
  });

  it('does not hold room for a request a battery already showed it is not taking', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    // Sent 0 W a minute ago, the first battery still charges 2.5 kW from the grid; PELS asks it for 0 W again.
    const charging = battery({ signedPowerW: 2500, observedAtMs: NOW - 50_000, sent: sentAt(0, NOW - 61_000) }, 'first');
    const idle = battery({ continuousPlan: supply }, 'second');
    const relief = decideStorageRelief([charging, idle], buildMeasuredPower({ drawKw: 2.75 }), {},
      offers(['first', 'second']), NOW, 0);
    expect(relief.batteries.find((decision) => decision.deviceId === 'second')?.setpointW).toBeLessThan(-2000);
  });

  it('waits for a raise to land before raising again, and cuts at once', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    const silent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply });
    const raised = decideStorageRelief([silent], buildMeasuredPower({ drawKw: 1.1 }), {}, offers(), NOW, 0);
    expect(raised.batteries[0].setpointW).toBe(-1000);
    const sent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply, sent: sentAt(-1000, NOW) });
    // Not answered yet: the meter still shows the import. Asking again would stack the same watts.
    const ramping = decideStorageRelief([sent], buildMeasuredPower({ drawKw: 1.1 }), raised.levers,
      offers(), NOW + 3_000, 0);
    expect(ramping.batteries[0].setpointW).toBe(-1000);
    // Export is corrected at once: the house dropped by 600 W.
    const exporting = decideStorageRelief([sent], buildMeasuredPower({ drawKw: -0.5 }), raised.levers,
      offers(), NOW + 4_000, 0);
    expect(exporting.batteries[0].setpointW).toBe(-400);
    // After the wait, the import the meter still shows is covered.
    const settled = decideStorageRelief([sent], buildMeasuredPower({ drawKw: 0.6 }), raised.levers,
      offers(), NOW + 10_000, 0);
    expect(settled.batteries[0].setpointW).toBe(-1500);
  });

  it('takes the battery\'s own power once it reports after the response wait', () => {
    const supply = { setpointW: -2500, validUntilMs: NOW + 600_000, reason: 'supply_house' as const, storesSurplus: true };
    const silent = battery({ signedPowerW: 0, observedAtMs: NOW - 60_000, continuousPlan: supply });
    const raised = decideStorageRelief([silent], buildMeasuredPower({ drawKw: 1.6 }), {}, offers(), NOW, 0);
    expect(raised.batteries[0].setpointW).toBe(-1500);
    // It delivers only 800 W: the meter shows the 700 W it misses, and its own report says so.
    const short = battery({ signedPowerW: -800, observedAtMs: NOW + 15_000, continuousPlan: supply, sent: sentAt(-1500, NOW) });
    const read = decideStorageRelief([short], buildMeasuredPower({ drawKw: 0.7 }), raised.levers,
      offers(), NOW + 20_000, 0);
    expect(read.batteries[0].setpointW).toBe(-1400);
    // A report dated before the wait may predate its response, so the setpoint stands.
    const early = battery({ signedPowerW: -800, observedAtMs: NOW + 5_000, continuousPlan: supply, sent: sentAt(-1500, NOW) });
    const unread = decideStorageRelief([early], buildMeasuredPower({ drawKw: 0.1 }), raised.levers,
      offers(), NOW + 20_000, 0);
    expect(unread.batteries[0].setpointW).toBe(-1500);
  });

  it('withholds pending charge every cycle while the meter has not observed it', () => {
    const plan = { setpointW: 1500, validUntilMs: NOW + 60_000, reason: 'charge_grid' as const };
    const devices = [battery({ continuousPlan: plan }, 'a'), battery({ continuousPlan: plan }, 'b')];
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 2 });
    const first = decideStorageRelief(devices, power, {}, offers(['a', 'b']), NOW, 0);
    expect(first.batteries.map(item => item.setpointW)).toEqual([1500, 400]);
    const next = decideStorageRelief(devices, power, first.levers, offers(['a', 'b']), NOW + 1000, 0);
    expect(next.batteries.map(item => item.setpointW)).toEqual([1500, 400]);
  });

  it('prices capacity relief from the new routine target when stopping an observed discharge', () => {
    const input = battery({ signedPowerW: -2000 });
    const result = decideStorageRelief([input], buildMeasuredPower({ drawKw: 3, headroomKw: 1 }), {}, offers(), NOW, 0);
    expect(result.shed.netCreditKw).toBe(-2);
    const candidate = buildStorageCandidate(input, result.levers.battery, 3, false, NOW);
    if (typeof candidate === 'string') throw new Error('Expected battery capacity candidate');
    expect(candidate.baseW).toBe(0);
    expect(resolveStorageSpend(candidate, 1)?.setpointW).toBe(-1100);
  });

  it('covers the house after a price period, then releases on explicit opt-out', () => {
    const previous: Record<string, StorageLeverState> = decideStorageRelief([battery()], buildMeasuredPower(), {}, offers(), NOW, 0).levers;
    const expired = battery({ continuousPlan: { setpointW: 0, validUntilMs: NOW, reason: 'hold_energy', storesSurplus: true } });
    expect(decideStorageRelief([expired], buildMeasuredPower(), previous, offers(), NOW, 0).batteries[0])
      .toMatchObject({ claim: 'cover_house', decision: { kind: 'setpoint', setpointW: -2500 } });
    expect(decideStorageRelief([battery({ powerLimitControl: false })], buildMeasuredPower(), previous, offers(), NOW, 0).batteries[0].decision)
      .toEqual({ kind: 'release', reason: 'limit_off' });
  });
});

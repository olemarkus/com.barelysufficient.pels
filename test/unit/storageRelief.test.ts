import { buildPriceOnlyStoragePlan } from '../../lib/plan/battery/priceOnlyStorage';
import { buildHomeBatteryStatus } from '../../lib/plan/batteryStatusReadModel';
import { resolveStorageRecoveryHeadroom } from '../../lib/plan/battery/storageLimit';
import { storageSurplusFixture as resolveStorageSurplus } from '../helpers/storageSurplusFixture';
import { decideStorageReliefFixture } from '../helpers/storageReliefFixture';
import { withoutStorageWithheld } from '../../lib/plan/battery/storageLimit';
import {
  STORAGE_DECREASE_MIN_INTERVAL_MS,
  STORAGE_INPUT_MISSING_RELEASE_MS,
  decideStorageRelief,
  releaseStorageOnSilentMeter,
  sumWithheldKw,
  attachStorageDecisions,
  type StorageRelief,
} from '../../lib/plan/battery/storageRelief';
import {
  type StorageSurplusOffer,
  type SurplusDemand,
} from '../../lib/plan/surplusAllocationTypes';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { SURPLUS_TRACK_STEP_MIN_INTERVAL_MS } from '../../lib/plan/admission';
import type { StorageLeverState } from '../../lib/plan/planState';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import type { StorageDecision } from '../../lib/planContract/storageDecision';
import type {
  ObservedStorageInput,
  StoragePlanInputKind,
} from '../../packages/planner-types/src/planInputDevice';
import { STORAGE_RELIEF_SETTLE_WINDOW_MS } from '../../lib/plan/battery/storageLadder';
import { buildMeasuredPower } from '../utils/planContextPowerFixture';
import { resolveStorageDischargeW } from '../../lib/plan/battery/storageDischarge';
import { isStorageSetpointAnswered, storagePowerBasisW } from '../../lib/plan/battery/storagePowerBasis';
import { projectStorageDischargeObservations } from '../../lib/planInput/storageObservation';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';
import { buildPlanDevice, buildPlanInputDevice, resolveSurplusEligibilityForSpec } from '../utils/planTestUtils';

const NOW = 10_000_000;

/** The decisions the relief carries, by battery (`StorageStateSummary.decision`). */
const decisionsOf = (relief: StorageRelief): Map<string, StorageDecision> => new Map(relief.batteries.flatMap(
  (battery) => (battery.decision.kind === 'none' ? [] : [[battery.deviceId, battery.decision] as const]),
));
/** What restore and admission may not spend for the batteries, kW. */
const withheldKwOf = (relief: StorageRelief): number => sumWithheldKw(relief.batteries);

const batteryDevice = (): PlanInputDevice => buildPlanInputDevice({
  id: 'battery',
  name: 'Battery',
  isBatteryOrSolar: true,
  commandAuthority: false,
  binaryControllable: false,
  currentDrawKw: 0,
});

const battery = (overrides: Partial<ObservedStorageInput> = {}): PlanInputDevice & StoragePlanInputKind => ({
  ...batteryDevice(),
  storage: {
    reading: 'observed',
    range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    handBackDeferred: false,
    signedPowerW: 0,
    observedAtMs: 0,
    claimHeld: false,
    admissible: true,
    verdict: 'unverified', sent: { kind: 'none' as const },
    canSetDischargePower: true, ownModeBalancesMeter: false,
    deliveryCeilingW: 2500,
    chargeCeilingW: 2500,
    ownModeGridCharge: { kind: 'observed' },
    powerLimitControl: true,
    ...overrides,
  },
});

describe('meterless battery card', () => {
  it.each([
    ['charging_for_target', 2500, 2500, 'Charging', 'Scheduled to charge toward your target.'],
    ['charging_for_target', 2500, 0, 'Waiting', 'Scheduled to charge toward your target.'],
    ['discharging_for_trade', -750, -750, 'Supplying', 'Scheduled to discharge energy stored for this period.'],
    ['off', undefined, 0, 'Own mode', 'Battery price scheduling is off.'],
  ] as const)('shows measured activity and the price decision for %s at %s W', (state, requestedW, signedW, label, text) => {
    const input = battery({ priceOnlySchedule: {
      authority: 'configured', state, canCharge: true, canTrade: true, followsHome: false,
      ...(requestedW !== undefined && { command: { setpointW: requestedW, validUntilMs: NOW + 60_000 } }),
    } });
    const row = buildPlanDevice({ id: input.id });
    const plan = buildPriceOnlyStoragePlan([row], [input], createPlanEngineState(NOW), NOW);
    const card = buildHomeBatteryStatus({
      kind: 'battery', control: 'drivable', delivery: { kind: 'following' },
      power: { kind: 'observed', signedW }, level: { kind: 'observed', percent: 65 },
    }, plan.devices[0].storageHold, true, false, { exporting: false });
    expect(card).toMatchObject({ label, reason: { text } });
  });
});

const unreadBattery = (admissible = true): PlanInputDevice & StoragePlanInputKind => ({
  ...batteryDevice(),
  storage: { reading: 'missing', handBackDeferred: false, claimHeld: true, admissible },
});

/** An offer as a spec states it: what the pool counted of the battery's charge is the producer's to say. */
type SpecOffer = Omit<StorageSurplusOffer, 'addedBackW'>;

/** What the allocator offers the battery at its turn, with its funded continuous charge. */
const offer = (
  availableW: number, demandAbove: SurplusDemand, fundedChargeW = Math.max(0, availableW - 100),
): ReadonlyMap<string, SpecOffer> => new Map([['battery', { availableW, demandAbove, fundedChargeW }]]);

/** No willing device, and the house importing: nothing to store. */
const NO_OFFERS = offer(-5000, 'none');

/**
 * Each offer with what the pool counted of that battery's charge, as the
 * allocator answers it: the battery's claimant charge (`resolveStorageSurplus`).
 */
const withAddedBack = (
  device: PlanInputDevice,
  levers: Record<string, StorageLeverState>,
  drawKw: number,
  offers: ReadonlyMap<string, SpecOffer>,
): ReadonlyMap<string, StorageSurplusOffer> => {
  const { claimants } = resolveStorageSurplus([device], levers, drawKw * 1000);
  return new Map([...offers].map(([deviceId, spec]) => [deviceId, {
    ...spec, addedBackW: claimants.find((claimant) => claimant.deviceId === deviceId)?.chargeW ?? 0,
  }]));
};

/** A cycle against the binding pace: negative headroom is the deficit, kW. */
const cycle = (
  device: PlanInputDevice,
  headroomKw: number,
  levers: Record<string, StorageLeverState> = {},
  nowTs = NOW,
  drawKw = 5,
  offers: ReadonlyMap<string, SpecOffer> = NO_OFFERS,
): StorageRelief => decideStorageReliefFixture(
  [device], buildMeasuredPower({ drawKw, headroomKw }), levers, withAddedBack(device, levers, drawKw, offers), nowTs, 0,
);

/** A cycle in an exporting house, offering the battery this much surplus, W, after the consumers above it. */
const exporting = (
  device: PlanInputDevice,
  availableW: number,
  levers: Record<string, StorageLeverState> = {},
  nowTs = NOW,
  demandAbove: SurplusDemand = 'waiting',
): StorageRelief => cycle(device, 8, levers, nowTs, -1.5, offer(availableW, demandAbove));

const lever = (overrides: Partial<StorageLeverState> = {}): StorageLeverState => ({
  setpointW: -1500,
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

describe('storage that can balance its own meter', () => {
  const supply = { reason: 'supply_house', setpointW: -1000, storesSurplus: true, validUntilMs: NOW + 60_000 } as const;
  const native = (storage: Partial<ObservedStorageInput> = {}) => battery({ ownModeBalancesMeter: true, ...storage });

  describe('while the battery is in Auto', () => {
    const inAuto = () => native({ claimHeld: true, sent: { kind: 'own_mode', sentAtMs: NOW - 60_000 } });
    const autoLever = { battery: lever({ ownMode: true }) };

    it('sets it to 0 W once on meter silence under a limit', () => {
      const relief = releaseStorageOnSilentMeter([inAuto()], autoLever, 'shed');
      expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'setpoint', setpointW: 0, stepW: 5, failClosed: true });
    });

    it('leaves it in Auto on meter silence with no limit on', () => {
      expect(decisionsOf(releaseStorageOnSilentMeter([inAuto()], autoLever, 'hold')).size).toBe(0);
    });

    it('hands it back to its own mode under price-only control with no scheduled command', () => {
      const input = inAuto();
      const plan = buildPriceOnlyStoragePlan(
        [buildPlanDevice({ id: input.id })], [input], createPlanEngineState(NOW), NOW,
      );
      expect(plan.devices[0]).toMatchObject({ storageDecision: { kind: 'release', reason: 'idle' } });
    });
  });

  it('covers the house in Auto at the hardware limit without banking an undelivered setpoint', () => {
    const relief = cycle(native(), 1, {}, NOW, 3);
    expect(relief.batteries[0]).toMatchObject({
      decision: { kind: 'own_mode' }, claim: 'cover_house', withheldW: 0, creditW: 0,
    });
    expect(relief.shed.netCreditKw).toBe(0);
  });

  it('keeps the cover card reason for an unrestricted supply period', () => {
    expect(cycle(native({ continuousPlan: supply }), 1, {}, NOW, 1).batteries[0]).toMatchObject({
      claim: 'plan_supply', decision: { kind: 'own_mode' },
    });
  });

  it('sends passive cover when PELS caps discharge or declines surplus storage', () => {
    const reserve = native({ ownModeDischargeCeilingW: 500, deliveryCeilingW: 500, continuousPlan: supply });
    const noSolar = native({ continuousPlan: { ...supply, storesSurplus: false } });
    expect(cycle(reserve, 1, {}, NOW, 0.4).batteries[0].decision).toEqual({ kind: 'setpoint', setpointW: -300, stepW: 5 });
    expect(cycle(noSolar, 1, {}, NOW, 1).batteries[0].decision).toMatchObject({ kind: 'setpoint' });
    const planned = native({ continuousPlan: supply });
    expect(cycle(planned, 2, {}, NOW, -1.5, offer(1500, 'none', 400)).batteries[0].decision)
      .toMatchObject({ kind: 'setpoint', setpointW: 400 });
  });

  it('only leaves Auto when the available solar really exceeds its funded share', () => {
    const input = native({ continuousPlan: supply });
    const solar = (availableW: number, fundedChargeW: number) => new Map([['battery', {
      availableW, fundedChargeW, addedBackW: 0, demandAbove: 'none' as const,
    }]]);
    expect(cycle(input, 2, {}, NOW, -1.502, solar(1502, 1400)).batteries[0].decision)
      .toMatchObject({ kind: 'own_mode' });
    expect(cycle(input, 2, {}, NOW, -1.502, solar(1502, 500)).batteries[0].decision)
      .toMatchObject({ kind: 'setpoint', setpointW: 500 });
    expect(cycle(input, 2, {}, NOW, -0.15, solar(150, 0)).batteries[0].decision)
      .toMatchObject({ kind: 'own_mode' });
  });

  it('keeps Auto for household supply until a higher-ranked demand has solar to compete for', () => {
    const supplying = native({ continuousPlan: supply });
    const first = cycle(supplying, 2, {}, NOW, 0.5, offer(-500, 'waiting', 0));
    expect(first.batteries[0].decision).toEqual({ kind: 'own_mode' });

    const sent = { kind: 'own_mode', sentAtMs: NOW } as const;
    const following = native({ continuousPlan: supply, signedPowerW: -500, sent });
    const balanced = cycle(following, 2, first.levers, NOW + 1000, 0, offer(0, 'waiting', 0));
    expect(balanced.batteries[0].decision).toEqual({ kind: 'own_mode' });

    const offered = cycle(following, 2, balanced.levers, NOW + 2000, 0, offer(700, 'waiting', 400));
    expect(offered.batteries[0].decision).toMatchObject({ kind: 'setpoint' });

    const charging = native({ continuousPlan: supply, signedPowerW: 1500, sent });
    const solar = cycle(charging, 2, balanced.levers, NOW + 2000, 0, offer(0, 'waiting', 0));
    expect(solar.batteries[0].decision).toMatchObject({ kind: 'setpoint', setpointW: 0 });
  });

  it('keeps an eligible Auto battery through quiet load and stops for the reserve or an EV hold', () => {
    const hold = {
      reason: 'hold_energy', setpointW: 0, storesSurplus: true, deficitDischargeCeilingW: 2500,
      validUntilMs: NOW + 60_000,
    } as const;
    const idle = native({ continuousPlan: hold });
    expect(cycle(idle, 2, {}, NOW, 0).batteries[0].decision).toMatchObject({ kind: 'setpoint', setpointW: 0 });
    const first = cycle(idle, 2, {}, NOW, 0.5);
    expect(first.batteries[0].decision).toEqual({ kind: 'own_mode' });

    const sent = { kind: 'own_mode', sentAtMs: NOW } as const;
    const quiet = native({ continuousPlan: hold, sent, signedPowerW: 5 });
    const noSolar = offer(0, 'none');
    expect(cycle(quiet, 2, {}, NOW + 1000, 0, noSolar).batteries[0].decision)
      .toMatchObject({ kind: 'setpoint', setpointW: 0 });
    const balanced = cycle(quiet, 2, first.levers, NOW + 1000, 0, noSolar);
    expect(balanced.batteries[0].decision).toEqual({ kind: 'own_mode' });
    expect(cycle(quiet, 2, balanced.levers, NOW + 2000, 0, noSolar).batteries[0].decision)
      .toEqual({ kind: 'own_mode' });

    const limited = native({ continuousPlan: hold, sent, deliveryCeilingW: 0, ownModeDischargeCeilingW: 0 });
    const evHold = native({
      continuousPlan: { reason: 'hold_for_ev', setpointW: 0, storesSurplus: true, validUntilMs: hold.validUntilMs },
      sent,
    });
    for (const input of [limited, evHold]) {
      expect(cycle(input, 2, balanced.levers, NOW + 2000, 0, noSolar).batteries[0].decision)
        .toMatchObject({ kind: 'setpoint', setpointW: 0 });
    }
  });

  it('takes a deficit-cover setpoint when the price plan keeps part of its power for later', () => {
    const input = native({ continuousPlan: {
      reason: 'hold_energy', setpointW: 0, storesSurplus: true, validUntilMs: NOW + 60_000, deficitDischargeCeilingW: 650,
    } });
    expect(cycle(input, 1, {}, NOW, 0.5).batteries[0].decision).toMatchObject({ kind: 'setpoint', setpointW: -400 });
  });

  it('uses Auto for baseline surplus only when nobody ranked above it wants the solar', () => {
    expect(exporting(native(), 1500, {}, NOW, 'none').batteries[0]).toMatchObject({
      claim: 'plan_solar', decision: { kind: 'own_mode' },
    });
    expect(exporting(native(), 1500, {}, NOW, 'waiting').batteries[0].decision).toMatchObject({
      kind: 'setpoint', setpointW: 1400,
    });
    expect(exporting(native({ chargeCeilingW: 400 }), 1500, {}, NOW, 'none').batteries[0].decision).toMatchObject({
      kind: 'setpoint', setpointW: 400,
    });
    expect(cycle(native(), 0.75, {}, NOW, -1.5, offer(1500, 'none')).batteries[0].decision).toMatchObject({
      kind: 'setpoint', setpointW: 650,
    });
  });

  it('keeps capacity limits, holds and grid trades on setpoints', () => {
    const validUntilMs = NOW + 60_000;
    const plans = [
      { reason: 'hold_energy', validUntilMs, setpointW: 0, storesSurplus: true },
      { reason: 'hold_for_ev', validUntilMs, setpointW: 0, storesSurplus: true },
      { reason: 'charge_grid', validUntilMs, setpointW: 1000 },
      { reason: 'export_energy', validUntilMs, setpointW: -1000, netExportCeilingW: 1000 },
    ] as const;
    for (const continuousPlan of plans) {
      expect(cycle(native({ continuousPlan }), 1, {}, NOW, 1).batteries[0].decision).toMatchObject({ kind: 'setpoint' });
    }
    expect(cycle(native(), -1, { battery: lever() }).batteries[0].decision).toMatchObject({ kind: 'setpoint' });
  });

  it('requires passive peers only when a metered schedule actually trades power', () => {
    const validUntilMs = NOW + 60_000;
    const charge = native({ continuousPlan: { reason: 'charge_grid', validUntilMs, setpointW: 1000 } });
    const sale = native({ continuousPlan: {
      reason: 'export_energy', validUntilMs, setpointW: -1000, netExportCeilingW: 1000,
    } });
    expect(cycle(charge, 2, {}, NOW, 1).batteries[0].decision).toMatchObject({
      kind: 'setpoint', setpointW: 1000, requiresPassivePeers: true,
    });
    expect(cycle(sale, 2, {}, NOW, 1).batteries[0].decision).toMatchObject({
      kind: 'setpoint', setpointW: -1000, requiresPassivePeers: true,
    });
    expect(cycle(charge, -1, {}, NOW, 1).batteries[0].decision).toEqual({
      kind: 'setpoint', setpointW: 0, stepW: 5,
    });
  });

  it('keeps idle siblings on their own setpoints and permits the covering Marstek to balance', () => {
    const cover = native({ continuousPlan: supply });
    const idlePlan = { reason: 'hold_energy', setpointW: 0, storesSurplus: false, validUntilMs: NOW + 60_000 } as const;
    const idle = native({ continuousPlan: idlePlan });
    const devices = [cover, { ...idle, id: 'a' }, { ...idle, id: 'b' }];
    const offers = new Map(devices.map(({ id }) => [id, {
      availableW: 0, demandAbove: 'none' as const, addedBackW: 0,
    }]));
    const power = buildMeasuredPower({ drawKw: 0.5 });
    const relief = decideStorageReliefFixture(devices, power, {}, offers, NOW, 0);
    expect(decisionsOf(relief)).toEqual(new Map([
      ['a', { kind: 'setpoint', setpointW: 0, stepW: 5 }],
      ['b', { kind: 'setpoint', setpointW: 0, stepW: 5 }],
      ['battery', { kind: 'own_mode' }],
    ]));
  });

  it('allows multiple native units to balance together but stays passive around a grid charge or a sale', () => {
    const devices = [native(), { ...native(), id: 'b' }, { ...native(), id: 'c' }];
    const offers = new Map(devices.map(({ id }) => [id, {
      availableW: 0, demandAbove: 'none' as const, addedBackW: 0,
    }]));
    const power = buildMeasuredPower({ drawKw: 0.5 });
    const run = (inputs: readonly PlanInputDevice[]) => decideStorageReliefFixture(inputs, power, {}, offers, NOW, 0);
    expect([...decisionsOf(run(devices)).values()]).toEqual(Array.from({ length: 3 }, () => ({ kind: 'own_mode' })));
    const validUntilMs = NOW + 60_000;
    const plans = [
      { reason: 'charge_grid', validUntilMs, setpointW: 1000 },
      { reason: 'export_energy', validUntilMs, setpointW: -1000, netExportCeilingW: 1000 },
    ] as const;
    for (const continuousPlan of plans) {
      const other = { ...battery({ continuousPlan }), id: 'c' };
      expect(decisionsOf(run([devices[0], devices[1], other])).get('battery')).toMatchObject({ kind: 'setpoint' });
    }
  });

  it('uses observed Auto power and immediately treats its mode command as having no setpoint answer to wait for', () => {
    const input = native({ sent: { kind: 'own_mode', sentAtMs: NOW }, signedPowerW: -550 });
    if (input.storage.reading !== 'observed') throw new Error('Expected observed storage');
    expect(storagePowerBasisW(input.storage)).toBe(-550);
    expect(isStorageSetpointAnswered(input.storage, NOW - 1)).toBe(true);
    const relief = cycle(input, 1, {}, NOW, 1.2);
    expect(relief.batteries[0]).toMatchObject({ decision: { kind: 'own_mode' }, creditW: 0, withheldW: 550 });
    expect(relief.shed.netCreditKw).toBe(0);
  });
});

describe('the storage stage before shedding', () => {
  it('leaves the choice of new battery relief to shedding', () => {
    const relief = cycle(battery({ signedPowerW: 800, continuousPlan: { setpointW: 0, validUntilMs: NOW + 3_600_000, reason: 'hold_energy', storesSurplus: false } }), -1.2);

    expect(decisionsOf(relief).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: 0 });
    expect(relief.levers.battery).toMatchObject({ purpose: 'continuous', continuousReason: 'hold_energy' });
    expect(relief.shed).toEqual({ netCreditKw: 0, relieving: false, drawMarginKw: 0 });
  });

  it('covers the house with a battery it holds without a plan, within its delivery ceiling', () => {
    // 2.8 kW from the grid, 0.8 kW of it the battery's charge: the house's 2 kW, less the 100 W margin.
    const covering = cycle(battery({ signedPowerW: 800, claimHeld: true }), 1, {}, NOW, 2.8);
    expect(decisionsOf(covering).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: -1900 });
    expect(covering.levers.battery).toMatchObject({ baseline: true, purpose: 'continuous' });
    expect(covering.batteries[0]).toMatchObject({ claim: 'cover_house' });

    const ceiled = cycle(battery({ claimHeld: true, deliveryCeilingW: 600 }), 1, {}, NOW, 3);
    expect(decisionsOf(ceiled).get('battery')).toMatchObject({ setpointW: -600 });

    const atReserve = cycle(battery({ claimHeld: true, deliveryCeilingW: 0 }), 1, {}, NOW, 3);
    expect(decisionsOf(atReserve).get('battery')).toMatchObject({ setpointW: 0 });
    expect(atReserve.batteries[0]).toMatchObject({ claim: 'cover_house' });
  });

  it('keeps a limit hold where shedding put it on a deficit, and raises nothing', () => {
    const relief = cycle(battery({ signedPowerW: -1500 }), -0.8, { battery: lever() });

    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'setpoint', setpointW: -1500, stepW: 5 });
    expect(relief.shed).toEqual({ netCreditKw: 0, relieving: true, drawMarginKw: 0.1 });
  });

  it('credits only the discharge the battery has not delivered yet, and nothing once the window lapses', () => {
    const settling = cycle(battery({ signedPowerW: -1000 }), -0.2, {
      battery: lever({ increaseDecidedAtMs: NOW - 5_000 }),
    });
    expect(settling.shed.netCreditKw).toBeCloseTo(0.5);

    const lapsed = cycle(battery({ signedPowerW: -1000 }), -0.2, {
      battery: lever({ increaseDecidedAtMs: NOW - STORAGE_RELIEF_SETTLE_WINDOW_MS }),
    });
    expect(lapsed.shed.netCreditKw).toBe(0);
  });

  it('credits above what was already accounted for, never a charge it has not stopped yet', () => {
    // Asked for 1.5 kW of discharge while it still charged 800 W: the stopped
    // charge is pending relief's, so only the discharge is this term's.
    const charging = cycle(battery({ signedPowerW: 800 }), -0.2, {
      battery: lever({ increaseDecidedAtMs: NOW - 5_000 }),
    });
    expect(charging.shed.netCreditKw).toBeCloseTo(1.5);

    const raised = cycle(battery({ signedPowerW: -200 }), -0.2, {
      battery: lever({ increaseDecidedAtMs: NOW - 5_000, creditBaseW: 1000 }),
    });
    expect(raised.shed.netCreditKw).toBeCloseTo(0.5);
  });

  it('credits nothing for a capped charge: its fall is pending relief\'s', () => {
    const relief = cycle(battery({ signedPowerW: 2000 }), -0.2, {
      battery: lever({ setpointW: 500, increaseDecidedAtMs: NOW - 5_000 }),
    });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: 500 });
    expect(relief.shed).toEqual({ netCreditKw: 0, relieving: false, drawMarginKw: 0 });
    expect(relief.batteries[0]).toMatchObject({ claim: 'charge_limit' });
  });

  it('credits nothing for a re-probing battery', () => {
    const relief = cycle(battery({ verdict: 'reprobing' }), -1, {
      battery: lever({ increaseDecidedAtMs: NOW - 5_000 }),
    });

    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1500 });
    expect(relief.shed.netCreditKw).toBe(0);
  });
});

describe('how the overview names a battery PELS does not hold', () => {
  const holdOf = (relief: StorageRelief) => attachStorageDecisions([
    buildPlanDevice({ id: 'battery', name: 'Battery', isBatteryOrSolar: true }),
  ], relief)[0]?.storageHold;

  it('names one with Power-limit control off as left to its own app', () => {
    expect(holdOf(cycle(battery({ powerLimitControl: false }), 1))).toEqual({ kind: 'power_limit_off' });
    expect(holdOf(releaseStorageOnSilentMeter([battery({ powerLimitControl: false })], {}, 'shed')))
      .toEqual({ kind: 'power_limit_off' });
  });

  it('covers the house with a meter-following mode only where its full output fits the reserve', () => {
    const meterMode = { canSetDischargePower: false, claimHeld: true };
    const fits = cycle(battery({ ...meterMode, range: { minW: -800, maxW: 800, stepW: 800, excludeMinW: 0, excludeMaxW: 0 } }), 1, {}, NOW, 2);
    expect(decisionsOf(fits).get('battery')).toMatchObject({ setpointW: -800 });
    const tooBig = cycle(battery({ ...meterMode, deliveryCeilingW: 600 }), 1, {}, NOW, 2);
    expect(decisionsOf(tooBig).get('battery')).toMatchObject({ setpointW: 0 });
  });

  it('shares the house between batteries in priority order, whatever order they arrive in', () => {
    const ranked = (id: string, priority: number): PlanInputDevice & StoragePlanInputKind => ({
      ...battery({ claimHeld: true }), id, priority,
    });
    // 1.6 kW of house draw: the first-ranked battery covers it, less the margin, and the other is left nothing.
    const none = { availableW: -5000, demandAbove: 'none', addedBackW: 0 } as const;
    const relief = decideStorageReliefFixture([ranked('second', 2), ranked('first', 1)],
      buildMeasuredPower({ drawKw: 1.6, headroomKw: 1 }), {}, new Map([['first', none], ['second', none]]), NOW, 0);
    expect(decisionsOf(relief).get('first')).toMatchObject({ setpointW: -1500 });
    expect(decisionsOf(relief).get('second')).toMatchObject({ setpointW: 0 });
  });

  it('names a hold without a plan by the house it covers, and a plan period that keeps its energy', () => {
    expect(holdOf(cycle(battery({ claimHeld: true }), 1))).toEqual({ kind: 'cover_house' });
    expect(holdOf(cycle(battery({ claimHeld: true }), 1, {}, NOW, 0))).toEqual({ kind: 'cover_house' });
    expect(holdOf(cycle(battery({ claimHeld: true, continuousPlan: { setpointW: 0, validUntilMs: NOW + 3_600_000, reason: 'hold_energy', storesSurplus: false } }), 1))).toEqual({ kind: 'plan_wait' });
  });
});

describe('storage relief hysteresis', () => {
  it('holds the setpoint inside the deadband', () => {
    expect(decisionsOf(cycle(battery({ signedPowerW: -1500 }), 0.15, { battery: lever() })).get('battery'))
      .toMatchObject({ setpointW: -1500 });
  });

  it('steps down past the deadband, leaving the deadband as headroom', () => {
    const relief = cycle(battery({ signedPowerW: -1500 }), 0.7, { battery: lever() });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1000 });
    expect(relief.levers.battery?.lastDecreaseAtMs).toBe(NOW);
  });

  it('steps to 0 W once the discharge needed is under the deadband, the charge still stopped', () => {
    const relief = cycle(battery({ signedPowerW: -300 }), 0.3, { battery: lever({ setpointW: -300 }) });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: 0 });
    expect(relief.batteries[0]).toMatchObject({ claim: 'charge_limit' });
  });

  it('defers a new grid charge before reserving the room for discharge recovery', () => {
    const held = battery({ signedPowerW: -1500 });
    const charging = {
      ...battery({ continuousPlan: { reason: 'charge_grid', setpointW: 2500, validUntilMs: NOW + 60_000 } }),
      id: 'charging',
    };
    const offer = { availableW: 0, demandAbove: 'none', addedBackW: 0 } as const;
    const offers = new Map([['battery', offer], ['charging', offer]]);
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 0.7, capacityHeadroomKw: 0.7 });
    const relief = decideStorageReliefFixture([held, charging], power, { battery: lever() }, offers, NOW, 0);
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1000 });
    expect(decisionsOf(relief).get('charging')).toMatchObject({ setpointW: 0 });
  });

  it('keeps a small hold when returning to zero would breach the physical limit', () => {
    const relief = cycle(battery({ signedPowerW: -300 }), 0.15, { battery: lever({ setpointW: -300 }) });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -300 });
  });

  it('eases a hard hold during daily-only pressure without exposing its discharge to admission', () => {
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: -1, capacityHeadroomKw: 0.7, budgetHeadroomKw: -1 });
    const device = battery({ signedPowerW: -1500 });
    const levers = { battery: lever() };
    const room = resolveStorageRecoveryHeadroom(
      power, { kind: 'on', paceKw: 3.7, shortfallThresholdKw: 4 }, false, 0,
    );
    const relief = decideStorageRelief([device], power, levers, withAddedBack(device, levers, power.drawKw, NO_OFFERS),
      NOW, 0, room);

    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1000 });
    expect(withoutStorageWithheld(power, relief, [device], 0).capacityHeadroom).toEqual({ kind: 'on', kw: -0.8 });
    expect(relief.shed.netCreditKw).toBe(0);
  });

  it('eases the last battery first and reserves its pending taper across readings', () => {
    const first = battery({ signedPowerW: -1500 });
    const last = { ...first, id: 'later', priority: 1 };
    const devices = [last, first];
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 0.7 });
    const offers = new Map([
      ['battery', { availableW: 0, demandAbove: 'none', addedBackW: 0 } as const],
      ['later', { availableW: 0, demandAbove: 'none', addedBackW: 0 } as const],
    ]);
    const relief = decideStorageReliefFixture(devices, power, { battery: lever(), later: lever() }, offers, NOW, 0);
    expect(decisionsOf(relief).get('later')).toMatchObject({ setpointW: -1000 });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1500 });

    const lagging = decideStorageReliefFixture(devices, power, relief.levers, offers, NOW + 1000, 0);
    expect(decisionsOf(lagging).get('later')).toMatchObject({ setpointW: -1000 });
    expect(decisionsOf(lagging).get('battery')).toMatchObject({ setpointW: -1500 });
  });

  it.each([
    { change: 'hand-back', purpose: 'limit', powerLimitControl: false, decision: 'release' },
    { change: 'scheduled withdrawal', purpose: 'continuous', powerLimitControl: true, decision: 'setpoint' },
  ] as const)('reserves $change before easing a held discharge', ({ purpose, powerLimitControl, decision }) => {
    const held = battery({ signedPowerW: -1500, claimHeld: true });
    // A plan period that ends its supply: the discharge it withdraws is reserved first.
    const withdrawing = {
      ...battery({ signedPowerW: -600, claimHeld: true, powerLimitControl, continuousPlan: { setpointW: 0, validUntilMs: NOW + 3_600_000, reason: 'hold_energy', storesSurplus: false } }),
      id: 'withdrawing',
    };
    const offers = new Map([
      ['battery', { availableW: 0, demandAbove: 'none', addedBackW: 0 } as const],
      ['withdrawing', { availableW: 0, demandAbove: 'none', addedBackW: 0 } as const],
    ]);
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 1.4 });
    const levers = { battery: lever(), withdrawing: lever({ purpose, setpointW: -400 }) };
    const relief = decideStorageReliefFixture([held, withdrawing], power, levers, offers, NOW, 0);

    expect(decisionsOf(relief).get('withdrawing')).toMatchObject({ kind: decision });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -900 });
    expect(relief.shed.netCreditKw).toBeCloseTo(-0.6);
  });

  it('paces step-downs', () => {
    const recent = { battery: lever({ lastDecreaseAtMs: NOW - STORAGE_DECREASE_MIN_INTERVAL_MS + 1_000 }) };
    expect(decisionsOf(cycle(battery({ signedPowerW: -1500 }), 0.7, recent)).get('battery'))
      .toMatchObject({ setpointW: -1500 });
  });

  it('does not step down while an increase is still settling', () => {
    expect(decisionsOf(cycle(battery({ signedPowerW: -1500 }), 0.7, {
      battery: lever({ increaseDecidedAtMs: NOW - 5_000 }),
    })).get('battery')).toMatchObject({ setpointW: -1500 });
  });
});

describe('storage relief release', () => {
  it('keeps a limit hold at 0 W however long: only the restore lane hands it back', () => {
    const held = { battery: lever({ setpointW: 0, lastNeedAtMs: NOW - 60 * 60_000 }) };
    const relief = cycle(battery({ claimHeld: true }), 5, held);

    expect(decisionsOf(relief).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: 0 });
    expect(relief.levers.battery?.purpose).toBe('limit');
  });

  it('hands a surplus hold back at once when the owner turns Power-limit control off', () => {
    const relief = exporting(battery({ claimHeld: true, signedPowerW: 400, powerLimitControl: false }), 500, {
      battery: lever({ setpointW: 400, purpose: 'continuous', limitedChargeW: 2000 }),
    });

    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'release', reason: 'limit_off' });
    expect(relief.levers).toEqual({});
  });

  it('never starts a surplus claim on a battery whose Power-limit control is off', () => {
    // Its own mode stores 2 kW and a waiting device would take 1.5 kW of it.
    const relief = exporting(battery({ signedPowerW: 2000, powerLimitControl: false }), 500, {}, NOW, 'waiting');

    expect(decisionsOf(relief).size).toBe(0);
    expect(relief.levers).toEqual({});
    expect(relief.batteries[0]).toMatchObject({ claim: 'none', powerLimitOff: true });
  });

  it('hands back a claim it still holds on a battery whose Power-limit control is off', () => {
    const relief = exporting(battery({ signedPowerW: 0, claimHeld: true, powerLimitControl: false }), 500);
    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'release', reason: 'limit_off' });
  });

  it('hands a limit hold back at once when the owner turns Power-limit control off', () => {
    const relief = cycle(battery({ claimHeld: true, signedPowerW: -1500, powerLimitControl: false }), 0.1, {
      battery: lever(),
    });

    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'release', reason: 'limit_off' });
    expect(relief.levers).toEqual({});
    expect(relief.shed.netCreditKw).toBeCloseTo(-1.5);
  });

  it.each([
    ['not_responding', { verdict: 'not_responding' as const }],
    ['sign_inverted', { verdict: 'sign_inverted' as const }],
    ['not_admissible', { admissible: false }],
  ])('releases a discharging %s battery and counts its discharge as deficit', (reason, overrides) => {
    const relief = cycle(battery({ claimHeld: true, signedPowerW: -1500, ...overrides }), 0.1, { battery: lever() });

    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'release', reason });
    expect(relief.shed).toEqual({ netCreditKw: -1.5, relieving: false, drawMarginKw: 0 });
    expect(withheldKwOf(relief)).toBeCloseTo(1.5);
  });

  it('decides nothing for a battery it neither drives nor holds', () => {
    expect(decisionsOf(cycle(battery({ verdict: 'not_responding' }), -2)).size).toBe(0);
    expect(decisionsOf(cycle(battery(), 1, {}, NOW, 0)).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: 0 });
  });

  it('sets every held battery to 0 W, once, on meter silence under a limit', () => {
    const relief = releaseStorageOnSilentMeter([battery({ claimHeld: true })], { battery: lever() }, 'shed');
    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'setpoint', setpointW: 0, stepW: 5, failClosed: true });
    expect(relief.levers).toEqual({});
  });

  it('leaves every held battery as it is on meter silence with no limit on', () => {
    const relief = releaseStorageOnSilentMeter([battery({ claimHeld: true })], { battery: lever() }, 'hold');
    expect(decisionsOf(relief).size).toBe(0);
  });

  it('stops a held battery it cannot read on meter silence, writing nothing', () => {
    const relief = releaseStorageOnSilentMeter([unreadBattery()], { battery: lever() }, 'shed');
    expect(decisionsOf(relief).get('battery')).toEqual({ kind: 'release', reason: 'meter_silent' });
  });
});

describe('storage relief without a reading', () => {
  it('keeps the last hold uncredited, then releases it once the reading has been missing too long', () => {
    const kept = cycle(unreadBattery(), -1, { battery: lever({ increaseDecidedAtMs: NOW - 5_000 }) });
    expect(decisionsOf(kept).get('battery')).toEqual({ kind: 'setpoint', setpointW: -1500, stepW: 5 });
    expect(kept.shed.netCreditKw).toBe(0);
    expect(withheldKwOf(kept)).toBeCloseTo(1.5);
    expect(kept.levers.battery?.reading).toEqual({ kind: 'unread', sinceMs: NOW });

    const released = cycle(unreadBattery(), -1, kept.levers, NOW + STORAGE_INPUT_MISSING_RELEASE_MS);
    expect(decisionsOf(released).get('battery')).toEqual({ kind: 'release', reason: 'input_missing' });
    expect(released.shed.netCreditKw).toBeCloseTo(-1.5);
  });

  it('releases at once when the unread battery is no longer admissible', () => {
    expect(decisionsOf(cycle(unreadBattery(false), -1, { battery: lever() })).get('battery'))
      .toEqual({ kind: 'release', reason: 'not_admissible' });
  });

  it('hands back a hold whose battery left the plan after the missing-input window', () => {
    const heater = buildPlanInputDevice({ id: 'heater', controllable: true });
    const kept = decideStorageReliefFixture([heater], buildMeasuredPower(), { battery: lever() }, new Map(), NOW, 0);
    expect(kept.levers.battery).toBeDefined();
    expect(decisionsOf(kept).size).toBe(0);

    const dropped = decideStorageReliefFixture(
      [heater], buildMeasuredPower(), kept.levers, new Map(), NOW + STORAGE_INPUT_MISSING_RELEASE_MS, 0,
    );
    expect(dropped.levers).toEqual({});
    expect(decisionsOf(dropped).get('battery')).toEqual({ kind: 'release', reason: 'not_admissible' });
  });

  it('withholds deferred discharge from restores without adding it to the shed deficit', () => {
    const relief = cycle(battery({
      claimHeld: true, signedPowerW: -1500, admissible: false, handBackDeferred: true,
    }), 0.5, { battery: lever() });
    expect(relief.shed.netCreditKw).toBe(0);
    expect(withheldKwOf(relief)).toBe(1.5);
  });

  it('never funds charge inside the battery exclusion band', () => {
    const range = { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: -1000, excludeMaxW: 1000 };
    const charge = exporting(battery({ range, signedPowerW: 2000 }), 700);
    expect(decisionsOf(charge).get('battery')).toMatchObject({ setpointW: 0 });
  });

  it.each([-1, 0.5])('keeps a learned off-grid ceiling writable with %s kW headroom', (headroomKw) => {
    const range = { minW: -2500, maxW: 2500, stepW: 500, excludeMinW: 0, excludeMaxW: 0 };
    const relief = cycle(battery({
      range, signedPowerW: -2000, claimHeld: true, deliveryCeilingW: 1900,
    }), headroomKw, { battery: lever({ setpointW: -2000, stepW: 500 }) });
    expect(decisionsOf(relief).get('battery')).toMatchObject({ setpointW: -1500 });
  });
});

describe('routine managed solar charging', () => {
  it('starts charging from ranked spare solar without a vendor charge to cap', () => {
    expect(decisionsOf(exporting(battery(), 1000, {}, NOW, 'none')).get('battery'))
      .toMatchObject({ kind: 'setpoint', setpointW: 900 });
  });

  it('covers the house once the sun drops, and idles once the battery stops taking charge', () => {
    const charging = exporting(battery(), 1500, {}, NOW, 'none');
    const sunDown = cycle(battery({ claimHeld: true, signedPowerW: 1400 }), 2, charging.levers, NOW + 1000);
    expect(decisionsOf(sunDown).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: -2500 });
    expect(sunDown.levers.battery).toMatchObject({ baseline: true, continuousReason: 'supply_house' });
    const full = exporting(battery({ claimHeld: true, chargeCeilingW: 0 }), 1500, charging.levers, NOW + 1000, 'none');
    expect(decisionsOf(full).get('battery')).toMatchObject({ kind: 'setpoint', setpointW: 0 });
    expect(full.levers.battery).toMatchObject({ baseline: true });
  });

  it('paces a charge increase and promptly reduces a lost solar share', () => {
    const initial = exporting(battery(), 600, {}, NOW, 'none');
    const following = battery({ claimHeld: true, signedPowerW: 500 });
    const soon = exporting(following, 1400, initial.levers, NOW + 1000);
    expect(soon.batteries[0].setpointW).toBe(500);
    const later = exporting(following, 1400, initial.levers, NOW + SURPLUS_TRACK_STEP_MIN_INTERVAL_MS);
    expect(later.batteries[0].setpointW).toBe(1300);
    const reduced = exporting(battery({ claimHeld: true, signedPowerW: 1300 }), 400, later.levers,
      NOW + SURPLUS_TRACK_STEP_MIN_INTERVAL_MS + 1000);
    expect(reduced.batteries[0].setpointW).toBe(300);
  });
});

describe('solar charging with a battery that reports rarely', () => {
  it('keeps a charge the meter already shows while the battery\'s report predates it', () => {
    const later = NOW + SURPLUS_TRACK_STEP_MIN_INTERVAL_MS;
    const charging = { battery: lever({
      setpointW: 1300, purpose: 'continuous', baseline: true, continuousReason: 'store_solar',
      chargeIncreasedAtMs: NOW, chargeRaisedAtMs: NOW,
    }) };
    const sent = { kind: 'sent' as const, setpointW: 1300, sentAtMs: NOW };
    // The meter shows the 1300 W charge, leaving 100 W of export; the battery last reported 500 W before it.
    // The pool offers the export plus the charge PELS can free.
    const stale = battery({ claimHeld: true, signedPowerW: 500, observedAtMs: NOW - 60_000, sent });
    expect(exporting(stale, 100 + 1300, charging, later).batteries[0].setpointW).toBe(1300);
    // A report dated after the response wait is the battery's power again: it takes only 500 W.
    const answered = battery({ claimHeld: true, signedPowerW: 500, observedAtMs: NOW + 15_000, sent });
    expect(exporting(answered, 100 + 500, charging, later).batteries[0].setpointW).toBe(500);
  });

  it('stops a charge the battery started on its own instead of keeping it as solar', () => {
    // PELS holds the battery at 0 W to cover the house; after a lost command it charges 2491 W from the grid on its own.
    const covering = { battery: lever({ setpointW: 0, purpose: 'continuous', baseline: true }) };
    const sent = { kind: 'sent' as const, setpointW: 0, sentAtMs: NOW - 60_000 };
    const selfCharging = battery({ claimHeld: true, signedPowerW: 2491, observedAtMs: NOW - 5_000, sent });
    // The meter imports 1.9 kW; the consumers above the battery leave it nothing.
    const relief = cycle(selfCharging, 7, covering, NOW, 1.878, offer(-1073, 'none'));
    expect(relief.batteries[0].setpointW).toBe(0);
  });

  it('raises a grid charge only on a meter sample dated after the response wait', () => {
    const plan = { setpointW: 2000, validUntilMs: NOW + 600_000, reason: 'charge_grid' as const };
    const first = cycle(battery({ continuousPlan: plan }), 1, {}, NOW, 3);
    expect(first.batteries[0].setpointW).toBe(900);
    const sent = { kind: 'sent' as const, setpointW: 900, sentAtMs: NOW };
    // The same sample reused by a rebuild shows nothing of the raise: it stays.
    const held = battery({ continuousPlan: plan, sent });
    const reused = decideStorageReliefFixture([held], buildMeasuredPower({ drawKw: 3, headroomKw: 1, sampledAtMs: NOW }),
      first.levers, withAddedBack(held, first.levers, 3, NO_OFFERS), NOW + 20_000, 0);
    expect(reused.batteries[0].setpointW).toBe(900);
  });

  it('counts a grid charge sent before the meter sample shows it once against room two batteries share', () => {
    const plan = { setpointW: 2000, validUntilMs: NOW + 600_000, reason: 'charge_grid' as const };
    const gridBattery = (id: string, overrides: Partial<ObservedStorageInput> = {}): PlanInputDevice => ({
      ...battery({ continuousPlan: plan, ...overrides }), id, name: id,
    });
    const offers = new Map(['first', 'second'].map((id) => [id, {
      availableW: -5000, demandAbove: 'none' as const, addedBackW: 0,
    }]));
    const power = buildMeasuredPower({ drawKw: 3, headroomKw: 1, sampledAtMs: NOW });
    const first = decideStorageReliefFixture([gridBattery('first'), gridBattery('second')], power, {}, offers, NOW, 0);
    const chargeOf = (relief: StorageRelief): number => relief.batteries.reduce(
      (sumW, decision) => sumW + Math.max(0, decision.setpointW), 0,
    );
    expect(chargeOf(first)).toBe(900);
    // A rebuild on the same sample: the first battery's 900 W is sent but not yet on the meter.
    const sentTo = (id: string) => {
      const setpointW = first.levers[id]?.setpointW ?? 0;
      return setpointW > 0 ? { sent: { kind: 'sent' as const, setpointW, sentAtMs: NOW } } : {};
    };
    const reused = decideStorageReliefFixture(
      [gridBattery('first', sentTo('first')), gridBattery('second', sentTo('second'))],
      power, first.levers, offers, NOW + 1000, 0,
    );
    expect(chargeOf(reused)).toBe(900);
  });
});

describe('the batteries in the surplus pool', () => {
  const claimed = (device: PlanInputDevice, levers: Record<string, StorageLeverState>, signedNetW: number) => (
    resolveStorageSurplus([device], levers, signedNetW)
  );
  const chargeOf = (device: PlanInputDevice, levers: Record<string, StorageLeverState>, signedNetW: number) => (
    claimed(device, levers, signedNetW).claimants[0]?.chargeW
  );

  it('ranks a claimable battery at its own priority', () => {
    const ranked = { ...battery({ signedPowerW: 2000 }), priority: 3 };
    expect(resolveStorageSurplus([ranked], {}, 0)).toMatchObject({
      claimants: [{ deviceId: 'battery', priority: 3, chargeW: 2000, reservedW: 2000, dischargeW: 0 }], dischargeW: 0,
    });
  });

  it('counts what PELS charges a held battery with, up to what it asked', () => {
    expect(chargeOf(battery({ signedPowerW: 1200 }), { battery: lever({ setpointW: 1500 }) }, 0)).toBe(1200);
    expect(chargeOf(battery({ signedPowerW: 1800 }), { battery: lever({ setpointW: 1500 }) }, 0)).toBe(1500);
  });

  it('counts the solar a claimable battery stores in its own mode, less any import, smoothly', () => {
    const own = battery({ signedPowerW: 2000 });
    expect(chargeOf(own, {}, 0)).toBe(2000);
    expect(chargeOf(own, {}, 300)).toBe(1700);
    expect(chargeOf(own, {}, 350)).toBe(1650);
    expect(chargeOf(own, {}, 400)).toBe(1600);
    // Charging from the grid: none of it is surplus.
    expect(chargeOf(own, {}, 2500)).toBe(0);
  });

  it.each([
    ['Managed off', { admissible: false }],
    ['not responding', { verdict: 'not_responding' as const }],
    ['sign-inverted', { verdict: 'sign_inverted' as const }],
  ])('makes no claim for a battery that is %s: its charge is household load', (_label, overrides) => {
    expect(claimed(battery({ signedPowerW: 2000, ...overrides }), {}, 0)).toEqual({ claimants: [], sampledAtMs: 0, dischargeW: 0 });
    expect(claimed(battery({ signedPowerW: 2000, claimHeld: true, ...overrides }), {
      battery: lever({ setpointW: 1500, purpose: 'continuous' }),
    }, 0)).toEqual({ claimants: [], sampledAtMs: 0, dischargeW: 0 });
  });

  it('makes no claim for a battery whose Power-limit control is off, and still keeps its discharge out', () => {
    // Owner ruling, 2026-10-06: PELS never takes it over, so its charge is household load.
    expect(claimed(battery({ signedPowerW: 2000, powerLimitControl: false }), {}, 0))
      .toEqual({ claimants: [], sampledAtMs: 0, dischargeW: 0 });
    expect(claimed(battery({ signedPowerW: -1200, powerLimitControl: false }), {}, -1200))
      .toEqual({ claimants: [], sampledAtMs: 0, dischargeW: 1200 });
  });

  it('never offers a battery\'s own discharge: it is taken out of the export', () => {
    expect(claimed(battery({ signedPowerW: -5000 }), {}, -5000)).toMatchObject({
      claimants: [{ deviceId: 'battery', priority: 1, chargeW: 0, reservedW: 0, dischargeW: 5000 }], dischargeW: 5000,
    });
    // A held discharge stepping down offers the devices none of it either.
    expect(claimed(battery({ signedPowerW: -800 }), { battery: lever() }, -800)).toEqual({
      claimants: [{ deviceId: 'battery', priority: 1, chargeW: 0, reservedW: 0, dischargeW: 800 }], sampledAtMs: 0, dischargeW: 800,
    });
    expect(claimed(battery({ signedPowerW: -800, admissible: false }), {}, -800)).toEqual({
      claimants: [], sampledAtMs: 0, dischargeW: 800,
    });
  });

  it('offers nothing of a battery it cannot read, and counts what PELS last held it to discharge', () => {
    expect(claimed(unreadBattery(), { battery: lever() }, 0)).toEqual({
      claimants: [], sampledAtMs: 0, dischargeW: Math.max(0, -lever().setpointW),
    });
  });
});

describe('battery charge ranked against the consumers below it', () => {
  /** A battery that follows its hold, at this priority; 5 kW of charge range. */
  const ranked = (id: string, priority: number, overrides: Partial<ObservedStorageInput>): PlanInputDevice => {
    const base = battery({
      range: { minW: -5000, maxW: 5000, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
      chargeCeilingW: 5000,
      ownModeGridCharge: { kind: 'observed' },
      ...overrides,
    });
    return { ...base, id, name: id, priority };
  };
  /** A surplus hold raised to `setpointW` past the `ownModeW` its own mode charged when PELS took it. */
  const raised = (setpointW: number): StorageLeverState => lever({
    setpointW, purpose: 'continuous',
  });
  /** A 1.5 kW tank on "Use solar surplus", ranked first and waiting to start. */
  const tank = (): PlanInputDevice => buildPlanInputDevice({
    id: 'tank',
    name: 'tank',
    priority: 1,
    deviceType: 'temperature',
    currentTemperature: 50,
    expectedPowerKw: 1.5,
    currentDrawKw: 0,
    targets: [{ id: 'target_temperature', value: 20, unit: 'C', min: 0, max: 95, step: 0.5 }],
  });

  /** The allocator, then the storage stage, on one reading: the charge each battery holds after it, W. */
  const decide = (
    devices: PlanInputDevice[],
    levers: Record<string, StorageLeverState>,
    signedNetW: number,
  ): Record<string, number> => {
    const offers = resolveSurplusEligibilityForSpec({
      devices,
      state: createPlanEngineState(),
      signedNetKw: signedNetW / 1000,
      inferredSurplusKw: 0,
      storage: resolveStorageSurplus(devices, levers, signedNetW),
      excludeIds: new Set(),
      getConfig: () => ({ enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusLiftC: 2 }),
      nowTs: NOW,
    });
    const relief = decideStorageReliefFixture(
      devices, buildMeasuredPower({ drawKw: signedNetW / 1000, headroomKw: 8 }), levers, offers, NOW, 0,
    );
    const chargeOf = (id: string, observedW: number): number => {
      const decision: StorageDecision | undefined = decisionsOf(relief).get(id);
      return decision?.kind === 'setpoint' ? decision.setpointW : observedW;
    };
    return { upper: chargeOf('upper', 1000), lower: chargeOf('lower', 1000) };
  };

  it('gives a waiting device its share, then fills the higher-ranked battery first', () => {
    const devices = [
      tank(),
      ranked('upper', 5, { signedPowerW: 1000, claimHeld: true }),
      ranked('lower', 6, { signedPowerW: 1000 }),
    ];
    const charges = decide(devices, { upper: raised(1000) }, -1000);
    expect(charges.upper).toBe(1400);
    expect(charges.lower).toBe(0);
    expect(charges.upper + charges.lower + 1500).toBeLessThanOrEqual(3000);
  });

  it('reserves a cut charge on the basis the pool added back, while its report predates the cut', () => {
    // 'upper' was cut from 2000 W to 1000 W long ago; it last reported 2000 W before the cut. 500 W exported.
    const devices = [
      ranked('upper', 5, {
        signedPowerW: 2000, observedAtMs: NOW - 120_000, claimHeld: true,
        sent: { kind: 'sent', setpointW: 1000, sentAtMs: NOW - 60_000 },
      }),
      ranked('lower', 6, { signedPowerW: 0 }),
    ];
    const charges = decide(devices, { upper: lever({ setpointW: 1000, purpose: 'continuous', baseline: true }) }, -500);
    expect(charges).toEqual({ upper: 1400, lower: 0 });
  });

  it('offers the lower-ranked battery the solar the higher-ranked battery cannot store', () => {
    const devices = [
      ranked('upper', 5, { signedPowerW: 1000, chargeCeilingW: 1200 }),
      ranked('lower', 6, { signedPowerW: 1000 }),
    ];
    expect(decide(devices, {}, -500)).toEqual({ upper: 1200, lower: 1200 });
  });

  it('charges no battery while another battery discharges', () => {
    // 'upper' still delivers 1 kW it covered the house with; the meter now exports
    // 2.5 kW while 'lower' stores 0.8 kW. 'upper' may turn straight to storing the
    // solar, but 'lower' stores nothing until 'upper' stops discharging: charging it
    // from 'upper' only moves stored energy through the grid.
    const levers = {
      upper: lever({ setpointW: -1000, purpose: 'continuous', baseline: true }),
      lower: lever({ setpointW: 800, purpose: 'continuous', baseline: true }),
    };
    const higherDischarging = [
      ranked('upper', 5, { signedPowerW: -1000, claimHeld: true }),
      ranked('lower', 6, { signedPowerW: 800, claimHeld: true }),
    ];
    expect(decide(higherDischarging, levers, -2500)).toEqual({ upper: 2200, lower: 0 });
    // The same with the discharging battery ranked below the charging one.
    const lowerDischarging = [
      ranked('upper', 5, { signedPowerW: 800, claimHeld: true }),
      ranked('lower', 6, { signedPowerW: -1000, claimHeld: true }),
    ];
    expect(decide(lowerDischarging, { upper: levers.lower, lower: levers.upper }, -2500))
      .toEqual({ upper: 0, lower: 2200 });
  });

  it('stops a meter-following battery charging past its target while another battery discharges', () => {
    // 'lower' only switches modes: held at an 800 W surplus mode, it charges 2.5 kW.
    const meterFollowing = { canSetDischargePower: false, range: { minW: -800, maxW: 2500, stepW: 800, excludeMinW: 0, excludeMaxW: 0 } };
    const devices = [
      ranked('upper', 5, { signedPowerW: -1000, claimHeld: true }),
      ranked('lower', 6, { ...meterFollowing, signedPowerW: 2500, claimHeld: true }),
    ];
    const levers = {
      upper: lever({ setpointW: -1000, purpose: 'continuous', baseline: true }),
      lower: lever({ setpointW: 800, purpose: 'continuous', baseline: true }),
    };
    expect(decide(devices, levers, -500).lower).toBeLessThanOrEqual(0);
  });
});

describe('the surplus offer contract', () => {
  it('treats a holdable battery the allocator made no offer to as a broken producer', () => {
    expect(() => cycle(battery({ signedPowerW: 2000 }), 8, {}, NOW, -1.5, new Map()))
      .toThrow('No surplus offer for holdable battery battery');
  });

  it('asks no offer of a battery it may not hold', () => {
    expect(decisionsOf(cycle(battery({ signedPowerW: 2000, admissible: false }), 8, {}, NOW, -1.5, new Map())).size).toBe(0);
  });
});

describe('storage discharge as restore sees it', () => {
  it('takes the held discharge off every headroom axis and leaves the draw measured', () => {
    const power = buildMeasuredPower({ drawKw: 2, headroomKw: 1, capacityHeadroomKw: 1, gridHeadroomKw: 0.8, budgetHeadroomKw: 0.5 });
    const relief = cycle(battery({ signedPowerW: -1500 }), 1, { battery: lever() });

    expect(withoutStorageWithheld(power, relief, [], 0)).toEqual({
      ...power, headroom: { kind: 'on', kw: -0.5 }, capacityHeadroom: { kind: 'on', kw: -0.5 },
      gridHeadroom: { kind: 'on', kw: -0.7 }, budgetHeadroom: { kind: 'on', kw: -1 },
    });
  });

  it('in simulation, starts from the room the held discharge would have left, so it is withheld once', () => {
    const power = buildMeasuredPower({ drawKw: 2, headroomKw: 1, capacityHeadroomKw: 1, gridHeadroomKw: 0.8, budgetHeadroomKw: 0.5 });
    const relief = cycle(battery({ signedPowerW: -1500 }), 1, { battery: lever() });
    // Measured at 0 W while held at -1.5 kW: live control's reading would show the 1.5 kW as room.
    const undeliveredW = 1500;
    expect(withoutStorageWithheld(power, relief, [], undeliveredW).headroom)
      .toEqual({ kind: 'on', kw: 1 + 1.5 - relief.batteries[0]!.withheldW / 1000 });
  });
});

// A battery reporting once a minute still reads 0 W after PELS sent it a
// 2500 W discharge, while the meter already exports what it gave. That
// export is the battery's stored energy, never solar for it to charge from.
describe('storage discharge kept out of the surplus pool', () => {
  const observations = projectStorageDischargeObservations([partialDouble<DeviceSurfaces>({
    id: 'battery', available: true, managed: true, batteryPower: { signedW: 0, observedAtMs: NOW - 60_000 },
  })], () => 'drivable');
  const sentDischarge = {
    claimHeld: true, observedAtMs: NOW - 60_000, sent: { kind: 'sent' as const, setpointW: -2500, sentAtMs: NOW - 30_000 },
  };
  const discharging = battery(sentDischarge);

  it('counts the discharge PELS sent while the battery has not reported it', () => {
    expect(resolveStorageDischargeW(observations, {}, [discharging], NOW)).toBe(2500);
  });

  it('counts a report short of the discharge only once dated after the answer window', () => {
    const early = battery({ ...sentDischarge, signedPowerW: -800, observedAtMs: NOW - 5_000 });
    // 25 s after the setpoint the battery may still be on its way to 2500 W.
    expect(resolveStorageDischargeW(observations, {}, [early], NOW)).toBe(2500);
    const answered = battery({
      ...sentDischarge, signedPowerW: -800, observedAtMs: NOW - 5_000, sent: { ...sentDischarge.sent, sentAtMs: NOW - 90_000 },
    });
    expect(resolveStorageDischargeW(observations, {}, [answered], NOW)).toBe(800);
  });
});

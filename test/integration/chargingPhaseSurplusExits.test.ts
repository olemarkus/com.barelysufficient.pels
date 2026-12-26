// A solar-tracking charger that is boosted, or that PELS cannot command right
// now, stands outside the surplus: it gets no solar phase proposal and takes the
// ordinary tracking claim, which decides nothing for it. A phase reservation it
// already holds keeps the phase lane, its floor rung and its claim.
//
// The phase cycle is built from the real `ChargingPhaseControlOwner.readPlanning`
// with mocked settings and device source, so candidates and reservations are the
// ones that owner publishes. The plan devices carry the planner's resolved boost
// and commandability bits.
//
// Claim visibility: a lower-ranked probe tracker with 1 kW rungs takes the
// highest rung within what the charger left it less the 0.25 kW reserve, so its
// rung reads the pool remainder (8 kW left -> r7, 6.16 kW -> r5).
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ChargingPhaseControlOwner } from '../../lib/chargingPhases/chargingPhaseControlOwner';
import { ChargingPhaseExecutor } from '../../lib/executor/chargingPhaseExecutor';
import { ChargingPhasePlanningCycle } from '../../lib/plan/chargingPhasePlanning';
import { resolveSurplusEligibility } from '../../lib/plan/planSurplusAbsorb';
import { tryPlanChargingPhaseRestore } from '../../lib/plan/restore/chargingPhaseRestore';
import { buildUnbatchedRestoreState } from '../../lib/plan/restore/batch';
import type { RestoreCycle } from '../../lib/plan/restore/types';
import { resolveBoostActive } from '../../lib/plan/planBoost';
import { resolveSurplusCeilingStepId, type PlanEngineState } from '../../lib/plan/planState';
import { PHASE_POWER_OFF } from '../../lib/plan/phase/phasePower';
import { SURPLUS_ABSORB_SETTLE_MS } from '../../lib/plan/admission/surplusAbsorb';
import {
  EMPTY_CHARGING_PHASE_READ, type ChargingPhaseActuation, type ChargingPhaseDevice, type ChargingPhasePlanningRead,
  type ChargingPhaseSource,
} from '../../lib/ports/chargingPhases';
import type { ControlContestRecording } from '../../lib/ports/controlContest';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { MeteredKind, MeteredPlanInputDevice, SteppedPlanDevice } from '../../lib/plan/planTypes';
import type { ChargingPhaseEnvelope } from '../../packages/planner-types/src/chargingPhases';
import { CHARGING_PHASE_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/chargingPhases';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildPlanInputDevice, NO_STORAGE_SURPLUS } from '../utils/planTestUtils';
import { captureLogger } from '../utils/loggerCapture';
import { partialDouble } from '../helpers/partialDouble';

const NOW = Date.UTC(2026, 10, 13, 10);
const ID = 'charger';
const PROBE = 'probe';
const ENGAGED_SINCE = NOW - 10 * 60_000;
const envelopes: readonly ChargingPhaseEnvelope[] = ([1, 3] as const).map((phases) => ({
  phases, footprint: phases === 1 ? { kind: 'single', phase: 'L1' } : { kind: 'all_three' },
  profile: { steps: [{ id: 'off', planningPowerW: 0, planningCurrentA: 0 },
    { id: '6a', planningCurrentA: 6, planningPowerW: phases * 1380 },
    { id: '16a', planningCurrentA: 16, planningPowerW: phases * 3680 }] },
}));
const probeProfile = { steps: [{ id: 'off', planningPowerW: 0 },
  ...[1, 2, 3, 4, 5, 6, 7].map((kw) => ({ id: `r${kw}`, planningPowerW: kw * 1000 }))] };

type DeviceDraw = { drawingW: number; connected?: boolean };

/** The real phase owner over a charger forced to one phase, configured for three. */
function phaseOwner(initial: DeviceDraw) {
  const values = new Map<string, unknown>([[CHARGING_PHASE_SETTINGS_KEY,
    { [ID]: { mode: 'three', installationConfirmed: true } }]]);
  const settings: SettingsPort = {
    get: (key) => values.get(key), set: (key, value) => { values.set(key, value); },
    unset: (key) => { values.delete(key); }, getKeys: () => [...values.keys()],
  };
  const build = ({ drawingW, connected = true }: DeviceDraw, currentLimitA = 16): ChargingPhaseDevice => ({
    deviceId: ID, deviceName: 'Garage charger', available: true, connected, managed: true, controlEnabled: true,
    releaseCanRestartSession: true, forceSinglePhase: true, forceSinglePhaseObservedAtMs: NOW,
    currentLimitA, minimumCurrentA: 6, maximumCurrentA: 16, configuredPhases: 3, planningPhases: 1,
    drawingPhases: drawingW > 0 ? 1 : undefined,
    powers: [{ watts: drawingW, observedAtMs: NOW }, { watts: 0, observedAtMs: NOW }, { watts: 0, observedAtMs: NOW }],
    totalPower: { watts: drawingW, observedAtMs: NOW }, phaseVoltagesV: [null, null, null],
  });
  let device = build(initial);
  const source: ChargingPhaseSource = {
    readDevices: () => [device], envelopes: () => envelopes, isSimulation: () => false,
    releasePlanningEnvelope: vi.fn(),
    observedPoint: (read, phases) => ({
      phases, currentA: read.currentLimitA, totalKw: read.totalPower.watts / 1000,
      perPhaseKw: { L1: read.powers[0].watts / 1000, L2: read.powers[1].watts / 1000, L3: read.powers[2].watts / 1000 },
    }),
  };
  const apply = vi.fn<ChargingPhaseActuation['apply']>(async () => {
    device = { ...device, currentLimitA: 6 }; // The limit echo; power has not moved yet.
    return { requested: true };
  });
  const contest: ControlContestRecording = {
    commandSent: vi.fn(), controlReported: vi.fn(), reassertHoldUntilMs: vi.fn(), commandReleased: vi.fn(),
    retainPlanned: vi.fn(),
  };
  const owner = new ChargingPhaseControlOwner(settings, source, { apply }, contest, {
    forDevice: () => ({ onStarting: vi.fn(), onAccepted: vi.fn(), onFailed: vi.fn() }),
  });
  return { owner, setDevice: (next: DeviceDraw) => { device = { ...build(next, device.currentLimitA) }; } };
}

/** A read whose candidate is the charger (no claim held yet). */
function candidateRead(draw: DeviceDraw): ChargingPhasePlanningRead {
  return phaseOwner(draw).owner.readPlanning(NOW);
}

/**
 * A read after the owner has carried out an admitted PREPARE, so it holds a
 * durable claim and publishes its reservation. `after` changes the charger
 * before the next read (the car stops, or is unplugged).
 */
async function reservationRead(before: DeviceDraw, after: DeviceDraw): Promise<ChargingPhasePlanningRead> {
  const { owner, setDevice } = phaseOwner(before);
  const cycle = new ChargingPhasePlanningCycle(owner.readPlanning(NOW));
  const axes = { capacity: { kind: 'off' as const }, grid: { kind: 'off' as const }, budget: { kind: 'off' as const },
    phase: { kind: 'on' as const, roomKw: { L1: 10, L2: 10, L3: 10 } } };
  if (!cycle.chooseSurplus(ID, 8, axes.phase)) throw new Error('Expected a phase proposal to admit.');
  cycle.offerRestoreBudget(ID, axes);
  const preparation = cycle.chooseRestore(ID, false)?.decision;
  if (preparation?.kind !== 'prepare') throw new Error('Expected an admitted preparation.');
  await new ChargingPhaseExecutor(owner).apply([preparation], NOW + 1);
  setDevice(after);
  return owner.readPlanning(NOW + 10_000);
}

const charger = (
  overrides: Partial<Parameters<typeof buildPlanInputDevice>[0]>,
): MeteredPlanInputDevice => buildPlanInputDevice({
  id: ID, name: ID, priority: 1, surplusTracking: true, commandableNow: true,
  steppedLoadProfile: envelopes[0].profile, phaseFootprint: envelopes[0].footprint,
  ...overrides,
} as Parameters<typeof buildPlanInputDevice>[0]);

const probe = (): MeteredPlanInputDevice => buildPlanInputDevice({
  id: PROBE, name: PROBE, priority: 2, surplusTracking: true, commandableNow: true,
  steppedLoadProfile: probeProfile, selectedStepId: 'off', currentOn: false, currentDrawKw: 0,
});

// Case (a): a car charging at 16 A on one phase on solar, then boosted. The
// boosted draw is ordinary load, so the meter shows 8 kW export beside it.
const boosted = () => charger({
  boostRequested: true, currentDrawKw: 3.68, currentOn: true, selectedStepId: '16a', desiredStepId: '16a',
});
// Case (b): the car has stopped taking power (plug state `plugged_in_car_stopped`,
// a `wait` state, so `commandableNow` is false while the phase port still reads
// it as connected). It draws nothing.
const notCommandable = () => charger({
  commandableNow: false, currentDrawKw: 0, currentOn: true, selectedStepId: '16a', desiredStepId: '16a',
});

/** The charger was engaged on solar for ten minutes; the probe is engaged with no rung yet. */
function engagedState(engagedCharger: boolean): PlanEngineState {
  const state = createPlanEngineState(0);
  if (engagedCharger) {
    state.surplusEligibilityByDevice[ID] = { eligible: true, sinceMs: ENGAGED_SINCE };
    state.surplusTrackingByDevice[ID] = { kind: 'rung', stepId: '16a', funded: true };
  }
  state.surplusEligibilityByDevice[PROBE] = { eligible: true, sinceMs: ENGAGED_SINCE };
  return state;
}

function allocate(
  state: PlanEngineState, read: ChargingPhasePlanningRead, dev: MeteredPlanInputDevice, nowTs: number,
  signedNetKw = -8,
): { phaseSolarDecision: unknown } {
  state.beginChargingPhaseCycle(read);
  const capture = captureLogger('debug', ['plan']);
  onTestFinished(capture.restore);
  resolveSurplusEligibility([dev, probe()], state, signedNetKw, 0, NO_STORAGE_SURPLUS, nowTs, PHASE_POWER_OFF);
  capture.restore();
  const solar = capture.findEvents('charging_phase_solar').filter((event) => event.deviceId === ID);
  return { phaseSolarDecision: solar.at(-1)?.decision };
}

/** What the allocator decided for the charger, and the rung the lower-ranked probe got. */
const outcome = (state: PlanEngineState) => structuredClone({
  tracking: state.surplusTrackingByDevice[ID],
  eligibility: state.surplusEligibilityByDevice[ID],
  ceilingStepId: resolveSurplusCeilingStepId(state, ID),
  // A standing solar offer is what the phase restore later admits against.
  solarOffer: state.chargingPhaseCycle.hasSolarOffer(ID),
  probeRung: resolveSurplusCeilingStepId(state, PROBE),
});

/** The tracking claim's exit: nothing decided, nothing claimed, no solar offer. */
const decidesNothing = (probeRung: string) => ({
  tracking: undefined, eligibility: undefined, ceilingStepId: undefined, solarOffer: false, probeRung,
});

/**
 * A held reservation keeps the charger's floor rung (6a, 1.38 kW) and claims it
 * from the pool the owner's pending debit left. Its solar offer stands while
 * the charger is still a phase candidate.
 */
const keepsReservedFloor = (probeRung: string, solarOffer: boolean) => ({
  tracking: { kind: 'rung', stepId: '6a', funded: true },
  eligibility: { eligible: true, sinceMs: ENGAGED_SINCE },
  ceilingStepId: '6a', solarOffer, probeRung,
});

describe('the owner-published read', () => {
  it('gives an ordinary engaged tracker a solar phase proposal and offer', () => {
    const state = engagedState(true);
    const { phaseSolarDecision } = allocate(state, candidateRead({ drawingW: 3680 }), charger({
      currentDrawKw: 3.68, currentOn: true, selectedStepId: '16a', desiredStepId: '16a',
    }), NOW);
    expect(phaseSolarDecision).toBe('prepare');
    expect(state.chargingPhaseCycle.hasSolarOffer(ID)).toBe(true);
  });
});

describe('(a) boosted tracking charger', () => {
  it('on an empty phase read, the tracking claim decides nothing and claims nothing', () => {
    const state = engagedState(true);
    const dev = boosted();
    expect(resolveBoostActive(dev)).toBe(true);
    allocate(state, EMPTY_CHARGING_PHASE_READ, dev, NOW);
    expect(outcome(state)).toEqual(decidesNothing('r7'));
  });

  it('gets no solar phase proposal while a phase candidate, and decides nothing', () => {
    const state = engagedState(true);
    const read = candidateRead({ drawingW: 3680 });
    expect(read.candidates.map((candidate) => candidate.deviceId)).toEqual([ID]);
    const dev = boosted();
    expect(resolveBoostActive(dev)).toBe(true);
    const { phaseSolarDecision } = allocate(state, read, dev, NOW);
    expect(phaseSolarDecision).toBeUndefined();
    expect(outcome(state)).toEqual(decidesNothing('r7'));
  });

  it('decides nothing on a cold start, before or after the settle window', () => {
    const state = engagedState(false);
    const read = candidateRead({ drawingW: 3680 });
    allocate(state, read, boosted(), NOW);
    const first = outcome(state);
    allocate(state, read, boosted(), NOW + SURPLUS_ABSORB_SETTLE_MS + 1);
    expect({ first, afterSettle: outcome(state) })
      .toEqual({ first: decidesNothing('r7'), afterSettle: decidesNothing('r7') });
  });

  it('keeps a held phase reservation\'s floor rung and claim through the boost', async () => {
    const state = engagedState(true);
    const read = await reservationRead({ drawingW: 3680 }, { drawingW: 3680 });
    const cycle = new ChargingPhasePlanningCycle(read);
    expect(cycle.hasReservation(ID)).toBe(true);
    expect(cycle.pendingDebits().get(ID)?.totalKw).toBeCloseTo(0.46);
    allocate(state, read, boosted(), NOW + 10_000);
    // 8 kW less the 0.46 kW pending debit less the 1.38 kW floor leaves 6.16 kW.
    expect(outcome(state)).toEqual(keepsReservedFloor('r5', true));
  });

  it('chooses its phase at the restore turn without a solar cap', () => {
    const state = engagedState(true);
    const read = candidateRead({ drawingW: 3680 });
    // Surplus enough for a three-phase floor: an ordinary tracker would record a solar offer.
    allocate(state, read, boosted(), NOW, -5);
    expect(state.chargingPhaseCycle.hasSolarOffer(ID)).toBe(false);
    const input = boosted();
    const device = partialDouble<SteppedPlanDevice & MeteredKind>({ ...input, reservesStartupPower: undefined,
      plannedState: 'keep', boostActive: true });
    const cycle = partialDouble<RestoreCycle>({ state, deviceMap: new Map([[device.id, device]]),
      headroomReserves: [], restoredThisCycle: new Set(), batchState: buildUnbatchedRestoreState() });
    state.chargingPhaseCycle.offerRestoreBudget(device.id, {
      capacity: { kind: 'off' }, grid: { kind: 'off' }, budget: { kind: 'off' }, phase: { kind: 'off' },
    });
    const capture = captureLogger('debug', ['plan']);
    onTestFinished(capture.restore);
    const loop = tryPlanChargingPhaseRestore(cycle, device, { availableHeadroom: null, restoredOneThisCycle: false });
    capture.restore();
    expect(loop?.restoredOneThisCycle).toBe(true);
    const admissions = capture.findEvents('charging_phase_admission').filter((event) => event.deviceId === ID);
    expect(admissions.map((event) => [event.decision, event.solarKw])).toEqual([['prepare', undefined]]);
  });
});

describe('(b) tracking charger PELS cannot command', () => {
  it('on an empty phase read, the tracking claim decides nothing and claims nothing', () => {
    const state = engagedState(true);
    allocate(state, EMPTY_CHARGING_PHASE_READ, notCommandable(), NOW);
    expect(outcome(state)).toEqual(decidesNothing('r7'));
  });

  it('car stopped: gets no solar phase proposal while a phase candidate, and decides nothing', () => {
    const state = engagedState(true);
    const read = candidateRead({ drawingW: 0 });
    expect(read.candidates.map((candidate) => candidate.deviceId)).toEqual([ID]);
    const { phaseSolarDecision } = allocate(state, read, notCommandable(), NOW);
    expect(phaseSolarDecision).toBeUndefined();
    expect(outcome(state)).toEqual(decidesNothing('r7'));
  });

  it('car stopped during a held phase reservation: keeps its floor rung and claim', async () => {
    const state = engagedState(true);
    const read = await reservationRead({ drawingW: 3680 }, { drawingW: 0 });
    const cycle = new ChargingPhasePlanningCycle(read);
    expect(cycle.hasReservation(ID)).toBe(true);
    // Nothing observed, so the whole 4.14 kW reservation is pending.
    expect(cycle.pendingDebits().get(ID)?.totalKw).toBeCloseTo(4.14);
    allocate(state, read, notCommandable(), NOW + 10_000);
    // 8 - 4.14 - 1.38 leaves 2.48 kW.
    expect(outcome(state)).toEqual(keepsReservedFloor('r2', true));
  });

  it('unplugged during a held phase reservation: the release is published and the reservation keeps its floor', async () => {
    const state = engagedState(true);
    const read = await reservationRead({ drawingW: 3680 }, { drawingW: 0, connected: false });
    expect(read.candidates).toEqual([]);
    expect(read.releases).toEqual([{ kind: 'release', deviceId: ID }]);
    const cycle = new ChargingPhasePlanningCycle(read);
    expect(cycle.hasReservation(ID)).toBe(true);
    expect(cycle.pendingDebits().get(ID)?.totalKw).toBeCloseTo(4.14);
    allocate(state, read, notCommandable(), NOW + 10_000);
    expect(outcome(state)).toEqual(keepsReservedFloor('r2', false));
  });
});

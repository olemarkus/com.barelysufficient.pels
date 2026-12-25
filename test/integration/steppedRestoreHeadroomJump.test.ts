import { getTestExecutionFacts } from '../utils/planEngineStateFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSteppedRestoreCandidate } from '../../lib/plan/restore/devices';
import { planRestoreForSteppedDevice } from '../../lib/plan/restore/helpers';
import { buildRestoreBatchState } from '../../lib/plan/restore/batch';
import {
  ACTIVATION_BACKOFF_CLEAR_WINDOW_MS, recordActivationAttemptStart, recordActivationSetback, recordCleanWholeHomeSample,
} from '../../lib/plan/admission';
import { OVERSHOOT_RESTORE_ATTRIBUTION_WINDOW_MS } from '../../lib/plan/planConstants';
import type { RestoreCycle } from '../../lib/plan/restore/types';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { applyRestorePlanForSpec, restoreCycleFixture, steppedPlanDevice } from '../utils/planTestUtils';
import { buildPlanCycle } from '../utils/planContextPowerFixture';

const PROFILE = {
  steps: [0, 1, 2, 3, 4, 5, 6].map((kw) => ({ id: `${kw}`, planningPowerW: kw * 1000 })),
};
const runningDevice = (overrides: Parameters<typeof steppedPlanDevice>[0] = {}) => steppedPlanDevice({
  id: 'stepper', name: 'Stepper', currentState: 'on', currentOn: true,
  selectedStepId: '1', desiredStepId: '1', currentDrawKw: 1,
  steppedLoadProfile: PROFILE, priority: 10,
  ...(overrides.isEvCharger ? {
    evChargingState: overrides.currentState === 'off' ? 'plugged_in_paused' : 'plugged_in_charging',
  } : {}),
  ...overrides,
});

function cycleFor(dev: ReturnType<typeof runningDevice>, availableKw: number): RestoreCycle {
  const cycle = restoreCycleFixture(new Map([[dev.id, dev]]), createPlanEngineState(), {
    nowTs: Date.now(), measurementTs: Date.now(),
  });
  return { ...cycle, batchState: buildRestoreBatchState({ timing: cycle.timing, availableHeadroom: availableKw }) };
}

function restore(cycle: RestoreCycle, dev: ReturnType<typeof runningDevice>, availableKw: number | null) {
  return planRestoreForSteppedDevice(cycle, { onDevices: [] }, dev, {
    availableHeadroom: availableKw, restoredOneThisCycle: false,
  });
}

describe('running stepped loads jump on the full room, and later devices on the batch allowance', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-16T08:00:00Z')); });
  afterEach(() => vi.useRealTimers());

  it.each([false, true])('jumps more than three rungs, EV=%s, and books one complete buffered increase', (isEvCharger) => {
    const dev = runningDevice({ isEvCharger });
    const cycle = cycleFor(dev, 12);
    const result = restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)).toMatchObject({ desiredStepId: '6', reason: {
      code: PLAN_REASON_CODES.restoreNeed, fromTarget: '1', toTarget: '6', needKw: 5.6,
    } });
    expect(result.availableHeadroom).toBeCloseTo(6.4);
    expect(cycle.batchState.admittedCount).toBe(1);
    expect(cycle.batchState.admittedNeedKw).toBeCloseTo(5.6);
  });

  it('does not classify an active device at or above its maximum as a restore candidate', () => {
    expect(isSteppedRestoreCandidate(runningDevice({ maximumStepId: '1' }))).toBe(false);
    expect(isSteppedRestoreCandidate(runningDevice({ maximumStepId: '1', selectedStepId: '2' }))).toBe(false);
    expect(isSteppedRestoreCandidate(runningDevice({ maximumStepId: '2' }))).toBe(true);
  });

  it('rejects a later equal-power rung above the named maximum', () => {
    const profile = { steps: [
      { id: '1', planningPowerW: 1000 }, { id: 'a', planningPowerW: 2000 }, { id: 'b', planningPowerW: 2000 },
    ] };
    const dev = runningDevice({ steppedLoadProfile: profile, maximumStepId: 'a' });
    const cycle = cycleFor(dev, 12);
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('a');
  });

  it('does not jump past a hard maximum even with ample headroom', () => {
    const dev = runningDevice({ maximumStepId: '3' });
    const cycle = cycleFor(dev, 12);
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('3');
  });

  it.each([
    // The first increase in a cycle may use the full room: 4 kW + 0.5 kW buffer.
    [4.5, '5'],
    [4.499, '4'],
    [1.3, '2'], // Ordinary one-step admission still uses the full room.
    [1.19, '1'],
  ])('with %s kW available chooses %s', (available, target) => {
    const dev = runningDevice();
    const cycle = cycleFor(dev, available);
    restore(cycle, dev, available);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe(target);
  });

  it.each([
    { label: 'without a setback', setbackAgoMs: null, target: '6', neededKw: 5.6 },
    { label: 'after the block expires', setbackAgoMs: ACTIVATION_BACKOFF_CLEAR_WINDOW_MS + 1, target: '5', neededKw: 5.175 },
  ])('chooses the highest rung that fits with the activation penalty $label', ({ setbackAgoMs, target, neededKw }) => {
    const dev = runningDevice({ isEvCharger: true });
    const availableKw = 5.7;
    const cycle = cycleFor(dev, availableKw);
    if (setbackAgoMs !== null) {
      const setbackAtMs = Date.now() - setbackAgoMs;
      recordActivationAttemptStart(cycle.state, dev.id, setbackAtMs - 20_000);
      recordActivationSetback(cycle.state, dev.id, setbackAtMs);
    }

    const result = restore(cycle, dev, availableKw);

    expect(cycle.deviceMap.get(dev.id)).toMatchObject({
      desiredStepId: target,
      reason: { code: PLAN_REASON_CODES.restoreNeed, needKw: expect.closeTo(neededKw) },
    });
    expect(result.availableHeadroom).toBeCloseTo(availableKw - neededKw);
    expect(cycle.batchState.admittedNeedKw).toBeCloseTo(neededKw);
  });

  it.each([
    { cleanSample: true, target: '6' },
    { cleanSample: false, target: '5' },
  ])('prices the next climb after an expired attempt with cleanSample=$cleanSample', ({ cleanSample, target }) => {
    const dev = runningDevice({ isEvCharger: true });
    const cycle = cycleFor(dev, 5.7);
    const attemptAtMs = Date.now() - OVERSHOOT_RESTORE_ATTRIBUTION_WINDOW_MS - 1;
    const setbackAtMs = attemptAtMs - ACTIVATION_BACKOFF_CLEAR_WINDOW_MS;
    recordActivationAttemptStart(cycle.state, dev.id, setbackAtMs - 20_000);
    recordActivationSetback(cycle.state, dev.id, setbackAtMs);
    recordActivationAttemptStart(cycle.state, dev.id, attemptAtMs);
    if (cleanSample) recordCleanWholeHomeSample(cycle.state, dev.id, attemptAtMs + 20_000);

    restore(cycle, dev, 5.7);

    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe(target);
  });

  it.each([
    { currentState: 'on', recentShed: false, neededKw: 1.38, penaltyExtraKw: 0.18 },
    { currentState: 'off', recentShed: false, neededKw: 1.38, penaltyExtraKw: 0.18 },
    { currentState: 'on', recentShed: true, neededKw: 1.587, penaltyExtraKw: 0.207 },
  ] as const)('reports the activation penalty when $currentState at recentShed=$recentShed',
    ({ currentState, recentShed, neededKw, penaltyExtraKw }) => {
      const currentOn = currentState === 'on';
      const selectedStepId = currentOn ? '1' : '0';
      const dev = runningDevice({
        currentState, currentOn, selectedStepId, desiredStepId: selectedStepId, currentDrawKw: Number(currentOn),
      });
      const cycle = cycleFor(dev, 1.3);
      const setbackAtMs = Date.now() - ACTIVATION_BACKOFF_CLEAR_WINDOW_MS - 1;
      recordActivationAttemptStart(cycle.state, dev.id, setbackAtMs - 20_000);
      recordActivationSetback(cycle.state, dev.id, setbackAtMs);
      if (recentShed) getTestExecutionFacts(cycle.state).actuation.lastDeviceShedMs[dev.id] = setbackAtMs + 2_000;

      restore(cycle, dev, 1.3);

      expect(cycle.deviceMap.get(dev.id)).toMatchObject({
        desiredStepId: selectedStepId,
        reason: {
          code: PLAN_REASON_CODES.insufficientHeadroom,
          needKw: expect.closeTo(neededKw),
          admissionMarginKw: expect.closeTo(1.3 - neededKw),
          penaltyExtraKw: expect.closeTo(penaltyExtraKw),
        },
      });
    });

  it('takes an EV charger from 6 A to 32 A in one step when the room allows (prod, 2026-10-17 20:05)', () => {
    // 1-phase amp ladder at 230 V. In prod the charger climbed 6 → 16 → 24 → 28 → 32 A,
    // one rung per five-minute restore cooldown, with 4–9 kW free throughout.
    const amps = [6, 10, 14, 16, 20, 24, 28, 32];
    const dev = runningDevice({
      isEvCharger: true, selectedStepId: '6a', desiredStepId: '6a', currentDrawKw: 1.38,
      steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, ...amps.map((a) => ({ id: `${a}a`, planningPowerW: a * 230 }))] },
    });
    const cycle = cycleFor(dev, 7.2);
    restore(cycle, dev, 7.2);
    expect(cycle.deviceMap.get(dev.id)).toMatchObject({ desiredStepId: '32a' });
  });

  it('prices the target against actual low draw, without crediting nameplate power as already drawn', () => {
    const dev = runningDevice({ currentDrawKw: 0.2 });
    const cycle = cycleFor(dev, 4.6);
    restore(cycle, dev, 4.6);
    // 3.8 kW above the 0.2 kW actually drawn, plus a 0.48 kW buffer.
    expect(cycle.deviceMap.get(dev.id)).toMatchObject({ desiredStepId: '4', reason: { needKw: expect.closeTo(4.28) } });
  });

  it('preserves higher-priority startup reservations', () => {
    const dev = runningDevice();
    const cycle = { ...cycleFor(dev, 12), headroomReserves: [{ deviceId: 'first', deviceName: 'First', priority: 1, kw: 9 }] };
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('3');
  });

  it('spends only the remaining shared batch allowance', () => {
    const dev = runningDevice();
    const cycle = cycleFor(dev, 12);
    Object.assign(cycle.batchState, { admittedCount: 1, admittedNeedKw: 3.7 });
    cycle.state.shedDecisions.lastPlannedShedIds = new Set([dev.id]);
    planRestoreForSteppedDevice(cycle, { onDevices: [] }, dev, {
      availableHeadroom: 8.3, restoredOneThisCycle: true,
    });
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('3');
    expect(cycle.batchState.admittedCount).toBe(2);
    expect(cycle.batchState.admittedNeedKw).toBeCloseTo(6);
  });

  it.each([false, true])('respects the solar ceiling unless boosted: %s', (boostActive) => {
    const dev = runningDevice({ surplusTracking: true, boostActive });
    const cycle = cycleFor(dev, 12);
    cycle.state.surplusTrackingByDevice[dev.id] = { kind: 'rung', stepId: '3', funded: true };
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe(boostActive ? '6' : '3');
  });

  it('climbs a charger on solar surplus to the trial step its solar allocation bought', () => {
    const dev = runningDevice({
      surplusTracking: true, stepUpSparePowerOnly: true,
      steppedLoadProfile: { steps: PROFILE.steps.filter((step) => step.planningPowerW <= 2000) },
    });
    const cycle = cycleFor(dev, 12);
    cycle.state.surplusTrackingByDevice[dev.id] = { kind: 'rung', stepId: '2', funded: true };
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('2');
  });

  it('still starts an off device at the lowest active step', () => {
    const dev = runningDevice({ currentState: 'off', currentOn: false, selectedStepId: '0', currentDrawKw: 0 });
    const cycle = cycleFor(dev, 12);
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('1');
  });

  it.each([
    { status: 'pending', available: 12 }, { status: 'pending', available: 2 },
    { status: 'stale', available: 12 }, { status: 'stale', available: 2 },
  ] as const)('retains an outstanding target through $status with $available kW available', ({ status, available }) => {
    const dev = runningDevice({
      desiredStepId: '4', lastDesiredStepId: '4', previousStepId: '1',
      stepCommandStatus: status,
      lastStepCommandIssuedAt: Date.now() - 10_000, nextStepCommandRetryAtMs: Date.now() + 60_000,
    });
    const cycle = cycleFor(dev, available);
    restore(cycle, dev, available);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('4');
    expect(cycle.deviceMap.get(dev.id)?.reason.code).toBe(
      status === 'pending' ? PLAN_REASON_CODES.restorePending : PLAN_REASON_CODES.keep,
    );
    expect(cycle.batchState.admittedCount).toBe(0);
  });

  it('retains fairness while another device is limited', () => {
    const dev = runningDevice();
    const cycle = cycleFor(dev, 12);
    const other = runningDevice({ id: 'other', plannedState: 'shed' });
    cycle.deviceMap.set(other.id, other);
    restore(cycle, dev, 12);
    expect(cycle.deviceMap.get(dev.id)).toMatchObject({ desiredStepId: '1', reason: { code: PLAN_REASON_CODES.shedInvariant } });
  });

  // A one-rung climb needs 1 kW + 0.2 kW buffer = 1.2 kW. Within five minutes of
  // a shed the gate inflates it to 1.38 kW, the same bar a binary restore faces.
  it.each([
    { label: 'a minute ago', shedAgoMs: 60_000, target: '1' },
    { label: 'an hour ago', shedAgoMs: 3_600_000, target: '2' },
  ])('raises the bar for a step-up when the device was limited $label', ({ shedAgoMs, target }) => {
    const dev = runningDevice();
    const cycle = cycleFor(dev, 1.3);
    getTestExecutionFacts(cycle.state).actuation.lastDeviceShedMs[dev.id] = Date.now() - shedAgoMs;
    restore(cycle, dev, 1.3);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe(target);
  });

  it.each([false, true])('shows the shared recovery gate while the solar ceiling holds, EV=%s', (isEvCharger) => {
    const dev = runningDevice({ isEvCharger, surplusTracking: true, selectedStepId: '3', desiredStepId: '3' });
    const cycle = cycleFor(dev, 12);
    cycle.state.surplusTrackingByDevice[dev.id] = { kind: 'rung', stepId: '3', funded: true };
    restore({ ...cycle, timing: { ...cycle.timing, inCooldown: true, shedCooldownRemainingSec: 30 } }, dev, 12);
    expect(cycle.deviceMap.get(dev.id)).toMatchObject({
      desiredStepId: '3', reason: { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30 },
    });
  });

  it.each([
    { label: 'ordinary', headroom: 12, grid: false, budget: null, target: '6' },
    { label: 'grid import enabled', headroom: 12, grid: true, budget: null, target: '6' },
    { label: 'budget binds', headroom: 12, grid: false, budget: 4.6, target: '5' },
    { label: 'no limits', headroom: null, grid: false, budget: null, target: '6' },
    { label: 'budget-exempt with only daily budget on', headroom: null, grid: false, budget: 1, exempt: true, target: '6' },
  ])('uses real restore-pass eligibility and axes: $label', ({ headroom, grid, budget, target, exempt }) => {
    const dev = runningDevice({ budgetExempt: exempt ?? false });
    const state = createPlanEngineState();
    const result = applyRestorePlanForSpec({
      planDevices: [dev], state, sheddingActive: false,
      ...buildPlanCycle({
        headroomKw: headroom, capacityHeadroomKw: headroom, budgetHeadroomKw: budget,
        capacitySoftLimit: 30, gridImportLimitKw: grid ? 30 : null, gridImportTargetKw: grid ? 30 : null,
      }),
      deps: cycleFor(dev, 12).deps,
    });
    expect(result.planDevices.find((device) => device.id === dev.id)?.desiredStepId).toBe(target);
  });

  // Lab, 2026-11-05: with every power limit off, a one-phase charger climbed one amp
  // per five-minute cooldown, 6 to 8 A in 11 minutes, toward a 16 A top.
  it('takes a one-phase EV charger from 6 A to 16 A in one step with no limit on', () => {
    const amps = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    const dev = runningDevice({
      isEvCharger: true, selectedStepId: '6a', desiredStepId: '6a', currentDrawKw: 1.38,
      steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, ...amps.map((a) => ({ id: `${a}a`, planningPowerW: a * 230 }))] },
    });
    const state = createPlanEngineState();
    const result = applyRestorePlanForSpec({
      planDevices: [dev], state, sheddingActive: false,
      ...buildPlanCycle({ headroomKw: null, capacityHeadroomKw: null, budgetHeadroomKw: null, capacitySoftLimit: 30 }),
      deps: cycleFor(dev, 12).deps,
    });
    expect(result.planDevices.find((device) => device.id === dev.id)?.desiredStepId).toBe('16a');
  });

  it.each([
    { limit: 'grid import', gridRoomKw: 2.2, phaseRoomKw: 5 },
    { limit: 'charger phase', gridRoomKw: 5, phaseRoomKw: 2.6 },
  ])('takes the highest EV rung that fits when limited by $limit', ({ gridRoomKw, phaseRoomKw }) => {
    const amps = Array.from({ length: 11 }, (_, index) => index + 6);
    const dev = runningDevice({
      isEvCharger: true, selectedStepId: '6a', desiredStepId: '6a', currentDrawKw: 1.38,
      phaseFootprint: { kind: 'single', phase: 'L1' },
      steppedLoadProfile: {
        steps: [{ id: 'off', planningPowerW: 0 }, ...amps.map((a) => ({ id: `${a}a`, planningPowerW: a * 230 }))],
      },
    });
    const { context, power } = buildPlanCycle({
      headroomKw: gridRoomKw, capacityHeadroomKw: 8, capacitySoftLimit: 11,
      gridImportLimitKw: 6, gridImportTargetKw: 5.7, gridHeadroomKw: gridRoomKw,
    });
    const result = applyRestorePlanForSpec({
      planDevices: [dev], state: createPlanEngineState(), sheddingActive: false, context,
      power: { ...power, phase: { kind: 'on', phases: (['L1', 'L2', 'L3'] as const).map((phase) => ({
        phase, targetKw: 5, drawKw: phase === 'L1' ? 5 - phaseRoomKw : 0,
        roomKw: phase === 'L1' ? phaseRoomKw : 5,
        breached: false, exportBreached: false, exportExcessKw: 0,
      })) } },
      deps: cycleFor(dev, 12).deps,
    });
    // After the phase clear band, either limit leaves 2.2 kW. Buffered 14 A fits (2.124 kW), 15 A does not (2.377 kW).
    expect(result.planDevices[0]).toMatchObject({
      desiredStepId: '14a', reason: { code: PLAN_REASON_CODES.restoreNeed, needKw: expect.closeTo(2.124) },
    });
  });

  it.each([
    { currentState: 'on' as const, step: '1', drawKw: 1, target: '6' },
    { currentState: 'off' as const, step: '0', drawKw: 0, target: '1' },
  ])('makes only one restore with grid control enabled when the first device is $currentState',
    ({ currentState, step, drawKw, target }) => {
      const first = runningDevice({
        id: 'first', isEvCharger: true, priority: 1, currentState, currentOn: currentState === 'on',
        selectedStepId: step, desiredStepId: step, currentDrawKw: drawKw,
      });
      const second = runningDevice({
        id: 'second', isEvCharger: true, priority: 2, currentState, currentOn: currentState === 'on',
        selectedStepId: step, desiredStepId: step, currentDrawKw: drawKw,
      });
      const state = createPlanEngineState();
      if (currentState === 'off') state.shedDecisions.lastPlannedShedIds = new Set([first.id, second.id]);
      const result = applyRestorePlanForSpec({
        planDevices: [first, second], state, sheddingActive: false,
        ...buildPlanCycle({ headroomKw: 20, capacitySoftLimit: null, gridImportTargetKw: 23 }),
        deps: cycleFor(first, 20).deps,
      });
      expect(result.restoredThisCycle).toEqual(new Set([first.id]));
      expect(result.planDevices.find((device) => device.id === first.id)?.desiredStepId).toBe(target);
      expect(result.planDevices.find((device) => device.id === second.id)).toMatchObject({
        desiredStepId: step, reason: { code: PLAN_REASON_CODES.meterSettling },
      });
    });

  it('with no limit on, still respects the solar ceiling', () => {
    const dev = runningDevice({ surplusTracking: true });
    const cycle = cycleFor(dev, 12);
    cycle.state.surplusTrackingByDevice[dev.id] = { kind: 'rung', stepId: '3', funded: true };
    restore(cycle, dev, null);
    expect(cycle.deviceMap.get(dev.id)?.desiredStepId).toBe('3');
  });
});

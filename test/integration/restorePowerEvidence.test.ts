import { describe, expect, it } from 'vitest';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { ObservedDeviceStateProjection } from '../../lib/observer/observedDeviceStateProjection';
import { buildRestoreTiming, resolveOutstandingRestoreDraws, shouldPlanRestores } from '../../lib/plan/restore/timing';
import type { RestoreDeps } from '../../lib/plan/restore/types';
import type { DevicePlanDevice } from '../../lib/plan/planTypes';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { applyShedTemperatureHold } from '../../lib/plan/planReasons';
import { fixtureLimitedSetpoints } from '../helpers/temperatureSetpointsFixture';
import { applyRestorePlanForSpec, buildPlanDevice, sheddingPlanFixture, steppedPlanDevice } from '../utils/planTestUtils';
import { buildPlanCycle } from '../utils/planContextPowerFixture';
import { testLogger } from '../utils/testLogger';

const reading = (id: string, kw: number, measuredAtMs: number): ProjectedObservedDeviceState => ({
  id, name: id, available: true, targets: [], measuredPowerKw: kw,
  measuredPowerObservedAtMs: measuredAtMs, measuredPowerIsDirectMeasurement: true,
});

function observe(projection: ObservedDeviceStateProjection, value: ProjectedObservedDeviceState, receivedAtMs: number) {
  projection.applyDelta({
    source: 'realtime_capability', deviceId: value.id, observed: value, observedAtMs: receivedAtMs,
    observationSeq: receivedAtMs,
  });
}

// The whole-home reading, holding since `sinceMs` a value that replaced one first taken at
// `replacedSinceMs`, as of a sample at `atMs`. The current value was measured after `replacedSinceMs`.
const homeReading = (replacedSinceMs: number | null, sinceMs: number, atMs = sinceMs): PowerTrackerState => ({
  lastTimestamp: atMs, lastPowerW: 2000,
  heldReading: {
    powerW: 2000, sinceMs, atMs, baseline: { totalW: 0, loadKey: 0 }, contradictedAtMs: null, longHoldEndedAtMs: null,
    replacedSinceMs,
  },
});

const restoredHeater = (id: string): DevicePlanDevice => buildPlanDevice({ id, expectedPowerKw: 1.5 });

// `first` restored at 1000, idle at 500, drawing 1.5 kW from 2000 (received 2100); the
// home reading changed at 2300, after the draw arrived, and again at 2500.
function poweredRestore() {
  const observer = new ObservedDeviceStateProjection();
  const state = createPlanEngineState(1);
  state.restoreBackoff.clearStartupBlock(1);
  state.actuation.markRestore('first', 1000);
  observe(observer, reading('first', 0, 500), 500);
  observe(observer, reading('first', 1.5, 2000), 2100);
  const deps: RestoreDeps = {
    powerTracker: homeReading(2300, 2500, 3000),
    drawEvidence: observer,
    getShedBehavior: () => ({ action: 'turn_off' }),
    temperatureSetpoints: new Map(), structuredLog: testLogger, admissionCeiling: null,
  };
  const nowTs = 4000;
  return { observer, state, deps, nowTs, devices: [restoredHeater('first')] };
}

describe('confirmed binary restore power evidence', () => {
  it.each([1800, 2200])('accepts draw on either side of the ON confirmation at %s', (confirmedAtMs) => {
    const { state, deps, devices, nowTs } = poweredRestore();
    state.actuation.markConfirmedBinaryRestore('first', 1000, confirmedAtMs);
    expect(state.actuation.lastRestoreMs).toBe(confirmedAtMs);
    expect(state.actuation.lastDeviceRestoreMs.first).toBe(confirmedAtMs);
    expect(state.actuation.readRestoreDrawEvidence()).toContainEqual({
      deviceId: 'first', restoredAtMs: confirmedAtMs, drawEvidenceFromMs: 1000,
    });
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
  });

  it.each([2000, 2200])('rejects draw measured at or before dispatch at %s', (dispatchedAtMs) => {
    const { state, deps, devices, nowTs } = poweredRestore();
    state.actuation.markConfirmedBinaryRestore('first', dispatchedAtMs, 2300);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
  });

  it('recognizes the startup draw of a stepped device without requiring a second rise', () => {
    const { state, deps, nowTs } = poweredRestore();
    state.actuation.markConfirmedBinaryRestore('first', 1000, 2200);
    const devices = [steppedPlanDevice({ id: 'first', planningPowerKw: 1.5 })];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
  });

  it('keeps a newer step-up evidence window when an older ON confirmation arrives late', () => {
    const { observer, state, deps, nowTs } = poweredRestore();
    state.actuation.markRestore('first', 2150);
    state.actuation.markConfirmedBinaryRestore('first', 1000, 2300);
    const devices = [steppedPlanDevice({ id: 'first', planningPowerKw: 2 })];
    expect(state.actuation.readRestoreDrawEvidence()).toContainEqual({
      deviceId: 'first', restoredAtMs: 2300, drawEvidenceFromMs: 2150,
    });
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
    observe(observer, reading('first', 1.9, 2400), 2450);
    deps.powerTracker = homeReading(2600, 2700);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
  });

  it('retains confirmation-based instability gating and the extended backoff', () => {
    const { state, deps, devices, nowTs } = poweredRestore();
    state.actuation.markConfirmedBinaryRestore('first', 1000, 2200);
    state.restoreBackoff.noteInstability(1500);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
    state.restoreBackoff.restoreCooldownMs = 600_000;
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
  });

});

describe('observer drawing-start evidence', () => {
  it('starts a run when a live idle reading is followed by an active one', () => {
    const { observer } = poweredRestore();
    expect(observer.hasStartedDrawingSince('first', 1000, 2101, 0.75)).toBe(true);
    expect(observer.hasStartedDrawingSince('first', 1000, 2101, 1.6)).toBe(false);
  });

  it.each([
    ['a rebound below the earlier draw', [1, 0.8, 0.9]],
    ['a rise above the earlier draw', [1, 1.5]],
    ['a rise of exactly the active threshold', [0.1, 0.15]],
  ])('never starts a run for a device that was already drawing: %s', (_label, kws) => {
    const observer = new ObservedDeviceStateProjection();
    kws.forEach((kw, index) => observe(observer, reading('first', kw, 500 + index * 1000), 500 + index * 1000));
    expect(observer.hasStartedDrawingSince('first', 0, 10_000, 0.05)).toBe(false);
  });

  it('counts a start from an idle reading at the active threshold boundary', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 0.049, 500), 500);
    observe(observer, reading('first', 0.05, 1500), 1500);
    expect(observer.hasStartedDrawingSince('first', 0, 10_000, 0.05)).toBe(true);
  });

  it.each([
    [1000, 2101, 0.75, true], [2000, 2101, 0.75, false], [1000, 2100, 0.75, false],
  ])('orders the start after %s and the level before %s', (sinceMs, reachedBeforeMs, minKw, started) => {
    const { observer } = poweredRestore();
    expect(observer.hasStartedDrawingSince('first', sinceMs, reachedBeforeMs, minKw)).toBe(started);
  });

  it('requires the start to be measured as well as received after the restore', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 0, 500), 500);
    observe(observer, reading('first', 1, 900), 2100);
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(false);
  });

  it('does not treat the first reading as a start from idle', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 1.5, 2000), 2100);
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.05)).toBe(false);
  });

  it('rejects a delayed reading measured before the last one, and a repeated measurement time', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 0, 1500), 1500);
    observe(observer, reading('first', 1, 1200), 2100);
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(false);
    observe(observer, reading('first', 2, 1200), 2200);
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(false);
  });

  it('dates the level by the latest climb, not by fluctuation around it', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 0, 500), 500);
    observe(observer, reading('first', 0.06, 1500), 1500);
    observe(observer, reading('first', 0.9, 2500), 2500);
    observe(observer, reading('first', 0.92, 3500), 3500);
    expect(observer.hasStartedDrawingSince('first', 1000, 1501, 0.5)).toBe(false);
    expect(observer.hasStartedDrawingSince('first', 1000, 2501, 0.5)).toBe(true);
    observe(observer, reading('first', 1.5, 4500), 4500);
    expect(observer.hasStartedDrawingSince('first', 1000, 3501, 0.5)).toBe(false);
    expect(observer.hasStartedDrawingSince('first', 1000, 4501, 0.5)).toBe(true);
  });

  it('keeps the run through duplicates and unrelated updates without re-dating it', () => {
    const { observer } = poweredRestore();
    observe(observer, reading('first', 2, 2500), 2100); // Duplicate sequence is dropped.
    observe(observer, { ...reading('first', 1.5, 2000), name: 'renamed' }, 4000);
    expect(observer.hasStartedDrawingSince('first', 1000, 2101, 0.75)).toBe(true);
    expect(observer.hasStartedDrawingSince('first', 3000, 10_000, 0.75)).toBe(false);
  });

  it.each(['back to idle', 'unavailable', 'interval average'])('withdraws the run when the reading goes %s', (kind) => {
    const { observer } = poweredRestore();
    const value = reading('first', kind === 'back to idle' ? 0 : 1.5, 3000);
    if (kind === 'unavailable') value.available = false;
    if (kind === 'interval average') value.measuredPowerIsDirectMeasurement = false;
    observe(observer, value, 3100);
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.75)).toBe(false);
  });

  it.each(['unavailable', 'interval average', 'missing timestamp'])(
    'does not start a run from %s', (kind) => {
      const observer = new ObservedDeviceStateProjection();
      observe(observer, reading('first', 0, 500), 500);
      const value = reading('first', 1, 2000);
      if (kind === 'unavailable') value.available = false;
      if (kind === 'interval average') value.measuredPowerIsDirectMeasurement = false;
      if (kind === 'missing timestamp') delete value.measuredPowerObservedAtMs;
      observe(observer, value, 2100);
      expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(false);
    },
  );

  it('accepts refresh evidence and drops it when the device disappears', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('first', 0, 500), 500);
    observer.applyRefresh({ entries: [{ observed: reading('first', 1, 2000), observedAtMs: 2100, observationSeq: 2100 }] });
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(true);
    observer.applyRefresh({ entries: [] });
    expect(observer.hasStartedDrawingSince('first', 1000, 10_000, 0.5)).toBe(false);
  });
});

describe('restore cooldown early release', () => {
  it('releases only on a home value measured after the device reached its draw', () => {
    const { state, deps, nowTs, devices } = poweredRestore();
    // The first value after the draw arrived may have been measured before it, as may one
    // repeated since; a value with nothing before it says nothing.
    for (const unchanged of [homeReading(2000, 2500, 3000), homeReading(400, 900, 3900), homeReading(null, 2500, 3000)]) {
      expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, { ...deps, powerTracker: unchanged }, devices, nowTs).inRestoreCooldown)
        .toBe(true);
    }
    const reset: PowerTrackerState = { lastTimestamp: 3000, lastPowerW: 2000 };
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, { ...deps, powerTracker: reset }, devices, nowTs).inRestoreCooldown).toBe(true);
    const timing = buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs);
    expect(timing.inRestoreCooldown).toBe(false);
    expect(timing.restoreCooldownRemainingSec).toBe(0);
    expect(shouldPlanRestores(false, timing, false)).toBe(true);
    expect(state.actuation.lastDeviceRestoreMs.first).toBe(1000);
  });

  it('releases an on/off device that started drawing below half its expected draw', () => {
    const { state, deps, nowTs } = poweredRestore();
    const larger = [buildPlanDevice({ id: 'first', expectedPowerKw: 3.1 })];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, larger, nowTs).inRestoreCooldown).toBe(false);
  });

  it('keeps the timer for an on/off device that has not started drawing', () => {
    const { observer, state, deps, nowTs, devices } = poweredRestore();
    state.actuation.markRestore('second', 1100);
    observe(observer, reading('second', 0, 500), 500);
    observe(observer, reading('second', 0.02, 2000), 2100);
    const batch = [...devices, restoredHeater('second')];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, nowTs).inRestoreCooldown).toBe(true);
  });

  it('judges a stepped load against the step it runs at', () => {
    const { state, deps, nowTs } = poweredRestore();
    const atStep = (planningPowerKw: number) => [steppedPlanDevice({ id: 'first', planningPowerKw })];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, atStep(2.9), nowTs).inRestoreCooldown).toBe(false);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, atStep(3.1), nowTs).inRestoreCooldown).toBe(true);
  });

  it('keeps the timer for a restore whose device is not in the plan', () => {
    const { state, deps, nowTs } = poweredRestore();
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, [], nowTs).inRestoreCooldown).toBe(true);
  });

  it('keeps the timer for a running device whose draw only rose after its restore', () => {
    const { observer, state, deps, nowTs, devices } = poweredRestore();
    state.actuation.markRestore('running', 1100);
    observe(observer, reading('running', 1, 500), 500);
    observe(observer, reading('running', 2.5, 2000), 2100);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, [...devices, restoredHeater('running')], nowTs).inRestoreCooldown)
      .toBe(true);
  });

  it('waits for every recent restore in a batch', () => {
    const { observer, state, deps, nowTs, devices } = poweredRestore();
    state.actuation.markRestore('second', 1100);
    const batch = [...devices, restoredHeater('second')];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, nowTs).inRestoreCooldown).toBe(true);
    observe(observer, reading('second', 0, 500), 500);
    observe(observer, reading('second', 1, 2000), 2100);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, nowTs).inRestoreCooldown).toBe(false);
  });

  it('requires new evidence after a retry and expires the normal timer without it', () => {
    const { state, deps, nowTs, devices } = poweredRestore();
    state.actuation.markRestore('first', 2500);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, 302500).inRestoreCooldown).toBe(false);
  });

  it('ignores expired restores but still requires evidence for the latest one', () => {
    const { observer, state, deps, devices } = poweredRestore();
    const batch = [...devices, restoredHeater('second')];
    state.actuation.lastDeviceRestoreMs = {};
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, 4000).inRestoreCooldown).toBe(true);
    state.actuation.markRestore('second', 302000);
    state.actuation.lastDeviceRestoreMs.first = 1000;
    deps.powerTracker = homeReading(302700, 302800);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, 303000).inRestoreCooldown).toBe(true);
    observe(observer, reading('second', 0, 301000), 301000);
    observe(observer, reading('second', 1, 302500), 302600);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, 303000).inRestoreCooldown).toBe(false);
  });

  const pendingTarget = {
    desired: 21, startedMs: 1000, lastAttemptMs: 1000, retryCount: 0, nextRetryAtMs: 31000,
    status: 'waiting_confirmation',
  } as const;

  it.each([
    ['an in-flight on/off write on any device', 'in_flight'],
    ['a pending on/off command on any device', 'binary'],
    ['a pending step command on a restored device', 'step'],
    ['a pending target temperature on a restored device', 'target'],
  ] as const)('keeps %s behind the timer', (_label, pending) => {
    const { state, deps, nowTs } = poweredRestore();
    if (pending === 'in_flight') state.actuation.beginRestore('other');
    if (pending === 'target') state.pendingTargetCommands.first = pendingTarget;
    const restored = buildPlanDevice({ id: 'first', expectedPowerKw: 1.5, stepCommandStatus: pending === 'step' ? 'pending' : 'idle' });
    const other = buildPlanDevice({ id: 'other', binaryCommandPending: pending === 'binary' });
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, [restored, other], nowTs).inRestoreCooldown).toBe(true);
  });

  it('lets a device that was not restored keep an unconfirmed step or target without holding the others', () => {
    const { state, deps, nowTs, devices } = poweredRestore();
    state.pendingTargetCommands.other = pendingTarget;
    const other = buildPlanDevice({ id: 'other', stepCommandStatus: 'pending' });
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, [...devices, other], nowTs).inRestoreCooldown).toBe(false);
  });

  it('preserves instability backoff even when every device has evidence', () => {
    const { state, deps, nowTs, devices } = poweredRestore();
    state.restoreBackoff.noteInstability(1500);
    const timing = buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs);
    expect(timing.restoreCooldownMs).toBe(600000);
    expect(timing.inRestoreCooldown).toBe(true);
    state.restoreBackoff.commitCooldown(timing);
    state.actuation.markRestore('first', 1800);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
  });

  it('keeps the timer for a restore made before instability that a later restore left at the base window', () => {
    const { observer, state, deps, nowTs, devices } = poweredRestore();
    state.restoreBackoff.noteInstability(1500);
    state.actuation.markRestore('second', 1800);
    observe(observer, reading('second', 0, 1700), 1700);
    observe(observer, reading('second', 1.5, 2000), 2100);
    const batch = [...devices, restoredHeater('second')];
    const timing = buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, nowTs);
    expect(timing.restoreCooldownMs).toBe(300000);
    expect(timing.inRestoreCooldown).toBe(true);
    delete state.actuation.lastDeviceRestoreMs.first;
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, batch, nowTs).inRestoreCooldown).toBe(false);
  });

  it('preserves startup, shedding and spent-budget holds', () => {
    const { state, deps, nowTs, devices } = poweredRestore();
    state.restoreBackoff.beginStartupBlock(nowTs - 1000);
    expect(shouldPlanRestores(false, buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs), false)).toBe(false);
    state.restoreBackoff.clearStartupBlock(nowTs);
    const timing = buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs);
    expect(shouldPlanRestores(true, timing, false)).toBe(false);
    expect(shouldPlanRestores(false, timing, true)).toBe(false);
  });

  it.each(['binary', 'stepped'])('admits a waiting %s device early only when it fits', (kind) => {
    const { state, deps, nowTs, devices } = poweredRestore();
    const device = kind === 'binary'
      ? buildPlanDevice({ id: 'waiting', currentState: 'off', plannedState: 'keep', currentDrawKw: 0, expectedPowerKw: 1 })
      : steppedPlanDevice({ id: 'waiting', currentState: 'off', selectedStepId: 'off', currentDrawKw: 0 });
    const run = (headroom: number) => applyRestorePlanForSpec({
      planDevices: [...devices, device], state, deps, sheddingActive: false,
      ...buildPlanCycle({ nowTs, headroom, capacitySoftLimit: 10, softLimit: 10 }),
    });
    expect(run(0).restoredOneThisCycle).toBe(false);
    expect(run(8).restoredOneThisCycle).toBe(true);
  });

  it('sets aside the rest of a started restore until its window ends', () => {
    const { state, deps, nowTs } = poweredRestore();
    const restored = buildPlanDevice({ id: 'first', currentState: 'on', expectedPowerKw: 3.1 });
    const outstanding = (atMs: number) => resolveOutstandingRestoreDraws(
      state.actuation, deps.drawEvidence, deps.powerTracker, [restored], atMs,
    ).map(({ device, kw }) => ({ id: device.id, kw }));
    expect(outstanding(nowTs)).toEqual([{ id: 'first', kw: expect.closeTo(1.6, 6) }]);
    expect(outstanding(1000 + 300000)).toEqual([]);
  });

  it('sets nothing aside for a restore that has not started, or a relay on available power', () => {
    const { observer, state, deps, nowTs } = poweredRestore();
    state.actuation.markRestore('second', 1100);
    observe(observer, reading('second', 0, 500), 500);
    const devices = [
      buildPlanDevice({ id: 'first', currentState: 'on', expectedPowerKw: 3.1, usesAvailablePower: true }),
      buildPlanDevice({ id: 'second', currentState: 'on', expectedPowerKw: 2 }),
    ];
    expect(resolveOutstandingRestoreDraws(state.actuation, deps.drawEvidence, deps.powerTracker, devices, nowTs))
      .toEqual([]);
  });

  it('admits a waiting device only into room beside the set-aside draw', () => {
    const { state, deps, nowTs } = poweredRestore();
    const restored = buildPlanDevice({ id: 'first', currentState: 'on', expectedPowerKw: 3.1, currentDrawKw: 1.5 });
    const waiting = buildPlanDevice({
      id: 'waiting', currentState: 'off', plannedState: 'keep', currentDrawKw: 0, expectedPowerKw: 1,
    });
    const run = (headroom: number) => applyRestorePlanForSpec({
      planDevices: [restored, { ...waiting }], state, deps, sheddingActive: false,
      ...buildPlanCycle({ nowTs, headroom, capacitySoftLimit: 10, softLimit: 10 }),
    });
    // 1 kW plus its 0.2 kW buffer fits 2.5 kW alone, not beside the 1.6 kW still to arrive.
    expect(run(2.5).restoredOneThisCycle).toBe(false);
    expect(run(3).restoredOneThisCycle).toBe(true);
  });

  it.each([false, true])('temperature restores use the same evidence verdict (%s)', (hasEvidence) => {
    const { state, deps, nowTs, devices } = poweredRestore();
    if (!hasEvidence) deps.powerTracker = homeReading(2000, 2500);
    deps.temperatureSetpoints = fixtureLimitedSetpoints({ waiting: 16 });
    deps.getShedBehavior = () => ({ action: 'set_temperature', temperature: 16 });
    const device = buildPlanDevice({
      id: 'waiting', currentState: 'on', plannedState: 'keep', currentDrawKw: 0,
      currentTarget: 16, currentTemperature: 18, plannedTarget: 21,
      expectedPowerKw: 1, shedAction: 'set_temperature',
    });
    const restore = applyRestorePlanForSpec({
      planDevices: [...devices, device], state, deps, sheddingActive: false,
      ...buildPlanCycle({ nowTs, headroom: 8, capacitySoftLimit: 10, softLimit: 10 }),
    });
    const held = applyShedTemperatureHold(state, restore, sheddingPlanFixture(), deps.temperatureSetpoints);
    expect(held.planDevices.find((entry) => entry.id === 'waiting')).toMatchObject({ plannedTarget: hasEvidence ? 21 : 16 });
  });
});

describe('setpoint restore behind a last-resort relay', () => {
  it.each([
    { currentTarget: 16, targetOnly: false },
    { currentTarget: 19, targetOnly: false },
    { currentTarget: 16, targetOnly: true },
  ])('keeps the limit at 16 °C from $currentTarget °C (setpoint-only: $targetOnly)', ({ currentTarget, targetOnly }) => {
    const nowTs = 1_000_000;
    const state = createPlanEngineState(nowTs - 600000);
    state.shedDecisions.lastPlannedShedIds = new Set(['thermostat']);
    const temperatureSetpoints = fixtureLimitedSetpoints({ thermostat: 16 });
    const thermostat = buildPlanDevice({
      id: 'thermostat', priority: 2, currentDrawKw: 0,
      ...(targetOnly ? { currentState: 'not_applicable', binaryCapabilityId: undefined } : { currentState: 'on' }),
      currentTarget, currentTemperature: 18, plannedTarget: 21, expectedPowerKw: 1, shedAction: 'set_temperature',
    });
    const relay = buildPlanDevice({
      id: 'relay', name: 'Relay', priority: 1, unmetered: true, currentOn: false, commandableNow: true,
      control: { managed: true, commandAuthority: true },
      lastResort: { maximumW: 6000, observedOffAtMs: nowTs - 600000 },
    });
    const restore = applyRestorePlanForSpec({
      planDevices: [thermostat, relay], state, sheddingActive: false,
      deps: {
        powerTracker: homeReading(null, nowTs),
        getShedBehavior: () => ({ action: 'set_temperature', temperature: 16 }),
        temperatureSetpoints,
        structuredLog: testLogger,
      },
      ...buildPlanCycle({ nowTs, headroom: 5, capacitySoftLimit: 10, softLimit: 10 }),
    });
    const held = applyShedTemperatureHold(state, restore, sheddingPlanFixture(), temperatureSetpoints);
    expect(held.planDevices.find(({ id }) => id === 'thermostat')).toMatchObject({
      plannedTarget: 16,
      reason: currentTarget === 16 ? { code: 'reserved_for_start', targetName: 'Relay' } : { code: 'capacity' },
    });
  });
});

// A charger running at 3.7 kW (received 500) stepped up at 1000 to a 4.6 kW step; its draw
// reached 4.6 kW at 2000 (received 2100), and the home reading changed at 2300, after the
// draw arrived, and again at 2500. Landing needs 3.7 + max(0.3, (4.6 - 3.7) / 2) = 4.15 kW.
function steppedUp(options: { planningPowerKw?: number; risenKw?: number; risenReceivedAtMs?: number } = {}) {
  const observer = new ObservedDeviceStateProjection();
  const state = createPlanEngineState(1);
  state.restoreBackoff.clearStartupBlock(1);
  state.actuation.markRestore('charger', 1000);
  observe(observer, reading('charger', 3.7, 500), 500);
  observe(observer, reading('charger', options.risenKw ?? 4.6, 2000), options.risenReceivedAtMs ?? 2100);
  const deps: RestoreDeps = {
    powerTracker: homeReading(2300, 2500, 3000),
    drawEvidence: observer,
    getShedBehavior: () => ({ action: 'turn_off' }),
    temperatureSetpoints: new Map(), structuredLog: testLogger, admissionCeiling: null,
  };
  const devices = [steppedPlanDevice({ id: 'charger', planningPowerKw: options.planningPowerKw ?? 4.6 })];
  return { observer, state, deps, nowTs: 4000, devices };
}

describe('observer draw levels', () => {
  it('answers the draw a reading held at a moment, and nothing before the first live reading', () => {
    const { observer } = steppedUp();
    expect(observer.getLiveDrawAt('charger', 400)).toBeNull();
    expect(observer.getLiveDrawAt('charger', 1000)).toBe(3.7);
    expect(observer.getLiveDrawAt('charger', 2100)).toBe(4.6);
  });

  it('keeps a dip in the live draw floor after the draw recovers', () => {
    const { observer } = steppedUp();
    expect(observer.getLiveDrawFloorSince('charger', 400)).toBeNull();
    expect(observer.getLiveDrawFloorSince('charger', 2100)).toBe(4.6);
    observe(observer, reading('charger', 1.5, 2600), 2700);
    observe(observer, reading('charger', 4.6, 2800), 2900);
    expect(observer.getLiveDrawFloorSince('charger', 2100)).toBe(1.5);
    expect(observer.getLiveDrawFloorSince('charger', 2900)).toBe(4.6);
    observe(observer, { ...reading('charger', 4.6, 3000), available: false }, 3100);
    expect(observer.getLiveDrawFloorSince('charger', 2900)).toBeNull();
  });

  it('does not join distinct drawing runs across a meter sampling bound', () => {
    const observer = new ObservedDeviceStateProjection();
    observe(observer, reading('relay', 2, 500), 500);
    observe(observer, reading('relay', 0, 900), 900);
    observe(observer, reading('relay', 2, 1200), 1200);

    expect(observer.getLiveDrawFloorSince('relay', 400)).toBeNull();
    expect(observer.getLiveDrawFloorSince('relay', 600)).toBe(0);
    expect(observer.getLiveDrawFloorSince('relay', 1300)).toBe(2);
  });

  it('adds no level for a reading within the active threshold of the last one', () => {
    const { observer } = steppedUp({ risenKw: 3.72 });
    expect(observer.hasDrawnAtLeastSince('charger', 1000, 10_000, 3.71)).toBe(false);
  });

  it('withdraws the rise when the draw falls back, and clears on a reading that is not live', () => {
    const { observer } = steppedUp();
    expect(observer.hasDrawnAtLeastSince('charger', 1000, 2300, 4.15)).toBe(true);
    observe(observer, reading('charger', 3.7, 2600), 2700);
    expect(observer.hasDrawnAtLeastSince('charger', 1000, 2300, 4.15)).toBe(false);
    observe(observer, { ...reading('charger', 3.7, 2800), available: false }, 2900);
    expect(observer.getLiveDrawAt('charger', 2900)).toBeNull();
  });
});

describe('restore cooldown early release for a running stepped step-up', () => {
  it('releases once the rise arrived before the home value was measured', () => {
    const { state, deps, nowTs, devices } = steppedUp();
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
  });

  it.each([
    ['the draw did not rise far enough', { risenKw: 4.1 }],
    ['the rise arrived after the home value was measured', { risenReceivedAtMs: 2400 }],
    ['a small step rose less than the floor', { planningPowerKw: 3.9, risenKw: 3.95 }],
  ])('keeps the timer when %s', (_label, options) => {
    const { state, deps, nowTs, devices } = steppedUp(options);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
  });

  it('releases a small step once it rose by the floor', () => {
    const { state, deps, nowTs, devices } = steppedUp({ planningPowerKw: 3.9, risenKw: 4.05 });
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(false);
  });

  it('does not count a higher draw reached before the step-up', () => {
    const observer = new ObservedDeviceStateProjection();
    const { state, deps, nowTs, devices } = steppedUp();
    observe(observer, reading('charger', 4.6, 200), 200);
    observe(observer, reading('charger', 3.7, 500), 500);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, { ...deps, drawEvidence: observer }, devices, nowTs).inRestoreCooldown)
      .toBe(true);
  });

  it('keeps the timer when the draw before the step-up is unknown', () => {
    const { state, deps, nowTs, devices } = steppedUp();
    state.actuation.markRestore('charger', 400);
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs).inRestoreCooldown).toBe(true);
  });

  it('keeps the doubled cooldown after instability', () => {
    const { state, deps, nowTs, devices } = steppedUp();
    state.restoreBackoff.noteInstability(1500);
    const timing = buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, nowTs);
    expect(timing.restoreCooldownMs).toBe(600000);
    expect(timing.inRestoreCooldown).toBe(true);
  });

  it('keeps the timer while the step command is unconfirmed', () => {
    const { state, deps, nowTs } = steppedUp();
    const pending = [steppedPlanDevice({ id: 'charger', planningPowerKw: 4.6, stepCommandStatus: 'pending' })];
    expect(buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, pending, nowTs).inRestoreCooldown).toBe(true);
  });
});

// An amp ladder, 6 to 16 A, at `wattsPerAmp` (230 W on one phase, 690 W on three).
const ampLadder = (wattsPerAmp: number) => ({
  steps: [{ id: 'off', planningPowerW: 0 }, ...Array.from({ length: 11 }, (_, index) => (
    { id: `${index + 6}a`, planningPowerW: (index + 6) * wattsPerAmp }
  ))],
});

// A charger at 6 A stepped up to 7 A at 1000; its reading moved at 2000 (received 2100),
// before the home value changed at 2300.
function ampStepUp(wattsPerAmp: number, risenKw: number) {
  const observer = new ObservedDeviceStateProjection();
  const state = createPlanEngineState(1);
  state.restoreBackoff.clearStartupBlock(1);
  state.actuation.markRestore('charger', 1000);
  observe(observer, reading('charger', 6 * wattsPerAmp / 1000, 500), 500);
  observe(observer, reading('charger', risenKw, 2000), 2100);
  const deps: RestoreDeps = {
    powerTracker: homeReading(2300, 2500, 3000),
    drawEvidence: observer,
    getShedBehavior: () => ({ action: 'turn_off' }),
    temperatureSetpoints: new Map(), structuredLog: testLogger, admissionCeiling: null,
  };
  const devices = [steppedPlanDevice({
    id: 'charger', isEvCharger: true, steppedLoadProfile: ampLadder(wattsPerAmp), selectedStepId: '7a',
  })];
  return buildRestoreTiming(state, { kind: 'on', kw: 8 }, deps, devices, 4000).inRestoreCooldown;
}

describe('restore cooldown early release for a step smaller than the fluctuation floor', () => {
  // Lab, 2026-11-05: a one-phase charger climbed 6 to 8 A in 11 minutes, each 230 W
  // step short of the 0.3 kW floor and so waiting out the whole five minutes.
  it('releases a one-phase 1 A step once it rose by half its rung', () => {
    expect(ampStepUp(230, 1.61)).toBe(false);
    expect(ampStepUp(230, 1.52)).toBe(false);
  });

  it('keeps the timer for a one-phase step that rose less than half its rung', () => {
    expect(ampStepUp(230, 1.48)).toBe(true);
  });

  it('keeps the 0.3 kW floor for a three-phase 1 A step', () => {
    expect(ampStepUp(690, 4.14 + 0.23)).toBe(true);
    expect(ampStepUp(690, 4.14 + 0.35)).toBe(false);
  });
});

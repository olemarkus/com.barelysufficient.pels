import { describe, expect, it, vi } from 'vitest';
import { createBinaryCommandReachability, TURN_ON_KEPT_MS } from '../../lib/plan/admission/binaryCommandReachability';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';

/** A device whose on/off switch was never chosen in setup. */
const UNCHOSEN = { binarySwitchGeneration: undefined };

const buildReachability = () => {
  const requestRebuild = vi.fn();
  const scheduleRebuild = vi.fn();
  const clearScheduledRebuild = vi.fn();
  return {
    reachability: createBinaryCommandReachability(
      requestRebuild,
      scheduleRebuild,
      clearScheduledRebuild,
    ),
    requestRebuild,
    scheduleRebuild,
    clearScheduledRebuild,
  };
};

describe('binary command reachability', () => {
  it('schedules the semantic confirmation deadline for an accepted resume', () => {
    const { reachability, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater',
      desired: true,
      startedAtMs: 1_000,
      confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS, ...UNCHOSEN,
    });

    expect(scheduleRebuild).toHaveBeenCalledWith('heater', 91_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
  });

  it('temporarily makes any failed binary resume uncommandable', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true, refused: true });

    expect(requestRebuild).toHaveBeenCalledOnce();
    expect(scheduleRebuild).toHaveBeenCalledWith('heater', 910_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_refused' });
    vi.setSystemTime(910_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('tries a refused start again, and forgets the refusal once the device runs', () => {
    // A charger that refuses a resume (its car has finished, say) may accept the
    // next one, and one that starts by itself needs no retry at all.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    const project = (observedOn = false) => reachability
      .project({ deviceId: 'charger', base: true, observedOn, available: true, ...UNCHOSEN });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true, refused: true });
    expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_refused' });
    vi.setSystemTime(15 * 60_000);
    expect(project()).toEqual({ commandableNow: true, reason: 'none' });

    // Refused again: the wait grows, and the retry still comes.
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true, refused: true });
    vi.setSystemTime(44 * 60_000);
    expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_refused' });
    vi.setSystemTime(45 * 60_000);
    expect(project()).toEqual({ commandableNow: true, reason: 'none' });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true, refused: true });
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    expect(project()).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('reads a start that got no answer after a refused one as unanswered', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true, refused: true });
    reachability.lifecycle.onTimedOut?.({ deviceId: 'charger', desired: true });
    expect(reachability.project({ deviceId: 'charger', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.useRealTimers();
  });

  it('reads a start whose write failed without a refusal as unanswered, on the same ladder', () => {
    // A busy or unavailable Homey (an HTTP 503, say) fails the write before the
    // device has said anything, so the dispatch marks it no refusal.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, requestRebuild } = buildReachability();
    const project = () => reachability
      .project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true });
    expect(requestRebuild).toHaveBeenCalledOnce();
    expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.setSystemTime(15 * 60_000);
    expect(project()).toEqual({ commandableNow: true, reason: 'none' });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true });
    vi.setSystemTime(44 * 60_000);
    expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.setSystemTime(45 * 60_000);
    expect(project()).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  /**
   * `onDispatchFailed` and `onTimedOut` used to be the same function, and that
   * is what let a device observation drive the planner: the sweep that raises
   * `onTimedOut` runs on whichever lane called it, including the observation
   * lane (`setup/appInit/planObservedStateSubscription.ts` →
   * `syncLivePlanState`). The bookkeeping is identical on both lanes; only the
   * immediate rebuild request differs.
   */
  it('records a timeout failure and arms the retry without requesting a rebuild', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true });

    // The lane that must stay silent...
    expect(requestRebuild).not.toHaveBeenCalled();
    // ...while losing none of the escalation it is responsible for.
    expect(scheduleRebuild).toHaveBeenCalledWith('heater', 910_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.useRealTimers();
  });

  it('backs off 5, 10, then every 15 minutes after each start the device undoes right after it is confirmed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, requestRebuild } = buildReachability();
    const project = (observedOn: boolean) => reachability
      .project({ deviceId: 'heater', base: true, observedOn, available: true, ...UNCHOSEN });
    const startAndRevert = (atMs: number) => {
      vi.setSystemTime(atMs);
      reachability.lifecycle.onDispatchAccepted?.({
        deviceId: 'heater', desired: true, startedAtMs: atMs, confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
        ...UNCHOSEN,
      });
      reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: atMs });
      // Projected while the device is still on: the start has not yet held.
      expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
      vi.setSystemTime(atMs + 400);
      reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: atMs + 400 });
    };
    const expectRetryAfter = (revertedAtMs: number, waitMinutes: number) => {
      vi.setSystemTime(revertedAtMs + waitMinutes * 60_000 - 1);
      expect(project(false)).toEqual({ commandableNow: false, reason: 'binary_command_reverted' });
      vi.setSystemTime(revertedAtMs + waitMinutes * 60_000);
      expect(project(false)).toEqual({ commandableNow: true, reason: 'none' });
    };

    let atMs = 0;
    for (const waitMinutes of [5, 10, 15, 15]) {
      startAndRevert(atMs);
      expectRetryAfter(atMs + 400, waitMinutes);
      atMs += (waitMinutes + 1) * 60_000;
    }
    expect(requestRebuild).not.toHaveBeenCalled();

    // A start that went off 12 minutes later had not been kept long enough: next rung.
    const confirmStart = (startAtMs: number) => {
      vi.setSystemTime(startAtMs);
      reachability.lifecycle.onDispatchAccepted?.({
        deviceId: 'heater', desired: true, startedAtMs: startAtMs,
        confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS, ...UNCHOSEN,
      });
      reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: startAtMs });
    };
    confirmStart(atMs);
    vi.setSystemTime(atMs + 12 * 60_000);
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    expectRetryAfter(atMs + 12 * 60_000, 15);
    atMs += 30 * 60_000;

    // A start the device kept for 15 minutes clears the count, even when no
    // projection ran in between.
    confirmStart(atMs);
    vi.setSystemTime(atMs + TURN_ON_KEPT_MS);
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    expectRetryAfter(atMs + TURN_ON_KEPT_MS, 5);
    vi.useRealTimers();
  });

  it('keeps the count when the device is projected on before its retried start is confirmed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    const project = (observedOn: boolean) => reachability
      .project({ deviceId: 'heater', base: true, observedOn, available: true, ...UNCHOSEN });
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: 0 });

    vi.setSystemTime(5 * 60_000);
    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: true, startedAtMs: Date.now(), confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
      ...UNCHOSEN,
    });
    // The device reports ON, and a plan read projects it before the settle
    // sweep confirms the start: that is the retry settling, not a release.
    vi.setSystemTime(5 * 60_000 + 1_000);
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: 5 * 60_000 + 1_000 });
    vi.setSystemTime(5 * 60_000 + 1_400);
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });

    // The second step of the ladder, not the first again.
    vi.setSystemTime(5 * 60_000 + 1_400 + 10 * 60_000 - 1);
    expect(project(false)).toEqual({ commandableNow: false, reason: 'binary_command_reverted' });
    vi.setSystemTime(5 * 60_000 + 1_400 + 10 * 60_000);
    expect(project(false)).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('releases the back-off for a device that comes on by itself while it waits', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    const project = (observedOn: boolean) => reachability
      .project({ deviceId: 'heater', base: true, observedOn, available: true, ...UNCHOSEN });
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: 0 });
    vi.setSystemTime(60_000);
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    expect(project(false)).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('forgets the count of a watched start once PELS turns the device off itself', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: 0 });
    vi.setSystemTime(5 * 60_000);
    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: true, startedAtMs: Date.now(), confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
      ...UNCHOSEN,
    });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    vi.setSystemTime(8 * 60_000);
    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: false, startedAtMs: Date.now(),
      confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS, ...UNCHOSEN,
    });
    vi.setSystemTime(60 * 60_000);
    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: true, startedAtMs: Date.now(), confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
      ...UNCHOSEN,
    });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    vi.setSystemTime(61 * 60_000);
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    // The first step of the ladder again, not the second.
    vi.setSystemTime(66 * 60_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('backs off 5 minutes for an OFF long after a first, clean start', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: true, startedAtMs: 0, confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
      ...UNCHOSEN,
    });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true, settledAtMs: 0 });
    vi.setSystemTime(12 * 60_000);
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: Date.now() });
    vi.setSystemTime(17 * 60_000 - 1);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_reverted' });
    vi.setSystemTime(17 * 60_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('keeps 15, 30 and 60 minutes for a start that timed out after an undone one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true });
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true });
    vi.setSystemTime(30 * 60_000 - 1);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.useRealTimers();
  });

  it('keeps the dispatch lane requesting a rebuild, and counts both lanes the same', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();

    // A transport answer is not an observation, so this one still asks.
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true });
    expect(requestRebuild).toHaveBeenCalledOnce();

    // Second failure, other lane: the backoff still advances to the 30 min rung,
    // so staying quiet cost no bookkeeping.
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true });
    expect(requestRebuild).toHaveBeenCalledOnce();
    expect(scheduleRebuild).toHaveBeenLastCalledWith('heater', 1_810_000);
    vi.useRealTimers();
  });

  it('does not apply resume reachability to turn-off commands', () => {
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onDispatchAccepted?.({
      deviceId: 'heater', desired: false, startedAtMs: 1_000, confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS,
      ...UNCHOSEN,
    });
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: false });

    expect(requestRebuild).not.toHaveBeenCalled();
    expect(scheduleRebuild).not.toHaveBeenCalled();
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
  });

  it('backs off a stop the device refused, and forgets it once the device is off', () => {
    // A socket whose own settings forbid switching it off answers every stop
    // with an error. Retrying on each meter reading cannot succeed.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();
    const project = (observedOn: boolean) => reachability.project({
      deviceId: 'socket', base: true, observedOn, available: true, ...UNCHOSEN,
    });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'socket', desired: false, refused: true });
    // The next whole-home reading picks another lever; asking for a rebuild
    // here could let a held stop be sent again at once.
    expect(requestRebuild).not.toHaveBeenCalled();
    expect(scheduleRebuild).toHaveBeenLastCalledWith('socket', 900_000);
    expect(project(true)).toEqual({ commandableNow: false, reason: 'binary_command_refused' });

    vi.setSystemTime(900_000);
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'socket', desired: false, refused: true });
    expect(scheduleRebuild).toHaveBeenLastCalledWith('socket', 900_000 + 1_800_000);

    expect(project(false)).toEqual({ commandableNow: true, reason: 'none' });
    expect(project(true)).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('leaves a stop without a refusal on its own retry path', () => {
    const { reachability, requestRebuild, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'relay', desired: false });
    reachability.lifecycle.onTimedOut?.({ deviceId: 'relay', desired: false, refused: true });

    expect(requestRebuild).not.toHaveBeenCalled();
    expect(scheduleRebuild).not.toHaveBeenCalled();
    expect(reachability.project({ deviceId: 'relay', base: true, observedOn: true, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
  });

  it('counts refused stops and failed starts separately', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, scheduleRebuild } = buildReachability();

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true });
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: false, refused: true });
    expect(scheduleRebuild).toHaveBeenLastCalledWith('heater', 900_000);
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true });
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: true, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_refused' });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: false });
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: true, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('clears resume backoff from late observed on or unavailable-to-available recovery', () => {
    const { reachability } = buildReachability();
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true });
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: true, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true });
    expect(reachability.project({ deviceId: 'charger', base: false, observedOn: false, available: false, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'none' });
    expect(reachability.project({ deviceId: 'charger', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
  });

  it('tries a charger again once its car is plugged in after the failed start', () => {
    // A charger left waiting to start often starts once the car is plugged in
    // again; the hour-long backoff from earlier failures no longer applies.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, clearScheduledRebuild } = buildReachability();
    const project = (connectedAtMs?: number) => reachability.project({
      deviceId: 'charger', base: true, observedOn: false, available: true, ...UNCHOSEN,
      ...(connectedAtMs !== undefined ? { connectedAtMs } : {}),
    });

    for (const atMs of [0, 15 * 60_000, 45 * 60_000]) {
      vi.setSystemTime(atMs);
      reachability.lifecycle.onTimedOut?.({ deviceId: 'charger', desired: true });
    }
    vi.setSystemTime(50 * 60_000);
    // The connection that was already there when the start failed changes nothing.
    expect(project(-60 * 60_000)).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_retry' });

    expect(project(48 * 60_000)).toEqual({ commandableNow: true, reason: 'none' });
    expect(clearScheduledRebuild).toHaveBeenCalledWith('charger');

    // A start that fails in the new session backs off again from the first delay.
    reachability.lifecycle.onTimedOut?.({ deviceId: 'charger', desired: true });
    expect(project(48 * 60_000)).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.setSystemTime(65 * 60_000);
    expect(project(48 * 60_000)).toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('tries a charger with its car on the cable again every 15 minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, scheduleRebuild } = buildReachability();
    const project = (connectedAtMs?: number) => reachability.project({
      deviceId: 'charger', base: true, observedOn: false, available: true, ...UNCHOSEN,
      ...(connectedAtMs !== undefined ? { connectedAtMs } : {}),
    });
    const failAt = (atMs: number) => {
      vi.setSystemTime(atMs);
      reachability.lifecycle.onTimedOut?.({ deviceId: 'charger', desired: true });
      expect(project(-60 * 60_000)).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    };

    for (const atMs of [0, 15 * 60_000, 30 * 60_000]) failAt(atMs);
    expect(scheduleRebuild.mock.calls.map(([, dueAtMs]) => dueAtMs))
      .toEqual([15 * 60_000, 30 * 60_000, 45 * 60_000]);
    vi.setSystemTime(45 * 60_000);
    expect(project(-60 * 60_000)).toEqual({ commandableNow: true, reason: 'none' });

    // Unplugged, the usual 30 and 60 minutes apply again.
    project();
    failAt(45 * 60_000);
    project();
    reachability.lifecycle.onTimedOut?.({ deviceId: 'charger', desired: true });
    expect(scheduleRebuild).toHaveBeenLastCalledWith('charger', 105 * 60_000);
    vi.useRealTimers();
  });

  it('tries a connected charger whose start did not stick on the 5/10/15 ladder', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, scheduleRebuild } = buildReachability();
    const project = () => reachability.project({
      deviceId: 'charger', base: true, observedOn: false, available: true, ...UNCHOSEN, connectedAtMs: -60 * 60_000,
    });
    for (const atMs of [0, 5 * 60_000, 15 * 60_000]) {
      vi.setSystemTime(atMs);
      reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'charger', desired: true, settledAtMs: atMs });
      expect(project()).toEqual({ commandableNow: false, reason: 'binary_command_reverted' });
    }
    expect(scheduleRebuild.mock.calls.map(([, dueAtMs]) => dueAtMs))
      .toEqual([5 * 60_000, 15 * 60_000, 30 * 60_000]);
    vi.useRealTimers();
  });

  it('counts the reverted back-off from the OFF, not from the sweep that noticed it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, scheduleRebuild } = buildReachability();
    // The settle sweep notices the OFF 25 seconds after the device reported it.
    vi.setSystemTime(25_000);
    reachability.lifecycle.onTurnOnReverted?.({ deviceId: 'heater', desired: true, settledAtMs: 0 });
    expect(scheduleRebuild).toHaveBeenLastCalledWith('heater', 5 * 60_000);
    vi.setSystemTime(5 * 60_000 - 1);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_reverted' });
    vi.setSystemTime(5 * 60_000);
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: true, reason: 'none' });
    vi.useRealTimers();
  });

  it('keeps a refused stop backed off when a charger is plugged in again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability } = buildReachability();
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: false, refused: true });
    vi.setSystemTime(60_000);
    expect(reachability.project({
      deviceId: 'charger', base: true, observedOn: true, available: true, ...UNCHOSEN, connectedAtMs: 30_000,
    })).toEqual({ commandableNow: false, reason: 'binary_command_refused' });
    vi.useRealTimers();
  });

  it('forgets a back-off earned on a switch the owner has since replaced', () => {
    // Choosing another on/off switch in setup re-binds the device. The old
    // switch's unanswered starts say nothing about the new one.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { reachability, scheduleRebuild, clearScheduledRebuild } = buildReachability();
    const project = (binarySwitchGeneration: number) => reachability.project({
      deviceId: 'heater', base: true, observedOn: false, available: true, binarySwitchGeneration,
    });
    for (const atMs of [0, 15 * 60_000, 45 * 60_000]) {
      vi.setSystemTime(atMs);
      reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true, binarySwitchGeneration: 1 });
    }
    expect(scheduleRebuild).toHaveBeenLastCalledWith('heater', 105 * 60_000);
    expect(project(1)).toEqual({ commandableNow: false, reason: 'binary_command_retry' });

    expect(project(2)).toEqual({ commandableNow: true, reason: 'none' });
    expect(clearScheduledRebuild).toHaveBeenLastCalledWith('heater');

    // The new switch's first failure waits the first step of the ladder.
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true, binarySwitchGeneration: 2 });
    expect(scheduleRebuild).toHaveBeenLastCalledWith('heater', 60 * 60_000);
    expect(project(2)).toEqual({ commandableNow: false, reason: 'binary_command_retry' });
    vi.useRealTimers();
  });

  it('forgets a back-off when a switch is chosen for the first time', () => {
    const { reachability } = buildReachability();
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true, ...UNCHOSEN });
    expect(reachability.project({
      deviceId: 'heater', base: true, observedOn: false, available: true, binarySwitchGeneration: 1,
    })).toEqual({ commandableNow: true, reason: 'none' });
  });

  it('does not clear an on-command backoff from an off confirmation', () => {
    const { reachability } = buildReachability();
    reachability.lifecycle.onTimedOut?.({ deviceId: 'heater', desired: true });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: false });
    expect(reachability.project({ deviceId: 'heater', base: true, observedOn: false, available: true, ...UNCHOSEN }))
      .toEqual({ commandableNow: false, reason: 'binary_command_retry' });
  });

  it('clears reachability state on confirmation, pruning, and disposal', () => {
    const { reachability, clearScheduledRebuild } = buildReachability();
    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'heater', desired: true });
    reachability.lifecycle.onConfirmed?.({ deviceId: 'heater', desired: true });
    expect(clearScheduledRebuild).toHaveBeenCalledWith('heater');

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'charger', desired: true });
    reachability.prune(new Set());
    expect(clearScheduledRebuild).toHaveBeenCalledWith('charger');

    reachability.lifecycle.onDispatchFailed?.({ deviceId: 'boiler', desired: true });
    reachability.dispose();
    expect(clearScheduledRebuild).toHaveBeenCalledWith('boiler');
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  isEndingUserGoal,
  resolveDeadlineAction,
  resolveDeadlineFallbackResult,
  TERMINAL_RELEASE_DISARM_GRACE_MS,
} from '../../lib/objectives/deferredObjectives/deadlineLifecycle';
import { createDeadlineLifecycle } from '../../lib/objectives/deferredObjectives/deadlineLifecycleRuntime';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';

const deadlineAtMs = 1_760_000_000_000;
const legacy = {
  kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs, targetTemperatureC: 22,
} as const satisfies StoredObjectiveEntry;
const stamped = {
  ...legacy,
  goalIdentity: { version: 1, id: 'goal-1', revision: 1, startsAtMs: deadlineAtMs - 3600000 },
} as const satisfies StoredObjectiveEntry;

describe('deadline goal identity', () => {
  it('only accepts the current enabled revision at or after its deadline', () => {
    expect(isEndingUserGoal(stamped, { ...stamped }, deadlineAtMs)).toBe(true);
    expect(isEndingUserGoal(stamped, stamped, deadlineAtMs - 1)).toBe(false);
    expect(isEndingUserGoal(stamped, { ...stamped, enabled: false }, deadlineAtMs)).toBe(false);
    expect(isEndingUserGoal(stamped, {
      ...stamped, goalIdentity: { ...stamped.goalIdentity, revision: 2 },
    }, deadlineAtMs)).toBe(false);
    expect(isEndingUserGoal(stamped, {
      ...stamped, goalIdentity: { ...stamped.goalIdentity, id: 'goal-2' },
    }, deadlineAtMs)).toBe(false);
  });

  it('requires an exact still-legacy match when the evaluated row has no revision', () => {
    expect(isEndingUserGoal(legacy, { ...legacy }, deadlineAtMs)).toBe(true);
    expect(isEndingUserGoal(legacy, { ...legacy, targetTemperatureC: 19 }, deadlineAtMs)).toBe(false);
    expect(isEndingUserGoal(legacy, stamped, deadlineAtMs)).toBe(false);
  });

  it('leaves preparation to its own lifecycle', () => {
    const preparation: StoredObjectiveEntry = {
      ...legacy,
      preparation: { scheduleId: 'schedule', occurrenceKey: '2025-10-09|09:00', atMs: deadlineAtMs, mode: 'Home' },
    };
    expect(isEndingUserGoal(legacy, preparation, deadlineAtMs)).toBe(false);
    expect(isEndingUserGoal(preparation, preparation, deadlineAtMs)).toBe(false);
  });
});

describe('terminal fallback', () => {
  const graceEndMs = deadlineAtMs + TERMINAL_RELEASE_DISARM_GRACE_MS;

  it.each(['sub_home', 'source_device'] as const)('disarms without commanding a %s device', (scope) => {
    expect(resolveDeadlineAction(stamped, {
      scope, managed: true, control: 'needs_fallback',
    }, deadlineAtMs)).toEqual({ kind: 'disarm_without_fallback' });
  });

  it.each(['standing', 'manual'] as const)('hands control safely to %s', (control) => {
    expect(resolveDeadlineAction(stamped, {
      scope: 'main', managed: true, control,
    }, deadlineAtMs)).toEqual({ kind: 'disarm_without_fallback' });
  });

  it('never sends a fallback request while home scope or standing authority is unavailable', () => {
    expect(resolveDeadlineAction(stamped, {
      scope: 'unavailable', managed: true, control: 'needs_fallback',
    }, graceEndMs - 1)).toEqual({ kind: 'wait_without_fallback' });
    expect(resolveDeadlineAction(stamped, {
      scope: 'main', managed: true, control: 'unavailable',
    }, graceEndMs)).toEqual({ kind: 'disarm_without_fallback' });
  });

  it('retains a pending authorized fallback before grace and releases its lease at expiry', () => {
    const beforeGrace = { kind: 'attempt_fallback', graceElapsed: false } as const;
    expect(resolveDeadlineFallbackResult(beforeGrace, 'pending')).toBe('wait_with_fallback');
    expect(resolveDeadlineFallbackResult(beforeGrace, 'undriveable')).toBe('wait_without_fallback');
    expect(resolveDeadlineFallbackResult(beforeGrace, 'settled')).toBe('disarm');
    expect(resolveDeadlineFallbackResult({ ...beforeGrace, graceElapsed: true }, 'pending')).toBe('disarm');
  });
});

describe('deadline lifecycle authority', () => {
  it.each([
    { afterOutage: 'none', fallbackRequests: 1, elapsedMs: 30_000 },
    { afterOutage: 'continues', fallbackRequests: 0, elapsedMs: 30_000 },
    { afterOutage: 'unavailable', fallbackRequests: 0, elapsedMs: TERMINAL_RELEASE_DISARM_GRACE_MS },
  ] as const)(
    'defers fallback during an unavailable preparation read, then handles $afterOutage',
    ({ afterOutage, fallbackRequests, elapsedMs }) => {
      const convergeFallback = vi.fn(() => 'settled' as const);
      const expireGoal = vi.fn();
      const readPreparationContinuation = vi.fn<() => 'none' | 'continues' | 'unavailable'>()
        .mockReturnValueOnce('unavailable').mockReturnValue(afterOutage);
      const lifecycle = createDeadlineLifecycle({
        readGoal: () => ({ state: 'present', entry: stamped }),
        readScope: () => 'main',
        isManaged: () => true,
        hasManualControl: () => false,
        hasStandingControl: () => false,
        readPreparationContinuation,
        convergeFallback,
        abandonFallback: vi.fn(),
        expireGoal,
      });

      lifecycle.onDeadlineReached('heater', stamped, deadlineAtMs);
      expect(convergeFallback).not.toHaveBeenCalled();
      expect(expireGoal).not.toHaveBeenCalled();

      const retryAtMs = deadlineAtMs + elapsedMs;
      lifecycle.onDeadlineReached('heater', stamped, retryAtMs);
      expect(convergeFallback).toHaveBeenCalledTimes(fallbackRequests);
      expect(expireGoal).toHaveBeenCalledExactlyOnceWith('heater', stamped, retryAtMs);
    },
  );

  it('does not request fallback or disarm for a replaced goal with the same deadline', () => {
    const current = {
      ...stamped, goalIdentity: { ...stamped.goalIdentity, id: 'new' },
    };
    const convergeFallback = vi.fn(() => 'pending' as const);
    const expireGoal = vi.fn();
    const lifecycle = createDeadlineLifecycle({
      readGoal: () => ({ state: 'present', entry: current }),
      readScope: () => 'main',
      isManaged: () => true,
      hasManualControl: () => false,
      hasStandingControl: () => false,
      convergeFallback,
      abandonFallback: vi.fn(),
      expireGoal,
    });
    lifecycle.onDeadlineReached('heater', stamped, deadlineAtMs);
    expect(convergeFallback).not.toHaveBeenCalled();
    expect(expireGoal).not.toHaveBeenCalled();
  });
});

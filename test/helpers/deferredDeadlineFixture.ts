import { vi } from 'vitest';
import type { SmartTaskAppContext } from '../../setup/appInit/runtimeUserObjectives';
import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import { bindDeadlineLifecycle } from '../../setup/appInit/deferredObjectiveLifecycle';
import { partialDouble } from './partialDouble';

const owners = new WeakMap<SmartTaskAppContext, ReturnType<typeof bindDeadlineLifecycle>>();

/** Drive the terminal hook with the entry the test evaluated at the deadline. */
export function handleDeferredDeadlineReached(
  ctx: SmartTaskAppContext, deviceId: string, deadlineAtMs: number, nowMs: number,
): void {
  const snapshot = readObjectiveForDeviceState(ctx.readUserObjectiveStore(), deviceId);
  if (snapshot.state !== 'present' || snapshot.entry.deadlineAtMs !== deadlineAtMs) return;

  // eslint-disable-next-line no-param-reassign -- Install the test recorder before binding the deadline owner.
  ctx.deferredObjectivePlanHistoryRecorder ??= partialDouble<DeferredObjectivePlanHistoryRecorder>({
    finalizeElapsedDeadline: vi.fn(),
    canFinalizeDeadline: vi.fn(() => true),
    flushIfDirty: vi.fn(),
  });
  const owner = owners.get(ctx) ?? bindDeadlineLifecycle(ctx);
  owners.set(ctx, owner);
  owner.onDeadlineReached(deviceId, snapshot.entry, nowMs);
}

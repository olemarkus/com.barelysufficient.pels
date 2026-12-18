import type { SmartTaskAppContext } from './appInit/runtimeUserObjectives';
import { updateUserObjectivePermission } from '../lib/objectives/deferredObjectives/objectiveWrite';
import type { SmartTaskCommandPort } from '../lib/objectives/deferredObjectives/smartTaskCommands';
import { readAllObjectives, writeObjective } from '../lib/objectives/deferredObjectives';
import { buildDeferredObjectiveDeviceWriteDeps } from './appInit/deferredRecorders';
import { resolveSmartTaskHomeScope } from './appInit/smartTaskHomeScope';
import type { SmartTaskCandidateDevice } from '../packages/contracts/src/smartTaskEdit';

/** Bind the live store and hardened per-device write; commands stay with objectives. */
export const createSmartTaskCommandPort = (
  ctx: SmartTaskAppContext,
): SmartTaskCommandPort => ({
  getDeferredObjectiveSettings: () => readAllObjectives(ctx.readUserObjectiveStore()),
  updateUserObjectivePermission: (deviceId, key, mode) => updateUserObjectivePermission(
    buildDeferredObjectiveDeviceWriteDeps(ctx, ctx.getNow().getTime()), deviceId, key, mode,
  ),
  upsertDeferredObjectiveForDevice: (deviceId, deviceName, entry) =>
    writeObjective(
      buildDeferredObjectiveDeviceWriteDeps(ctx, ctx.getNow().getTime()),
      { intent: 'deadline', deviceId, deviceName, entry },
    ),
});

export const createScheduledSmartTaskHost = (
  ctx: SmartTaskAppContext, listTaskDevices: () => SmartTaskCandidateDevice[],
) => ({
  ...createSmartTaskCommandPort(ctx),
  listTaskDevices,
  resolveSmartTaskHomeScope: (deviceId: string) => resolveSmartTaskHomeScope(ctx, deviceId),
  handleOperatingModeChange: (mode: string) => ctx.handleOperatingModeChange(mode),
  settings: ctx.homey.settings,
  getNowMs: () => ctx.getNow().getTime(),
});

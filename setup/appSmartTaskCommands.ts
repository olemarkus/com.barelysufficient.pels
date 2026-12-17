import { readRuntimeUserObjectives } from './appInit/runtimeUserObjectives';
import type { AppContext } from '../lib/app/appContext';
import { updateUserObjectivePermission } from '../lib/objectives/deferredObjectives/objectiveWrite';
import type { SmartTaskCommandPort } from '../lib/objectives/deferredObjectives/smartTaskCommands';
import { readAllObjectives, upsertObjectiveForDevice } from '../lib/objectives/deferredObjectives';
import { buildDeferredObjectiveDeviceWriteDeps } from './appInit/deferredRecorders';
import { resolveSmartTaskHomeScope } from './appInit/smartTaskHomeScope';
import type { SmartTaskCandidateDevice } from '../packages/contracts/src/smartTaskEdit';

/** Bind the live store and hardened per-device write; commands stay with objectives. */
export const createSmartTaskCommandPort = (
  ctx: AppContext, preparationWrites?: Parameters<typeof buildDeferredObjectiveDeviceWriteDeps>[2],
): SmartTaskCommandPort => ({
  getDeferredObjectiveSettings: () => readAllObjectives(readRuntimeUserObjectives(ctx)),
  updateUserObjectivePermission: (deviceId, key, mode) => updateUserObjectivePermission(
    buildDeferredObjectiveDeviceWriteDeps(ctx, ctx.getNow().getTime(), preparationWrites), deviceId, key, mode,
  ),
  upsertDeferredObjectiveForDevice: (deviceId, deviceName, entry, rescue, departure = 'preserve') =>
    upsertObjectiveForDevice(
      buildDeferredObjectiveDeviceWriteDeps(ctx, ctx.getNow().getTime(), preparationWrites),
      deviceId, deviceName, entry, rescue, departure,
    ),
});

export const createScheduledSmartTaskHost = (
  ctx: AppContext, listTaskDevices: () => SmartTaskCandidateDevice[],
  preparationWrites?: Parameters<typeof buildDeferredObjectiveDeviceWriteDeps>[2],
) => ({
  ...createSmartTaskCommandPort(ctx, preparationWrites),
  listTaskDevices,
  resolveSmartTaskHomeScope: (deviceId: string) => resolveSmartTaskHomeScope(ctx, deviceId),
  handleOperatingModeChange: (mode: string) => ctx.handleOperatingModeChange(mode),
  settings: ctx.homey.settings,
  getNowMs: () => ctx.getNow().getTime(),
});

import type { AppContext } from '../lib/app/appContext';
import { readObjectiveForDeviceState } from '../lib/objectives/deferredObjectives/objectiveStore';
import type { SmartTaskCommandPort } from '../lib/objectives/deferredObjectives/smartTaskCommands';
import { readAllObjectives, upsertObjectiveForDevice } from '../lib/objectives/deferredObjectives';
import { buildDeferredObjectiveDeviceWriteDeps } from './appInit/deferredRecorders';
import { resolveSmartTaskHomeScope } from './appInit/smartTaskHomeScope';
import type { SmartTaskCandidateDevice } from '../packages/contracts/src/smartTaskEdit';

/** Bind the live store and hardened per-device write; commands stay with objectives. */
export const createSmartTaskCommandPort = (
  ctx: AppContext, preparationWrites?: Parameters<typeof buildDeferredObjectiveDeviceWriteDeps>[2],
): SmartTaskCommandPort => ({
  getDeferredObjectiveSettings: () => readAllObjectives(ctx.homey.settings),
  readObjective: (deviceId) => readObjectiveForDeviceState(ctx.homey.settings, deviceId),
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

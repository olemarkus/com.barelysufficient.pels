import { state } from './state.ts';
import { assessSetupDevice } from './setupJobs.ts';
import { resolveSetupBatteryGoal } from './setupBatteryPlan.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import type { SetupReviewDevice } from './views/SetupJourney.tsx';
import { chargingPriorityGroup, orderModePriorityDevices, rankDisplayedModePriorities } from './modePriorityDisplay.ts';
import { previewStatuses, readReviewTarget, type SetupPreview } from './setupPreview.ts';
import { readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { isMainPriceOnly } from './operatingMode.ts';

export const readReviewDevices = (preview: SetupPreview): SetupReviewDevice[] => {
  const managed = readMainHomeManagedDevices();
  if (managed.state !== 'ready') return [];
  const mode = state.loadedModeHomeId === MAIN_HOME_ID ? state.activeMode : null;
  const statuses = previewStatuses(preview);
  const ordered = mode === null ? managed.devices
    : orderModePriorityDevices(state.modePriorityCatalog, mode, managed.devices);
  return rankDisplayedModePriorities(ordered, chargingPriorityGroup)
    .map(({ item: device, rank }) => ({
      ...assessSetupDevice(device),
      status: statuses.get(device.id) ?? null,
      watchOnly: resolveSetupBatteryGoal(device)?.state === 'observe_only',
      configuration: [
        ...(mode === null || isMainPriceOnly() ? [] : [`Priority ${rank}`]),
        ...readReviewTarget(device, mode),
      ],
    }));
};

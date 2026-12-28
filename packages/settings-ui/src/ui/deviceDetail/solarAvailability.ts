import { MAIN_HOME_ID } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { getHomeIdForUiDevice } from '../homeScopeMembership.ts';
import { resolveSurplusControlAvailable, state } from '../state.ts';

export const isSurplusOptedIn = (deviceId: string): boolean => (
  state.priceOptimizationSettings[deviceId]?.surplusWilling === true
);

/**
 * Whether the page greys out this device's solar switch because the home's
 * surplus pool cannot open yet. The switch stays in view beside what is missing,
 * so an owner learns what solar control takes. A device already opted in keeps a
 * working switch, so its setting can always be cleared.
 */
export const solarSetupMissingFor = (deviceId: string): boolean => (
  state.devicesLoaded && getHomeIdForUiDevice(deviceId) === MAIN_HOME_ID
  && !resolveSurplusControlAvailable() && !isSurplusOptedIn(deviceId)
);

/** Whether a solar switch shows for a device: usable, already on, or greyed out beside what is missing. */
export const surplusControlVisibleFor = (deviceId: string): boolean => (
  resolveSurplusControlAvailable() || isSurplusOptedIn(deviceId) || solarSetupMissingFor(deviceId)
);

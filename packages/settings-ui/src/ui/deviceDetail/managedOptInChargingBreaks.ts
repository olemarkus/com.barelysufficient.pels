import { clearChargingBreaksDraft, readChargingBreaksDraft } from '../chargingBreaksDrafts.ts';
import { logSettingsError } from '../logging.ts';
import { trackSetupSave } from '../setupJourneyState.ts';
import { state } from '../state.ts';
import { showToastError } from '../toast.ts';
import { saveChargingBreaksEnabled } from './evChargingSessionSmoothing.ts';

/**
 * Turning Managed on for a charger whose setup card showed "Avoid charging
 * breaks" on saves that choice, with the Charging card's write, whichever
 * surface turned Managed on. Only a charger without an entry: an entry is the
 * owner's own choice. A held off choice stays held. `isStillWanted` is the
 * caller's Managed-intent check.
 */
export async function applyManagedOptInChargingBreaks(
  deviceId: string,
  refresh: () => void,
  isStillWanted: () => boolean,
): Promise<void> {
  if (state.latestDevices.find(({ id }) => id === deviceId)?.isEvCharger !== true) return;
  // A managed charger can now be a Smart task charger: the charger checks, these facts among them, read again.
  document.dispatchEvent(new Event('charging-control-changed'));
  if (readChargingBreaksDraft(deviceId) !== true || !isStillWanted()) return;
  try {
    if (state.evChargingSessionSmoothingSettings[deviceId] === undefined) {
      await trackSetupSave('charging-breaks', () => saveChargingBreaksEnabled(deviceId, true));
    }
  } catch (error) {
    await logSettingsError('Failed to turn on Avoid charging breaks', error, 'device detail');
    await showToastError(error, 'Failed to turn on Avoid charging breaks.');
  } finally {
    clearChargingBreaksDraft(deviceId);
    refresh();
  }
}

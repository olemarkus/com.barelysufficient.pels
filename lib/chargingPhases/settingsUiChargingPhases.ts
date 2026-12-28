import type { ChargingPhaseRead, ChargingPhaseReading } from '../../packages/contracts/src/chargingPhases';
import type { SettingsUiDeviceSnapshot } from '../../packages/contracts/src/settingsUi/devices';
import type { DecoratedDeviceSnapshot } from '../../packages/contracts/src/types';

/** Project the owner status and current transport observations independently for the charger page. */
export function readSettingsUiChargingPhases(
  device: Pick<DecoratedDeviceSnapshot, 'id' | 'isEvCharger'>,
  readPhaseControl: (deviceId: string) => ChargingPhaseRead | undefined,
  readMissingReadings: (deviceId: string) => readonly ChargingPhaseReading[] | undefined,
): Pick<SettingsUiDeviceSnapshot, 'chargingPhaseControl' | 'missingChargingPhaseReadings'> {
  const chargingPhaseControl = readPhaseControl(device.id);
  const missingChargingPhaseReadings = device.isEvCharger ? readMissingReadings(device.id) : undefined;
  return {
    ...(chargingPhaseControl ? { chargingPhaseControl } : {}),
    ...(missingChargingPhaseReadings?.length ? { missingChargingPhaseReadings } : {}),
  };
}

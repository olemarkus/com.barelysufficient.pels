import type { ChargerPhasePresets, ChargerPhasePresetsRead } from '../../../../contracts/src/settingsUi/devices.ts';
import { ensureChargerPhasePresetsRead } from '../chargerPhasePresets.ts';
import { takeOverManagedSocket } from '../devicePowerSetupWrites.ts';
import { isCurrentManagedControlIntent } from '../managedControlIntent.ts';
import { state } from '../state.ts';
import { applyManagedOptInControlMode } from './targetPowerConfig.ts';
import { applyManagedOptInLimit } from './managedOptInLimit.ts';
import { applyManagedOptInSolarCharging } from './managedOptInSolarCharging.ts';

// Keep other toggles synchronous until their save, including turning Managed back off.
export function readManagedOptInWiring(
  deviceId: string,
  checked: boolean,
): Promise<ChargerPhasePresetsRead> | undefined {
  if (!checked || !state.latestDevices.find((device) => device.id === deviceId)?.isEvCharger) return undefined;
  return ensureChargerPhasePresetsRead();
}

export async function applyManagedOptIn(
  deviceId: string,
  generation: number,
  presets: ChargerPhasePresets,
  refreshDevice: () => void,
  refreshLimit: () => void,
): Promise<void> {
  const isCurrent = () => isCurrentManagedControlIntent(deviceId, generation);
  if (!isCurrent()) return;
  await takeOverManagedSocket(deviceId, isCurrent);
  if (!isCurrent()) return;
  await applyManagedOptInControlMode(deviceId, presets, refreshDevice);
  // A later toggle on either surface can cancel opt-in during any write.
  if (!isCurrent()) return;
  await applyManagedOptInLimit(deviceId, refreshLimit, isCurrent);
  await applyManagedOptInSolarCharging(deviceId, refreshDevice, isCurrent);
  // A managed charger can be a Smart task charger now: the charger checks read again,
  // so its Avoid charging breaks switch and suggestion follow.
  if (state.latestDevices.find(({ id }) => id === deviceId)?.isEvCharger) {
    document.dispatchEvent(new Event('charging-control-changed'));
  }
}

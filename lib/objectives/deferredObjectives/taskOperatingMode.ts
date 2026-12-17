import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';

export function taskHasStandingControl(
  operating: HomeOperatingModeState | null, deviceId: string,
  priceEnabled: (id: string) => boolean, capacityEnabled: (id: string) => boolean,
): boolean | undefined {
  if (!operating) return undefined;
  return operating.mode === 'price_only' ? priceEnabled(deviceId) : capacityEnabled(deviceId);
}

type DrawEvidence = {
  getDeviceDrawCoveredSince(deviceId: string): number | undefined;
};

export function coversTaskDeliveryInterval(
  operating: HomeOperatingModeState | null, observer: DrawEvidence,
  deviceId: string, sinceMs: number,
): boolean {
  if (!operating) return false;
  const coveredSince = observer.getDeviceDrawCoveredSince(deviceId);
  return coveredSince !== undefined && coveredSince <= sinceMs;
}

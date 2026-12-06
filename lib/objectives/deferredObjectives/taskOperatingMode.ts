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
  isLiveMeasuredDraw(deviceId: string): boolean;
};

export function coversTaskDeliveryInterval(
  operating: HomeOperatingModeState | null, observer: DrawEvidence,
  deviceId: string, sinceMs: number, purpose: 'history' | 'energy',
): boolean {
  if (!operating) return false;
  if (operating.mode === 'metered') return purpose === 'history' || observer.isLiveMeasuredDraw(deviceId);
  const coveredSince = observer.getDeviceDrawCoveredSince(deviceId);
  return coveredSince !== undefined && coveredSince <= sinceMs;
}

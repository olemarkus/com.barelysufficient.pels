import type { ChargingAccessStatus, ChargingCurrentRead } from '../../../contracts/src/chargingControl.ts';
import { chargingRecommendations } from './chargingRecommendations.ts';
import { loadChargingBreaksFacts, readChargingBreaksStatus } from './chargingBreaksRecommendation.ts';
import { isReportBackCardForUnroutedCharger, loadChargingSetup } from './chargingSetupFacts.ts';
import type { SettingsUiDeviceDetailItem } from './deviceUtils.ts';
import { resolveRefusedHomeyApiKeyRecommendations } from './homeyApiKeyRecommendation.ts';
import { resolveAutomaticChargingControlRecommendations, type SetupRecommendation } from './recommendationsModel.ts';
import { resolveManagedState, state } from './state.ts';

let currentChargingRecommendations: SetupRecommendation[] = [];
let currentChargingRead: { devices: ChargingCurrentRead[]; access: ChargingAccessStatus } | null = null;
let chargingReadGeneration = 0;
let chargingReadAt = 0;
let chargingStatus: 'loading' | 'resolved' | 'unavailable' = 'loading';
// A managed battery on the Homey API key needs the same read for the key's state.
const keyBatteries = (): SettingsUiDeviceDetailItem[] => state.latestDevices.filter((device) => (
  device.batteryUsesHomeyApiKey && resolveManagedState(device.id)
));
const needsChargingRead = (): boolean => state.latestDevices.some((device) => (
  device.isEvCharger && state.managedMap[device.id] === true
)) || keyBatteries().length > 0;
export async function loadChargingRecommendations(onChange: () => void, force = false): Promise<void> {
  if (!needsChargingRead()) return;
  if (!force && Date.now() - chargingReadAt < 30_000) return;
  chargingReadAt = Date.now();
  const generation = ++chargingReadGeneration;
  try {
    // The charging-breaks card is a charger card too: its prices and Smart task chargers load beside.
    const [{ devices, access }] = await Promise.all([loadChargingSetup(), loadChargingBreaksFacts()]);
    if (generation !== chargingReadGeneration) return;
    chargingStatus = 'resolved';
    currentChargingRead = { devices, access };
    currentChargingRecommendations = chargingRecommendations(devices, access);
    onChange();
  } catch {
    // Keep the failed check visible and retryable. Its old actions may now be obsolete.
    if (generation !== chargingReadGeneration) return;
    chargingReadAt = 0;
    chargingStatus = 'unavailable';
    onChange();
  }
}

export const chargingRecommendationStatus = (): 'loading' | 'resolved' | 'unavailable' => {
  if (!needsChargingRead()) return 'resolved';
  if (chargingStatus !== 'resolved') return chargingStatus;
  // The charging-breaks card is only a managed charger's, and only on 15-minute prices (inside the status).
  return state.latestDevices.some((device) => device.isEvCharger && state.managedMap[device.id] === true)
    ? readChargingBreaksStatus() : 'resolved';
};

export const currentChargingAdvice = (managed: readonly SettingsUiDeviceDetailItem[]): SetupRecommendation[] => {
  const verified = chargingStatus === 'resolved' ? currentChargingRecommendations : [];
  const advisedChargerIds = new Set(managed.flatMap((device) => (
    device.automaticPowerControl?.mode === 'automatic' ? [] : [device.id]
  )));
  const keyWarning = chargingStatus === 'resolved' && currentChargingRead !== null
    ? resolveRefusedHomeyApiKeyRecommendations(
      currentChargingRead.access,
      currentChargingRead.devices.filter(({ deviceId }) => advisedChargerIds.has(deviceId)),
      keyBatteries(),
    )
    : [];
  const automaticRecommendations = state.devicePowerControlModesLoaded
    ? resolveAutomaticChargingControlRecommendations(managed, state.devicePowerControlModes)
    : [];
  const automaticReviewDeviceIds = new Set(automaticRecommendations.flatMap(({ target }) => (
    target.kind === 'device-control-model' ? [target.deviceId] : []
  )));
  return [
    ...keyWarning,
    ...verified.filter(({ id, target }) => target.kind === 'device'
      && managed.some((device) => device.id === target.deviceId
        && device.automaticPowerControl?.mode !== 'automatic')
      // Manual still owns real Flow conflicts; only onboarding competes with
      // the recommendation to review the replacement Automatic route.
      && !(id.startsWith('charging-setup:') && automaticReviewDeviceIds.has(target.deviceId))),
    ...automaticRecommendations,
  ];
};

/**
 * Drops the level-report card of a charger with no current route while its
 * setup card (charging setup, or the Automatic review replacing it) is shown.
 */
export const withoutUnroutedReportBack = (
  recommendations: readonly SetupRecommendation[],
  chargingAdvice: readonly SetupRecommendation[],
): SetupRecommendation[] => {
  const setupCardDeviceIds = new Set(chargingAdvice.flatMap(({ target }) => (
    'deviceId' in target ? [target.deviceId] : []
  )));
  return recommendations.filter((recommendation) => (
    !isReportBackCardForUnroutedCharger(recommendation, setupCardDeviceIds)
  ));
};

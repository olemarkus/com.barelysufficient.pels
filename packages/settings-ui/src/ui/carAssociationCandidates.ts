import type {
  SettingsUiRecommendationCar,
  SettingsUiRecommendationCarsRead,
} from '../../../contracts/src/settingsUi/carLink.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import type { SettingsUiDeviceDetailItem } from './deviceUtils.ts';
import { isEvObserved } from '../../../shared-domain/src/evObservedState.ts';
import { isEvPlugStateConnected } from '../../../shared-domain/src/evPlugState.ts';

export const isConnectedCharger = (device: SettingsUiDeviceDetailItem): boolean => (
  isEvObserved(device) && isEvPlugStateConnected(device.evChargingState)
);

/** The same confirmation control that the charger's Car section offers for a selected car. */
export function carConfirmationAction(
  charger: SettingsUiDeviceDetailItem,
  car: SettingsUiRecommendationCar,
): 'hidden' | 'car_unavailable' | 'confirm' {
  if (!charger.available || !isConnectedCharger(charger)) return 'hidden';
  if (charger.carConfirmation?.carId === car.id || charger.associatedCar?.carId === car.id) return 'hidden';
  return car.available ? 'confirm' : 'car_unavailable';
}

/**
 * How the charger's car picker and Setup name a selected car that is no longer
 * in Homey: its own name went with it, and the row exists only to be cleared.
 */
export const REMOVED_CAR_LABEL = 'Removed car';

/**
 * Whether a car has matched a charger other than this one that is still among
 * the home's chargers: such a car charges elsewhere and is not about to match
 * here, so the car picker and Setup drop their "yet". The history keeps a match
 * for 90 days, so it can name a charger since removed or replaced; a match to a
 * retired charger leaves this charger its "yet".
 */
export const hasMatchedAnotherCurrentCharger = (
  history: Extract<SettingsUiRecommendationCar['matchHistory'], { state: 'resolved' }>,
  chargerId: string,
  currentChargerIds: ReadonlySet<string>,
): boolean => history.chargerMatches.some((match) => (
  match.chargerId !== chargerId && currentChargerIds.has(match.chargerId)
));

const isChargerMatch = (value: unknown): boolean => (
  isUnknownRecord(value)
  && typeof value.chargerId === 'string'
  && typeof value.lastMatchedAtMs === 'number'
  && Number.isFinite(value.lastMatchedAtMs)
);

const isMatchHistory = (value: unknown): boolean => (
  isUnknownRecord(value)
  && (value.state === 'unavailable'
    || (value.state === 'resolved'
      && Array.isArray(value.chargerMatches)
      && value.chargerMatches.every(isChargerMatch)))
);

const isRecommendationCar = (value: unknown): value is SettingsUiRecommendationCar => (
  isUnknownRecord(value)
  && typeof value.id === 'string'
  && typeof value.name === 'string'
  && typeof value.available === 'boolean'
  && isMatchHistory(value.matchHistory)
);

/** Validate the API envelope; the backend owns car eligibility. */
export const parseCarAssociationCandidatesRead = (value: unknown): SettingsUiRecommendationCarsRead => {
  if (!isUnknownRecord(value)) return { state: 'unavailable' };
  const read = value;
  if (read.state === 'unavailable') return { state: 'unavailable' };
  if (read.state !== 'resolved' || !Array.isArray(read.cars)) return { state: 'unavailable' };
  if (!read.cars.every(isRecommendationCar)) return { state: 'unavailable' };
  return { state: 'resolved', cars: read.cars };
};

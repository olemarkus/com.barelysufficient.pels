/**
 * What the charger adapters for apps without `evcharger_charging` share: the
 * app's own boolean switch published as `evcharger_charging`, a plug state the
 * adapter derives from the vendor's readings, and a 6-32 A charging current
 * set through the app's Flow card. Each vendor's plug-state rule stays with
 * its adapter.
 */
import type { CapabilityUpdate, ChargingCurrentBinding } from './deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from './managerControl';
import type { CapabilityValue } from '../utils/types';

const MIN_CURRENT_A = 6;
const MAX_CURRENT_A = 32;
const INSTALLATION_CURRENT = 'available_installation_current';

type CapabilityReadings = Readonly<Partial<DeviceCapabilityMap>>;
type ReadingDate = CapabilityValue<unknown>['lastUpdated'];
export type DatedBoolean = { value: boolean; lastUpdated?: ReadingDate };
export type DerivedPlugState = { value: string; lastUpdated?: ReadingDate };

/** A whole-amp current the charger accepts, 6-32 A, or no reading. */
export function readChargerCurrentA(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CURRENT_A && value <= MAX_CURRENT_A
    ? value : undefined;
}

export function readBoolean(values: CapabilityReadings, capabilityId: string): DatedBoolean | undefined {
  const capability = values[capabilityId];
  return typeof capability?.value === 'boolean'
    ? { value: capability.value, lastUpdated: capability.lastUpdated } : undefined;
}

/** The newest date among the readings a derived value stands on, or none when none is dated. */
export function newestDate(readings: readonly { lastUpdated?: ReadingDate }[]): string | undefined {
  const dates = readings.flatMap((reading) => {
    const at = toCapabilityTimestampMs(reading.lastUpdated);
    return at === undefined ? [] : [at];
  });
  return dates.length === 0 ? undefined : new Date(Math.max(...dates)).toISOString();
}

/**
 * The device read with the app's switch as `evcharger_charging`, the derived
 * plug state, and the current the charger runs at as its installation current.
 */
export function withSwitchedChargerObservation(
  values: DeviceCapabilityMap,
  switchCapabilityId: string,
  plugState: DerivedPlugState | undefined,
  current: { currentA: number; lastUpdated?: ReadingDate } | undefined,
): DeviceCapabilityMap {
  const enabled = values[switchCapabilityId];
  return withInstallationCurrentReading({
    ...values,
    ...(typeof enabled?.value === 'boolean' ? { evcharger_charging: { ...enabled } } : {}),
    ...(plugState ? { evcharger_charging_state: plugState } : {}),
  }, current);
}

/** The device read with the current the charger runs at as its installation current. */
export function withInstallationCurrentReading(
  values: DeviceCapabilityMap, current: { currentA: number; lastUpdated?: ReadingDate } | undefined,
): DeviceCapabilityMap {
  return current ? {
    ...values,
    [INSTALLATION_CURRENT]: { value: current.currentA, setable: false, lastUpdated: current.lastUpdated },
  } : values;
}

/** A switch or plug report, with the switch as `evcharger_charging` and the plug state it leaves. */
export function withSwitchAndPlugReport(
  update: CapabilityUpdate, switchCapabilityId: string, plugState: DerivedPlugState | undefined,
): CapabilityUpdate[] {
  return [
    update,
    ...(update.capabilityId === switchCapabilityId && typeof update.value === 'boolean'
      ? [{ capabilityId: 'evcharger_charging', value: update.value }] : []),
    ...(plugState ? [{ capabilityId: 'evcharger_charging_state', value: plugState.value }] : []),
  ];
}

/** A current report, with the current as the installation current when the charger accepts it. */
export function withInstallationCurrentReport(
  update: CapabilityUpdate, currentA: number | undefined,
): CapabilityUpdate[] {
  return currentA === undefined ? [update] : [update, { capabilityId: INSTALLATION_CURRENT, value: currentA }];
}

/** The app's Flow card that sets the charging current, and its other cards that write the same current. */
export type ChargerCurrentCard = Pick<ChargingCurrentBinding,
  'appUri' | 'actionId' | 'currentArguments' | 'additionalFlowWrites'>;

/** The current binding of a charger whose current only its app's Flow card sets. */
export function cardOnlyCurrentBinding(deviceId: string, card: ChargerCurrentCard): ChargingCurrentBinding {
  return {
    deviceId,
    current: { kind: 'action_only' },
    ...card,
    scope: { kind: 'charger' },
    sharesInstallation: () => false,
    supportsAppAction: true,
  };
}

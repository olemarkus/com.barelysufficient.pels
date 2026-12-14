import type { DeviceStatus } from '../../packages/contracts/src/deviceStatus';
import type { SupportReportSection, SupportReportValue } from '../../packages/contracts/src/supportReport';
import type { EvCarAssociationConfig } from '../../packages/contracts/src/types';
import type { EvCarAssociationDiagnostics } from '../device/deviceEvCarAssociationSettings';
import type { HomeId } from '../home/homeConfig';
import type { HomeMembershipPort } from '../home/membership';
import type { CarLinkDiagnostics } from '../ports/carLinkDiagnostics';
import type { HomeyDeviceInventoryRead } from './homeyDeviceSupportSection';
import { present } from './supportReportProjection';

type ChargerLink = Extract<CarLinkDiagnostics, { role: 'charger' }>;
type DeviceIdentity = { id: string; name?: string };

export type CarLinkReportReads = {
  getHomeMembership(): Pick<HomeMembershipPort,
    'isOwnershipReady' | 'hasPendingOwnershipGeneration' | 'getHomeIdForDevice'>;
  getCarLinkChargerIdentities(): readonly Required<DeviceIdentity>[];
  /** `undefined` for a device that is neither a charger nor a car the probe knows. */
  getCarLinkDiagnostics(deviceId: string, capturedAtMs: number): CarLinkDiagnostics | undefined;
  readEvCarAssociationDiagnostics(): EvCarAssociationDiagnostics;
};

const TITLE = 'Car settings and links';
/** Project the status the probe owns, using the report's single capture time for age. */
export function reportChargerCarLink(link: ChargerLink, capturedAtMs: number): Record<string, SupportReportValue> {
  const { linkState, identificationState } = link;
  return {
    state: linkState.state,
    ...present('sinceMs', linkState.sinceMs),
    ...present('sessionSinceMs', linkState.sessionSinceMs),
    ...present('ageMs', linkState.sinceMs === undefined ? undefined : Math.max(0, capturedAtMs - linkState.sinceMs)),
    ...present('carId', linkState.carId),
    ...present('carName', linkState.carName),
    ...present('confirmationOrigin', linkState.confirmationOrigin),
    ...present('linkOutsideSelection', link.linkOutsideSelection),
    identificationState,
    ...present('identificationSinceMs', link.identificationSinceMs),
  };
}

function readChargerLink(host: CarLinkReportReads, chargerId: string, capturedAtMs: number) {
  try {
    const link = host.getCarLinkDiagnostics(chargerId, capturedAtMs);
    return link?.role === 'charger' ? { state: 'read' as const, link } : { state: 'not_tracked' as const };
  } catch {
    return { state: 'unavailable' as const };
  }
}

function readSettings(host: CarLinkReportReads): EvCarAssociationDiagnostics | undefined {
  try {
    return host.readEvCarAssociationDiagnostics();
  } catch {
    return undefined;
  }
}

function configFor(associations: EvCarAssociationDiagnostics['held'], id: string): EvCarAssociationConfig | undefined {
  return Object.hasOwn(associations, id) ? associations[id] : undefined;
}

function reportSelection(
  config: EvCarAssociationConfig | undefined, carIdentity: (id: string) => DeviceIdentity,
): SupportReportValue {
  return {
    selectedCars: config?.carIds.map(carIdentity) ?? [],
    ...present('assumedCarId', config?.assumedCarId),
    ...(config?.carIds.length ? { confirmAtEveryPlugIn: config.assumedCarId !== undefined } : {}),
  };
}

function reportChargerSettings(
  chargerId: string, settings: EvCarAssociationDiagnostics, carIdentity: (id: string) => DeviceIdentity,
): SupportReportValue {
  const held = configFor(settings.held, chargerId);
  const { saved } = settings;
  const activeSelection = reportSelection(held, carIdentity);
  if (saved.state === 'unreadable') return { savedState: saved.state, activeSelection };
  const current = saved.state === 'read' ? configFor(saved.associations, chargerId) : undefined;
  const rejected = saved.state === 'read' ? saved.rejected.filter((entry) => entry.chargerId === chargerId) : [];
  const differs = held?.assumedCarId !== current?.assumedCarId
    || (held?.carIds.length ?? 0) !== (current?.carIds.length ?? 0)
    || held?.carIds.some((carId) => !current?.carIds.includes(carId)) === true;
  return {
    savedState: saved.state, activeSelection,
    ...(differs ? { savedSelection: reportSelection(current, carIdentity) } : {}),
    ...(rejected.length ? { rejected: rejected.map((entry) => ({ ...entry })) } : {}),
  };
}

function recordedChargerIds({ held, saved }: EvCarAssociationDiagnostics): string[] {
  return [
    ...Object.keys(held),
    ...(saved.state === 'read' ? [
      ...Object.keys(saved.associations), ...saved.rejected.map(({ chargerId }) => chargerId),
    ] : []),
  ];
}

function readSnapshotChargers(host: CarLinkReportReads): readonly DeviceIdentity[] {
  try { return host.getCarLinkChargerIdentities(); } catch { return []; }
}

/**
 * Scope the charger inventory by the report home before joining the matcher's
 * selections. A selected car is relevant even when it has left the inventory.
 */
export function reportHomeCarLinks(
  host: CarLinkReportReads,
  homeId: HomeId,
  inventory: HomeyDeviceInventoryRead,
  capturedAtMs: number,
  cardReasonFor: (chargerId: string) => DeviceStatus['reason'] | undefined,
): SupportReportSection {
  const membership = host.getHomeMembership();
  if (!membership.isOwnershipReady() || membership.hasPendingOwnershipGeneration()) {
    return { title: TITLE, values: { homeMembership: 'unavailable' } };
  }
  const inHome = (id: string) => membership.getHomeIdForDevice(id) === homeId;
  const identities = inventory.state === 'available' ? inventory.identities : undefined;
  const devices = identities ? [...identities] : [];
  const settings = readSettings(host);
  const knownChargers = [
    ...readSnapshotChargers(host),
    ...devices.flatMap(([id, device]) => device.isCharger ? [{ id, name: device.name }] : []),
  ];
  const chargerNames = new Map(knownChargers.map(({ id, name }) => [id, name]));
  const chargers = [...new Set([...chargerNames.keys(), ...(settings ? recordedChargerIds(settings) : [])])]
    .filter(inHome).map((id) => ({ id, read: readChargerLink(host, id, capturedAtMs) }));
  const probeCarNames = new Map(chargers.flatMap(({ read }) => read.state === 'read'
    ? read.link.cars.flatMap((car) => 'carName' in car ? [[car.carId, car.carName] as const] : []) : []));
  const carIdentity = (id: string): DeviceIdentity => {
    const name = identities?.get(id)?.name ?? probeCarNames.get(id);
    return { id, ...(name === undefined ? {} : { name }) };
  };
  const carIds = [...new Set([
    ...devices.flatMap(([id, device]) => device.isCar && inHome(id) ? [id] : []),
    ...chargers.flatMap(({ id }) => settings ? configFor(settings.held, id)?.carIds ?? [] : []),
  ])];
  return {
    title: TITLE,
    values: {
      inventory: inventory.state,
      savedSettings: settings?.saved.state ?? 'unreadable',
      chargers: chargers.map(({ id, read }) => {
        const cardReason = cardReasonFor(id);
        return {
          id, ...present('name', chargerNames.get(id)), listed: chargerNames.has(id),
          settings: settings ? reportChargerSettings(id, settings, carIdentity) : { savedState: 'unreadable' },
          link: read.state === 'read' ? reportChargerCarLink(read.link, capturedAtMs) : { state: read.state },
          ...(cardReason ? {
            cardReason: { text: cardReason.text, offersCarConfirmation: cardReason.offersCarConfirmation === true },
          } : {}),
        };
      }),
      cars: carIds.map((id) => ({
        ...carIdentity(id),
        ...(settings ? {
          selectedOn: chargers.flatMap((charger) => configFor(settings.held, charger.id)?.carIds.includes(id)
            ? [{ id: charger.id, ...present('name', chargerNames.get(charger.id)) }] : []),
        } : {}),
      })),
    },
  };
}

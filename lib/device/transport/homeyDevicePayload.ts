import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import type { HomeyDeviceLike } from '../../utils/types';

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const recordOrNull = (value: unknown): Record<string, unknown> | null => (isUnknownRecord(value) ? value : null);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isStringList = (value: unknown): value is string[] => (
  Array.isArray(value) && value.every((entry) => typeof entry === 'string')
);
function readFlags(payload: Record<string, unknown>): Pick<HomeyDeviceLike, 'flags'> {
  if (!Object.hasOwn(payload, 'flags')) return {};
  return { flags: isStringList(payload.flags) ? payload.flags : [] };
}
const resolveOwnerUri = (payload: Record<string, unknown>): unknown => (
  isNonEmptyString(payload.ownerUri) ? payload.ownerUri : payload.driverUri
);

function resolveSettings(raw: unknown): Pick<HomeyDeviceLike, 'settings' | 'settingsUnavailable'> {
  return isUnknownRecord(raw) ? { settings: raw } : { settings: {}, settingsUnavailable: true };
}

/** The field that made a device payload unusable; `record` when the payload is not an object. */
export type RejectedHomeyDeviceField =
  | 'record' | 'id' | 'name' | 'class' | 'driverId' | 'ownerUri' | 'available' | 'capabilities' | 'capabilitiesObj';

export type HomeyDevicePayloadRead =
  | { readonly kind: 'device'; readonly device: HomeyDeviceLike }
  | { readonly kind: 'rejected'; readonly field: RejectedHomeyDeviceField };

const rejected = (field: RejectedHomeyDeviceField): HomeyDevicePayloadRead => ({ kind: 'rejected', field });

/**
 * The boundary for a device read from Homey. Homey's payload has two shapes:
 * `ownerUri` with a qualified `driverId`, and an older one with only `driverUri`
 * (the same value under its old name) and a local `driverId`. Both leave here as
 * the first, so no consumer sees the difference.
 *
 * A device is dropped only when PELS cannot tell what it is or read its
 * capabilities, and the read names the first field that failed. Other fields
 * are descriptive: one that is missing or malformed resolves to its empty form
 * and leaves the device usable.
 */
export function readHomeyDevicePayload(value: unknown): HomeyDevicePayloadRead {
  if (!isUnknownRecord(value)) return rejected('record');
  const { id, name, class: deviceClass, driverId, available, capabilities, capabilitiesObj } = value;
  const ownerUri = resolveOwnerUri(value);
  if (typeof id !== 'string') return rejected('id');
  if (typeof name !== 'string') return rejected('name');
  if (typeof deviceClass !== 'string') return rejected('class');
  if (!isNonEmptyString(driverId)) return rejected('driverId');
  if (!isNonEmptyString(ownerUri)) return rejected('ownerUri');
  if (typeof available !== 'boolean') return rejected('available');
  if (!isStringList(capabilities)) return rejected('capabilities');
  if (!isUnknownRecord(capabilitiesObj)) return rejected('capabilitiesObj');
  const {
    genericSetupEnabled: _genericSetupEnabled, selectedBinarySwitch: _selectedBinarySwitch,
    settingsUnavailable: _settingsUnavailable, ...payload
  } = value;
  return { kind: 'device', device: {
    ...payload,
    id,
    name,
    class: deviceClass,
    ownerUri,
    driverId: driverId.includes(':') ? driverId : `${ownerUri}:${driverId}`,
    available,
    ...readFlags(value),
    capabilities,
    capabilitiesObj: capabilitiesObj as HomeyDeviceLike['capabilitiesObj'],
    data: recordOrNull(value.data) ?? {},
    ...resolveSettings(value.settings),
    energy: recordOrNull(value.energy),
    energyObj: recordOrNull(value.energyObj),
    virtualClass: stringOrNull(value.virtualClass),
    unavailableMessage: stringOrNull(value.unavailableMessage),
    ready: typeof value.ready === 'boolean' ? value.ready : null,
    zone: stringOrNull(value.zone) ?? '',
  } };
}

/** {@link readHomeyDevicePayload} for readers that only need the device: `null` when it was dropped. */
export function parseHomeyDevicePayload(value: unknown): HomeyDeviceLike | null {
  const read = readHomeyDevicePayload(value);
  return read.kind === 'device' ? read.device : null;
}

/** Keep control and discovery fields for transport. Independent diagnostic reads keep the full payload. */
export function compactDeviceForTransport(device: HomeyDeviceLike): HomeyDeviceLike {
  const { insights: _insights, ui: _ui, iconObj: _iconObj, ...transport } = device as (
    HomeyDeviceLike & Partial<Record<'insights' | 'ui' | 'iconObj', unknown>>
  );
  return transport;
}

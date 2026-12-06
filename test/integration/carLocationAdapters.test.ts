import Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance, setMockGeolocation } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { createEmptyEvCarLinkSnapshot } from '../../lib/device/evCarLinkSnapshot';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const READ_AT = '2026-12-01T18:00:00.000Z';
const CHARGER_ID = 'easee-1';
const CAR_ID = 'car-1';
const HOME = { latitude: 59.91, longitude: 10.75 };

const charger = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: CHARGER_ID, name: 'Elbillader', class: 'evcharger',
  driverId: 'homey:app:no.easee:charger', ownerUri: 'homey:app:no.easee',
  capabilities: ['onoff', 'target_charger_current', 'measure_power', 'evcharger_charging', 'evcharger_charging_state'],
  capabilitiesObj: {
    onoff: { value: true, setable: true, lastUpdated: READ_AT },
    target_charger_current: { value: 16, setable: true, min: 0, max: 32, lastUpdated: READ_AT },
    measure_power: { value: 3_600, lastUpdated: READ_AT },
    evcharger_charging: { value: true, setable: true, lastUpdated: READ_AT },
    evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
  },
  available: true, ready: true,
});

/** A car read through its own app, with the location capabilities that app publishes. */
const car = (driverId: string, location: Record<string, unknown>): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: CAR_ID, name: 'Car', class: 'car', driverId, ownerUri: driverId.split(':').slice(0, 2).join(':'),
  capabilities: ['ev_charging_state', 'measure_battery', ...Object.keys(location)],
  capabilitiesObj: {
    ev_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
    measure_battery: { value: 64, lastUpdated: READ_AT },
    ...Object.fromEntries(Object.entries(location).map(([id, value]) => [id, { value, lastUpdated: READ_AT }])),
  },
  available: true, ready: true,
});

/** A transport resuming a session that links the car to the charger. */
const startTransport = async (carDevice: HomeyDeviceLike) => {
  let history: EvCarLinkSnapshot = { ...createEmptyEvCarLinkSnapshot(), sessions: {
    [CHARGER_ID]: { carId: CAR_ID, sinceMs: Date.now() - 60_000 },
  } };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { getEvCarAssociationCarIds: () => [CAR_ID] },
  }, undefined, { evCarLinkSnapshotAccess: {
    isHistoryResolved: () => true, get: () => history, set: (next) => { history = next; },
  } });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [charger(), carDevice]);
  return transport;
};

describe('car location from the car apps', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setMockGeolocation(HOME.latitude, HOME.longitude);
  });

  it('reads a Polestar at-home flag, and keeps the link when it reports the car away', async () => {
    const transport = await startTransport(car('homey:app:com.Coderax.Polestar:vehicle', {
      measure_polestarAtHome: true,
    }));
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
    await emitCapability(CAR_ID, 'measure_polestarAtHome', false);
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
  });

  it('reads Volvo coordinates against the hub location', async () => {
    setMockGeolocation(HOME.latitude, HOME.longitude);
    const transport = await startTransport(car('homey:app:com.volvocars:cvehicle', {
      location_latitude: HOME.latitude, location_longitude: HOME.longitude,
    }));
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
    await emitCapability(CAR_ID, 'location_latitude', 'not a latitude');
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
    await emitCapability(CAR_ID, 'location_latitude', HOME.latitude + 0.05);
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
  });

  it('withholds an out-of-range coordinate without dropping the car', async () => {
    setMockGeolocation(HOME.latitude, HOME.longitude);
    const transport = await startTransport(car('homey:app:be.functor.skoda:car', {
      vehicle_latitude: 123, vehicle_longitude: HOME.longitude,
    }));
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID, socPct: 64 });
  });
});

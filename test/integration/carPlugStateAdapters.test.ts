import Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance, setMockGeolocation } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { createEmptyEvCarLinkSnapshot } from '../../lib/device/evCarLinkSnapshot';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { CapabilityValue, HomeyDeviceLike, Logger } from '../../lib/utils/types';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const READ_AT = '2026-12-01T18:00:00.000Z';
const LATER_READ_AT = '2026-12-01T18:05:00.000Z';
const CHARGER_ID = 'easee-1';
const CAR_ID = 'car-1';
const HOME = { latitude: 59.91, longitude: 10.75 };

const NISSAN = {
  label: 'MyNissan', driverId: 'homey:app:eu.nissanconnect:ev', class: 'sensor',
  plugged: 'car_plugged', charging: 'car_charging',
} as const;
const MERCEDES = {
  label: 'Mercedes-Benz', driverId: 'homey:app:com.mercedes.mbapi:mercedes-vehicle', class: 'other',
  plugged: 'onoff_connector', charging: 'onoff_charging',
} as const;
type CarApp = typeof NISSAN | typeof MERCEDES;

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

type Reading = CapabilityValue<unknown>;

/** A car as its app publishes it: its own class, battery level, the two plug booleans and any other readings. */
const car = (
  app: CarApp, plugged: Reading | null, charging: Reading | null, others: Record<string, Reading> = {},
): HomeyDeviceLike => {
  const readings: Record<string, Reading> = {
    measure_battery: { value: 64, lastUpdated: READ_AT },
    ...(plugged ? { [app.plugged]: { setable: false, lastUpdated: READ_AT, ...plugged } } : {}),
    ...(charging ? { [app.charging]: { setable: false, lastUpdated: READ_AT, ...charging } } : {}),
    ...others,
  };
  return { ...HOMEY_DEVICE_FIELDS,
    id: CAR_ID, name: 'Car', class: app.class, driverId: app.driverId,
    ownerUri: app.driverId.split(':').slice(0, 3).join(':'),
    capabilities: Object.keys(readings),
    capabilitiesObj: Object.fromEntries(Object.entries(readings).map(([id, entry]) => [id, { id, ...entry }])),
    available: true, ready: true,
  };
};

/** A transport that resumes a session linking the car to the charger. */
const startTransport = async (carDevice: HomeyDeviceLike) => {
  let history: EvCarLinkSnapshot = { ...createEmptyEvCarLinkSnapshot(), sessions: {
    [CHARGER_ID]: { carId: CAR_ID, sinceMs: Date.now() - 60_000 },
  } };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { getEvCarAssociationCarIds: () => [CAR_ID] },
  }, undefined, { evCarLinkSnapshotAccess: {
    get: () => history, set: (next) => { history = next; },
  } });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [charger(), carDevice]);
  return transport;
};

type Transport = Awaited<ReturnType<typeof startTransport>>;

/** The car as the charger's car link reads it. */
const carStatus = (transport: Transport) => {
  const diagnostics = transport.getCarLinkDiagnostics(CHARGER_ID, Date.now());
  return diagnostics?.role === 'charger' ? diagnostics.cars.find(({ carId }) => carId === CAR_ID) : undefined;
};
const plugState = (transport: Transport) => {
  const status = carStatus(transport);
  return status?.availability === 'observed' ? status.state : undefined;
};

describe.each([NISSAN, MERCEDES])('a car read through $label', (app) => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is offered as a car for the charger, with the plug state its two readings say', async () => {
    const transport = await startTransport(car(app, { value: true }, { value: true }));
    expect(transport.readCarAssociationCandidates()).toMatchObject({
      state: 'resolved', cars: [{ id: CAR_ID, name: 'Car', available: true }],
    });
    expect(plugState(transport)).toBe('plugged_in_charging');
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID, socPct: 64 });
  });

  it.each([
    [{ value: false }, { value: false }, 'plugged_out'],
    [{ value: true }, { value: false }, 'plugged_in'],
    [{ value: false }, { value: true }, 'plugged_in_charging'],
    [{ value: true }, { value: null }, 'plugged_in'],
    [{ value: false }, { value: null }, 'plugged_out'],
  ] as const)('reads plugged %o and charging %o as %s', async (plugged, charging, expected) => {
    const transport = await startTransport(car(app, plugged, charging));
    expect(plugState(transport)).toBe(expected);
  });

  it('dates the plug state by the newest reading it rests on', async () => {
    const transport = await startTransport(car(app, { value: true }, { value: false, lastUpdated: LATER_READ_AT }));
    expect(carStatus(transport)).toMatchObject({ state: 'plugged_in', stateReportedAtMs: Date.parse(LATER_READ_AT) });
  });

  it.each([
    ['an unreported plug', { value: null }, { value: false }],
    ['a plug that is not a boolean', { value: 'yes' }, { value: null }],
    ['an undated plug', { value: false, lastUpdated: null }, { value: false }],
  ] as const)('reads no plug state from %s until a full read reports one', async (_case, plugged, charging) => {
    const transport = await startTransport(car(app, plugged, charging));
    expect(plugState(transport)).toBeUndefined();
    expect(transport.readCarAssociationCandidates()).toMatchObject({ state: 'resolved', cars: [] });

    await seedTransportDevices(transport, [charger(), car(app, { value: true }, { value: false })]);
    expect(plugState(transport)).toBe('plugged_in');
    expect(transport.readCarAssociationCandidates()).toMatchObject({ state: 'resolved', cars: [{ id: CAR_ID }] });
  });

  it.each([
    ['charging, then plugged', [[app.charging, true, 'plugged_in_charging'], [app.plugged, true, 'plugged_in_charging']]],
    ['plugged, then charging', [[app.plugged, true, 'plugged_in'], [app.charging, true, 'plugged_in_charging']]],
  ] as const)('follows a plug-in reported %s', async (_order, reports) => {
    const transport = await startTransport(car(app, { value: false }, { value: false }));
    expect(plugState(transport)).toBe('plugged_out');
    for (const [capabilityId, value, expected] of reports) {
      await emitCapability(CAR_ID, capabilityId, value);
      expect(plugState(transport)).toBe(expected);
    }
  });

  it.each([
    ['charging, then plugged', [[app.charging, false, 'plugged_in'], [app.plugged, false, 'plugged_out']]],
    ['plugged, then charging', [[app.plugged, false, 'plugged_out'], [app.charging, false, 'plugged_out']]],
  ] as const)('follows an unplug reported %s', async (_order, reports) => {
    const transport = await startTransport(car(app, { value: true }, { value: true }));
    for (const [capabilityId, value, expected] of reports) {
      await emitCapability(CAR_ID, capabilityId, value);
      expect(plugState(transport)).toBe(expected);
    }
    expect(transport.getAssociatedCar(CHARGER_ID)).toBeUndefined();
  });

  it('keeps the accepted plug state on a report that is not a boolean', async () => {
    const transport = await startTransport(car(app, { value: true }, { value: true }));
    await emitCapability(CAR_ID, app.plugged, null);
    await emitCapability(CAR_ID, app.charging, 'yes');
    expect(plugState(transport)).toBe('plugged_in_charging');
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
  });
});

describe('a Mercedes-Benz that is not an electric car', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const petrol = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
    id: CAR_ID, name: 'Car', class: 'other', driverId: MERCEDES.driverId, ownerUri: 'homey:app:com.mercedes.mbapi',
    capabilities: ['measure_latitude', 'measure_longitude'],
    capabilitiesObj: {
      measure_latitude: { id: 'measure_latitude', value: HOME.latitude, lastUpdated: READ_AT },
      measure_longitude: { id: 'measure_longitude', value: HOME.longitude, lastUpdated: READ_AT },
    },
    available: true, ready: true,
  });

  it('is not offered as a car when its app publishes it as a car either', async () => {
    const transport = await startTransport({ ...petrol(), class: 'car' });
    expect(transport.readCarAssociationCandidates()).toMatchObject({ state: 'resolved', cars: [] });
  });

  it('is not offered as a car and keeps its class', async () => {
    const device = petrol();
    const adapter = getDeviceAdapter(device);
    expect(adapter.projectRead(device)).toEqual([device]);
    expect(adapter.identity(device).class).toBe('other');
    const transport = await startTransport(device);
    expect(transport.readCarAssociationCandidates()).toMatchObject({ state: 'resolved', cars: [] });
  });
});

describe('a Mercedes-Benz that reports the standard plug state itself', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const reportingCar = (): HomeyDeviceLike => {
    const device = car(MERCEDES, { value: true }, { value: false });
    return { ...device, class: 'car',
      capabilities: [...device.capabilities, 'ev_charging_state'],
      capabilitiesObj: { ...device.capabilitiesObj,
        ev_charging_state: { id: 'ev_charging_state', value: 'plugged_in_paused', lastUpdated: READ_AT },
      },
    };
  };

  it('reads the plug state as its app reports it, not from the two readings', async () => {
    const device = reportingCar();
    expect(getDeviceAdapter(device).projectRead(device)[0]?.capabilities
      .filter((id) => id === 'ev_charging_state')).toHaveLength(1);
    const transport = await startTransport(device);
    expect(transport.readCarAssociationCandidates()).toMatchObject({ state: 'resolved', cars: [{ id: CAR_ID }] });
    expect(plugState(transport)).toBe('plugged_in_paused');

    await emitCapability(CAR_ID, 'onoff_charging', true);
    await emitCapability(CAR_ID, 'onoff_connector', false);
    expect(plugState(transport)).toBe('plugged_in_paused');
    await emitCapability(CAR_ID, 'ev_charging_state', 'plugged_in_charging');
    expect(plugState(transport)).toBe('plugged_in_charging');
  });
});

describe('car location from MyNissan and Mercedes-Benz', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setMockGeolocation(HOME.latitude, HOME.longitude);
  });

  /** A transport with no car history and the charger plugged in: only location can link the car. */
  const startWithoutHistory = async (carDevice: HomeyDeviceLike) => {
    let history: EvCarLinkSnapshot = createEmptyEvCarLinkSnapshot();
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
      settings: { getEvCarAssociationCarIds: () => [CAR_ID] },
    }, undefined, { evCarLinkSnapshotAccess: {
      get: () => history, set: (next) => { history = next; },
    } });
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [charger(), carDevice]);
    return transport;
  };
  const linkState = (transport: Transport) => {
    const diagnostics = transport.getCarLinkDiagnostics(CHARGER_ID, Date.now());
    return diagnostics?.role === 'charger' ? diagnostics.linkState : undefined;
  };

  const AT_HOME = {
    MyNissan: { car_at_home: { value: true, lastUpdated: READ_AT } },
    'Mercedes-Benz': {
      measure_latitude: { value: HOME.latitude, lastUpdated: READ_AT },
      measure_longitude: { value: HOME.longitude, lastUpdated: READ_AT },
    },
  } satisfies Record<CarApp['label'], Record<string, Reading>>;
  const AWAY = {
    MyNissan: { car_at_home: { value: false, lastUpdated: READ_AT } },
    'Mercedes-Benz': {
      measure_latitude: { value: HOME.latitude + 0.05, lastUpdated: READ_AT },
      measure_longitude: { value: HOME.longitude, lastUpdated: READ_AT },
    },
  } satisfies Record<CarApp['label'], Record<string, Reading>>;
  const REPORTED_HOME = { MyNissan: ['car_at_home', true], 'Mercedes-Benz': ['measure_latitude', HOME.latitude] } as const;

  it.each([NISSAN, MERCEDES])('links the one plugged-in $label car at home to the charger', async (app) => {
    setMockGeolocation(HOME.latitude, HOME.longitude);
    const transport = await startWithoutHistory(car(app, { value: true }, { value: true }, AT_HOME[app.label]));
    expect(linkState(transport)).toMatchObject({ state: 'location', carId: CAR_ID });
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID, socPct: 64 });
  });

  it.each([NISSAN, MERCEDES])('links a $label car away from home once it reports home', async (app) => {
    setMockGeolocation(HOME.latitude, HOME.longitude);
    const transport = await startWithoutHistory(car(app, { value: true }, { value: true }, AWAY[app.label]));
    expect(linkState(transport)).toMatchObject({ state: 'none' });
    expect(transport.getAssociatedCar(CHARGER_ID)).toBeUndefined();

    const [capabilityId, value] = REPORTED_HOME[app.label];
    await emitCapability(CAR_ID, capabilityId, value);
    expect(linkState(transport)).toMatchObject({ state: 'location', carId: CAR_ID });
  });

  it('keeps a Mercedes-Benz link when its app reports a position that is no latitude', async () => {
    setMockGeolocation(HOME.latitude, HOME.longitude);
    const transport = await startTransport(car(MERCEDES, { value: true }, { value: true }, AT_HOME['Mercedes-Benz']));
    await emitCapability(CAR_ID, 'measure_latitude', 'not a latitude');
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
  });
});

import Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { createEmptyEvCarLinkSnapshot } from '../../lib/device/evCarLinkSnapshot';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const READ_AT = '2026-11-28T18:00:00.000Z';
const CHARGER_ID = 'easee-1';
const CAR_ID = 'tessie-car';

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

// A Tesla through Tessie: its plug state is `charging_status`, with Tesla's charging states.
const tessieCar = (status: string): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: CAR_ID, name: 'Tesla', class: 'car',
  driverId: 'homey:app:com.adamnoren.tessie:car', ownerUri: 'homey:app:com.adamnoren.tessie',
  capabilities: ['measure_battery', 'charging_status', 'charging_amps'],
  capabilitiesObj: {
    measure_battery: { value: 64, lastUpdated: READ_AT },
    charging_status: { value: status, lastUpdated: READ_AT },
    charging_amps: { value: 16, setable: true, lastUpdated: READ_AT },
  },
  available: true, ready: true,
});

const startTransport = async (car: HomeyDeviceLike) => {
  let history: EvCarLinkSnapshot = { ...createEmptyEvCarLinkSnapshot(), sessions: {
    [CHARGER_ID]: { carId: CAR_ID, sinceMs: Date.now() - 60_000 },
  } };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { getEvCarAssociationCarIds: () => [CAR_ID] },
  }, undefined, { evCarLinkSnapshotAccess: {
    isHistoryResolved: () => true, get: () => history, set: (next) => { history = next; },
  } });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [charger(), car]);
  return transport;
};

describe('a Tesla read through Tessie', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is offered as a car for the charger', async () => {
    const transport = await startTransport(tessieCar('Charging'));
    expect(transport.readCarAssociationCandidates()).toMatchObject({
      state: 'resolved', cars: [{ id: CAR_ID, name: 'Tesla', available: true }],
    });
  });

  it('gives the charger its battery level while it charges there', async () => {
    const transport = await startTransport(tessieCar('Charging'));
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID, socPct: 64 });
    await emitCapability(CAR_ID, 'measure_battery', 65);
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID, socPct: 65 });
  });

  it('ends the pairing when Tessie reports the car disconnected', async () => {
    const transport = await startTransport(tessieCar('Charging'));
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
    await emitCapability(CAR_ID, 'charging_status', 'Disconnected');
    expect(transport.getAssociatedCar(CHARGER_ID)).toBeUndefined();
  });

  it('keeps the pairing on a state that says nothing about the plug', async () => {
    const transport = await startTransport(tessieCar('Charging'));
    await emitCapability(CAR_ID, 'charging_status', 'NoPower');
    expect(transport.getAssociatedCar(CHARGER_ID)).toMatchObject({ carId: CAR_ID });
  });
});

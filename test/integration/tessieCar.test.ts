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
  capabilities: ['measure_battery', 'charging_status', 'charging_amps', 'charge_limit'],
  capabilitiesObj: {
    measure_battery: { value: 64, lastUpdated: READ_AT },
    charging_status: { value: status, lastUpdated: READ_AT },
    charging_amps: { value: 16, setable: true, lastUpdated: READ_AT },
    charge_limit: { value: 0.8, lastUpdated: READ_AT },
  },
  available: true, ready: true,
});

const startTransport = async (car: HomeyDeviceLike) => {
  let history: EvCarLinkSnapshot = { ...createEmptyEvCarLinkSnapshot(), sessions: {
    [CHARGER_ID]: { carId: CAR_ID, sinceMs: Date.now() - 60_000 },
  }, cars: { [CAR_ID]: { stopSocPct: [70, 70], lastObservedAtMs: Date.now() } } };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { getEvCarAssociationCarIds: () => [CAR_ID] },
  }, undefined, { evCarLinkSnapshotAccess: {
    get: () => history, set: (next) => { history = next; },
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

  it('keeps Tessie in the car picker when a full refresh reports NoPower', async () => {
    const transport = await startTransport(tessieCar('Charging'));
    const candidate = { state: 'resolved', cars: [{ id: CAR_ID, name: 'Tesla' }] };
    expect(transport.readCarAssociationCandidates()).toMatchObject(candidate);

    await seedTransportDevices(transport, [charger(), tessieCar('NoPower')]);
    expect(transport.readCarAssociationCandidates()).toMatchObject(candidate);

    await emitCapability(CAR_ID, 'charging_status', 'Charging');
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


  it('publishes configured-limit changes without a new SoC reading and keeps the newest accepted limit', async () => {
    const car = tessieCar('Charging');
    const transport = await startTransport(car);
    const readLevel = () => transport.getSnapshotByDeviceId(CHARGER_ID)?.stateOfCharge?.level;
    expect(readLevel()).toMatchObject({ percent: 64, carChargeLimitPercent: 80 });
    const observedAtMs = Date.parse(READ_AT);
    await emitCapability(CAR_ID, 'charge_limit', 1);
    expect(readLevel()).toMatchObject({ percent: 64, observedAtMs, carChargeLimitPercent: 100 });

    await emitCapability(CAR_ID, 'charge_limit', 80);
    await seedTransportDevices(transport, [charger(), car]);
    expect(readLevel()).toMatchObject({ percent: 64, observedAtMs, carChargeLimitPercent: 100 });
  });

  it('lends no limit when the configured one is undated, never the inferred stops', async () => {
    const car = tessieCar('Charging');
    const transport = await startTransport({
      ...car, capabilitiesObj: { ...car.capabilitiesObj, charge_limit: { value: 0.8 } },
    });
    const level = transport.getSnapshotByDeviceId(CHARGER_ID)?.stateOfCharge?.level;
    expect(level).toMatchObject({ percent: 64 });
    expect(level).not.toHaveProperty('carChargeLimitPercent');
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

describe('configured charge limit on a linked car', () => {
  test.each([
    ['com.Coderax.Polestar:vehicle', 'target_polestarChargeLimit', 80, 100],
    ['com.hyundai:car', 'charge_target_slow', '80', '100'],
    ['com.kia:car', 'charge_target_slow', '80', '100'],
    ['be.functor.skoda:car', 'target_soc', 80, 100],
  ])('%s reports the configured AC limit', async (driver, capabilityId, initial, next) => {
    const transport = await startTransport({
      ...HOMEY_DEVICE_FIELDS,
      id: CAR_ID,
      name: 'Car',
      class: 'vehicle',
      driverId: `homey:app:${driver}`,
      capabilities: ['measure_battery', 'ev_charging_state', capabilityId],
      capabilitiesObj: {
        measure_battery: { value: 64, lastUpdated: READ_AT },
        ev_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
        [capabilityId]: { value: initial, lastUpdated: READ_AT },
      },
      available: true,
      ready: true,
    });
    const readLevel = () => transport.getSnapshotByDeviceId(CHARGER_ID)?.stateOfCharge?.level;
    expect(readLevel()).toMatchObject({ carChargeLimitPercent: 80 });

    await emitCapability(CAR_ID, 'charge_target_fast', '90');
    expect(readLevel()).toMatchObject({ carChargeLimitPercent: 80 });
    await emitCapability(CAR_ID, capabilityId, next);
    expect(readLevel()).toMatchObject({ carChargeLimitPercent: 100 });
  });

  test.each([0, 0.8, 40])('keeps the accepted limit when the app reports an implausible %s', async (value) => {
    const transport = await startTransport({
      ...HOMEY_DEVICE_FIELDS,
      id: CAR_ID,
      name: 'Car',
      class: 'vehicle',
      driverId: 'homey:app:com.Coderax.Polestar:vehicle',
      capabilities: ['measure_battery', 'ev_charging_state', 'target_polestarChargeLimit'],
      capabilitiesObj: {
        measure_battery: { value: 64, lastUpdated: READ_AT },
        ev_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
        target_polestarChargeLimit: { value: 80, lastUpdated: READ_AT },
      },
      available: true,
      ready: true,
    });
    const readLevel = () => transport.getSnapshotByDeviceId(CHARGER_ID)?.stateOfCharge?.level;
    await emitCapability(CAR_ID, 'target_polestarChargeLimit', value);
    expect(readLevel()).toMatchObject({ carChargeLimitPercent: 80 });
  });
});

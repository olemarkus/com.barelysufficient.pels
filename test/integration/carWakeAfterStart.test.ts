import Homey from 'homey';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { EV_NO_DRAW_AFTER_MS } from '../../lib/device/evNoDrawWatch';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { CarWakeExecutor } from '../../lib/executor/carWakeExecutor';
import { getLogger } from '../../lib/logging/logger';
import type { Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { homeyDevice, setable } from '../helpers/homeyDevicePayload';
import { emitCapability, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';

const TESSIE = 'homey:app:com.adamnoren.tessie';
const START_MS = Date.UTC(2026, 10, 2, 22);
const at = new Date(START_MS).toISOString();

const charger = homeyDevice({
  id: 'charger', name: 'Garage charger', class: 'evcharger', driverId: 'homey:app:com.example:charger',
  ownerUri: 'homey:app:com.example', available: true, ready: true,
}, {
  measure_power: 0, evcharger_charging: setable(false), evcharger_charging_state: 'plugged_in_paused',
}, at);
const car = homeyDevice({
  id: 'car', name: 'Spring', class: 'car', driverId: `${TESSIE}:car`, ownerUri: TESSIE, available: true, ready: true,
}, { measure_battery: 40, charging_status: 'Stopped' }, at);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START_MS }); });
afterEach(() => {
  vi.restoreAllMocks();
  mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
});

async function startAndWait(startedBy: 'pels' | 'elsewhere') {
  mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'synthetic-key');
  const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test/car-wake') };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { getEvCarAssociationCarIds: () => ['car'] },
  });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [charger, car]);
  setRestClient({ get: vi.fn().mockResolvedValue([{ id: `${TESSIE}:wake` }]), put: vi.fn().mockResolvedValue(undefined) });
  const run = vi.spyOn(transport.chargingAccess, 'runAction').mockResolvedValue(undefined);
  transport.tickEvCarLink(Date.now());
  transport.confirmCarAssociation('charger', 'car');

  if (startedBy === 'pels') await transport.requestBinaryControl('charger', true, vi.fn());
  await emitCapability('charger', 'evcharger_charging', true);
  await settleLiveFeed();
  transport.tickEvCarLink(Date.now());
  vi.setSystemTime(Date.now() + EV_NO_DRAW_AFTER_MS);
  transport.tickEvCarLink(Date.now());
  expect(transport.isCarNotTakingPower('charger')).toBe(true);

  const actuator = createDeviceActuator({
    requestCarWake: (carId: string) => transport.carWake.request(carId),
  } as unknown as Parameters<typeof createDeviceActuator>[0]);
  await new CarWakeExecutor(transport.carWake, actuator, () => false).tick(Date.now());
  return run;
}

it('wakes the confirmed car that did not answer a start PELS sent', async () => {
  const run = await startAndWait('pels');
  expect(run).toHaveBeenCalledWith(
    'car', { ownerUri: TESSIE, cardId: `${TESSIE}:wake`, args: { device: { id: 'car' } } }, 'car_wake', expect.any(Function),
  );
});

it('leaves the car alone when the charger was started elsewhere', async () => {
  const run = await startAndWait('elsewhere');
  expect(run).not.toHaveBeenCalled();
});

import Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type { Logger } from '../../lib/utils/types';
import { EV_NO_DRAW_AFTER_MS } from '../../lib/device/evNoDrawWatch';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { homeyDevice, setable } from '../helpers/homeyDevicePayload';
import { emitCapability, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';

const ID = 'charger';
const START_MS = Date.UTC(2026, 10, 2, 22);

const charger = () => homeyDevice({
  id: ID, name: 'Garage charger', class: 'evcharger', driverId: 'homey:app:com.example:charger',
  ownerUri: 'homey:app:com.example', available: true, ready: true,
}, {
  measure_power: 0,
  evcharger_charging: setable(false),
  evcharger_charging_state: 'plugged_in_paused',
}, new Date(START_MS).toISOString());

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START_MS }); });

it('tells a started charger whose car takes no power from one that charges, with no car device in Homey', async () => {
  const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test/ev-no-draw') };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {});
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [charger()]);
  const tickAfter = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    transport.tickEvCarLink(Date.now());
  };
  tickAfter(0);

  await emitCapability(ID, 'evcharger_charging', true);
  await settleLiveFeed();
  tickAfter(30_000);
  tickAfter(EV_NO_DRAW_AFTER_MS - 1);
  expect(transport.isCarNotTakingPower(ID)).toBe(false);
  tickAfter(1);
  expect(transport.isCarNotTakingPower(ID)).toBe(true);

  await emitCapability(ID, 'evcharger_charging_state', 'plugged_in_charging');
  await settleLiveFeed();
  tickAfter(30_000);
  expect(transport.isCarNotTakingPower(ID)).toBe(false);
});

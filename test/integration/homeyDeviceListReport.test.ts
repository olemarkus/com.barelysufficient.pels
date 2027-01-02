// Which of Homey's answers say what devices it has: the full lists the
// transport reports for the stored device data, and the ones it does not.
import type Homey from 'homey';
import type { HomeyDeviceList } from '../../lib/ports/homeyDeviceList';
import { getLogger } from '../../lib/logging/logger';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import { createTestDeviceTransport } from '../helpers/deviceTransportHarness';
import { homeyDevice } from '../helpers/homeyDevicePayload';
import { mockHomeyInstance } from '../mocks/homey';

const device = (id: string, name: string, driverId?: string) => homeyDevice(
  { id, name, class: 'heater', ...(driverId === undefined ? {} : { driverId }) },
  { onoff: true, measure_power: 100 }, '2026-06-01T12:00:00.000Z',
);

describe('Homey device lists reported by the transport', () => {
  let payload: Record<string, unknown> = {};
  let reported: HomeyDeviceList[] = [];

  beforeEach(() => {
    reported = [];
    vi.spyOn(homeyApi, 'getEnergyLiveReport').mockResolvedValue({ items: [] });
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async () => payload);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  const transportWith = (onDeviceListAccepted: (list: HomeyDeviceList) => void) => createTestDeviceTransport(
    mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test/device-list') } as never,
    { settings: { isManaged: () => true, isControllable: () => true } }, undefined, { onDeviceListAccepted },
  );
  const read = async () => {
    const transport = transportWith((list) => reported.push(list));
    await transport.refreshSnapshot({ meterDeviceIds: [] });
    return transport;
  };

  it('names every listed device, and counts a view as listed with the device it is read from', async () => {
    payload = { tank: device('tank', 'Tank'), inverter: device('inverter', 'Inverter') };
    await read();
    expect(reported).toHaveLength(1);
    const [list] = reported;
    expect(list!.names.get('tank')).toBe('Tank');
    expect(['tank', 'inverter~battery', 'gone', 'gone~battery'].map((id) => list!.has(id)))
      .toEqual([true, true, false, false]);
    expect(list!.everyDeviceRead).toBe(true);
  });

  it('names the home batteries it could read', async () => {
    payload = {
      tank: device('tank', 'Tank'),
      battery: homeyDevice(
        { id: 'battery', name: 'Battery', class: 'battery' }, { measure_battery: 60, measure_power: 0 }, '2026-06-01T12:00:00.000Z',
      ),
    };
    await read();
    expect([...reported[0]!.batteryIds]).toEqual(['battery']);
  });

  it('counts a device whose payload could not be used as listed', async () => {
    payload = { tank: device('tank', 'Tank'), damaged: { id: 'damaged' } };
    await read();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.has('damaged')).toBe(true);
    expect(reported[0]!.has('gone')).toBe(false);
    expect(reported[0]!.everyDeviceRead).toBe(false);
  });

  it('reports no list with an entry that names no device', async () => {
    payload = { tank: device('tank', 'Tank'), damaged: { name: 'No id' } };
    await read();
    expect(reported).toEqual([]);
  });

  it.each([
    ['nothing', {}],
    ['PELS Insights alone', { insights: device('insights', 'PELS', 'homey:app:com.barelysufficient.pels:pels_insights') }],
  ])('reports no list that holds %s', async (_name, devices) => {
    payload = devices;
    await read();
    expect(reported).toEqual([]);
  });

  it('reports nothing for a read of single devices', async () => {
    payload = { tank: device('tank', 'Tank') };
    const transport = await read();
    vi.mocked(mockHomeyInstance.api.get).mockImplementation(async () => device('tank', 'Tank'));
    await transport.refreshSnapshot({ meterDeviceIds: [], targetedRefresh: true });
    expect(reported).toHaveLength(1);
  });

  it('completes the read when the listener fails', async () => {
    payload = { tank: device('tank', 'Tank') };
    const transport = transportWith(() => { throw new Error('listener failed'); });
    await transport.refreshSnapshot({ meterDeviceIds: [] });
    expect(transport.getSnapshot().map(({ id }) => id)).toEqual(['tank']);
  });
});

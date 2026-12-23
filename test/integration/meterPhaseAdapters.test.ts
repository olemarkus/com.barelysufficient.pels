import Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { getLogger } from '../../lib/logging/logger';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const STAMP = '2026-11-16T06:00:00.000Z';

const meter = (
  id: string,
  driverId: string,
  values: Record<string, number>,
): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id, name: id, class: 'sensor', driverId, ownerUri: driverId.split(':').slice(0, 3).join(':'),
  capabilities: Object.keys(values),
  capabilitiesObj: Object.fromEntries(Object.entries(values).map(([capabilityId, value]) => (
    [capabilityId, { id: capabilityId, value, lastUpdated: STAMP }]
  ))),
  settings: {},
  available: true, ready: true,
});

// LiXee ZLinky_TIC on a three-phase Linky: per-phase apparent power beside the total.
const zlinky = (values: Record<string, number> = {
  measure_power: 4_600,
  phase_1_apparent_power_capability: 2_000,
  phase_2_apparent_power_capability: 1_500,
  phase_3_apparent_power_capability: 1_100,
}) => meter('zlinky', 'homey:app:com.lixee:zlinky_tic', values);

// Nous Smart Energy Monitor D4Z: phases suffixed _x, _y and _z.
const d4z = () => meter('d4z', 'homey:app:net.franceweb.nous:smart-energy-monitor-d4z', {
  measure_power: 3_000,
  measure_power_x: 1_200, measure_power_y: 1_000, measure_power_z: 800,
  measure_current_x: 5.2, measure_current_y: 4.4, measure_current_z: 3.5,
  measure_voltage_x: 231, measure_voltage_y: 229, measure_voltage_z: 230,
});

// Deye Inverter (Local) grid meter: grid power and CT currents per phase.
const DEYE_LOCAL_DRIVER = 'homey:app:gpm.deye.solarpanel.tcp:deye';
const DEYE_GRID = {
  'measure_power.grid': 3_300, meter_power: 1_234.5, 'meter_power.exported': 56.7,
  'measure_power.grid_l1': 1_400, 'measure_power.grid_l2': 1_100, 'measure_power.grid_l3': 800,
  'measure_current.ct_l1': 6.1, 'measure_current.ct_l2': 4.8, 'measure_current.ct_l3': 3.5,
};
const deyeLocal = (values: Record<string, number> = DEYE_GRID) => meter('deye-grid', DEYE_LOCAL_DRIVER, values);

const EVA_DRIVER = 'homey:app:com.datek.eva:meter-reader';
const EVA_CURRENTS = {
  measure_rms_current: 11.2,
  measure_rms_current_phase_b: 7.4,
  measure_rms_current_phase_c: 3.1,
};
const eva = (currents: Record<string, number> = EVA_CURRENTS) => (
  meter('eva', EVA_DRIVER, { measure_power: 4_800, ...currents })
);

const readPhases = async (device: HomeyDeviceLike) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [device]);
  // The meter is read on its own, as the poll does, from Homey's device endpoint.
  vi.spyOn(homeyApi, 'getRawDevice').mockResolvedValue(device);
  return transport.readMeterPhases(device.id, null);
};

describe('meter phases under an app\'s own capability names', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads a three-phase ZLinky\'s per-phase apparent power as L1 to L3', async () => {
    await expect(readPhases(zlinky())).resolves.toMatchObject({
      state: 'read',
      powerW: [2_000, 1_500, 1_100],
      capabilityIds: expect.arrayContaining(['measure_power.l1', 'measure_power.l2', 'measure_power.l3']),
    });
  });

  it('reads no phases from a single-phase ZLinky', async () => {
    await expect(readPhases(zlinky({ measure_power: 2_300 }))).resolves.toMatchObject({ state: 'none' });
  });

  it('reads no phases when the ZLinky reports only some of them', async () => {
    await expect(readPhases(zlinky({
      measure_power: 3_500, phase_2_apparent_power_capability: 2_000, phase_3_apparent_power_capability: 1_500,
    }))).resolves.toMatchObject({ state: 'none' });
  });

  it('reads the D4Z\'s power, current and voltage per phase', async () => {
    await expect(readPhases(d4z())).resolves.toMatchObject({
      state: 'read',
      powerW: [1_200, 1_000, 800],
      currentA: [5.2, 4.4, 3.5],
      voltageV: [231, 229, 230],
    });
  });

  it('reads a Deye Inverter (Local) grid meter\'s power and current per phase', async () => {
    await expect(readPhases(deyeLocal())).resolves.toMatchObject({
      state: 'read',
      powerW: [1_400, 1_100, 800],
      currentA: [6.1, 4.8, 3.5],
    });
  });

  it('routes a Deye Inverter (Local) CT current report under the standard phase name', () => {
    const device = deyeLocal();
    const adapter = getDeviceAdapter(device);
    const [view] = adapter.projectRead(device);
    if (view === undefined) throw new Error('Expected a projected meter');
    expect(adapter.routeReport(view, 'measure_current.ct_l2', 5)).toEqual({
      deviceId: device.id, capabilityId: 'measure_current.l2', value: 5,
    });
  });

  it('keeps a Deye inverter\'s own phase currents while reading its grid power per phase', () => {
    const device = deyeLocal({
      ...DEYE_GRID,
      'measure_current.l1': 9.1, 'measure_current.l2': 9.2, 'measure_current.l3': 9.3,
    });
    const adapter = getDeviceAdapter(device);
    const [view] = adapter.projectRead(device);
    if (view === undefined) throw new Error('Expected a projected meter');
    expect(view.capabilities).toEqual(expect.arrayContaining([
      'measure_power.l1', 'measure_power.l2', 'measure_power.l3',
      'measure_current.ct_l1', 'measure_current.ct_l2', 'measure_current.ct_l3',
    ]));
    expect(view.capabilities).not.toContain('measure_power.grid_l1');
    expect(view.capabilitiesObj['measure_current.l1']?.value).toBe(9.1);
    expect(adapter.routeReport(view, 'measure_current.ct_l1', 6)).toMatchObject({ capabilityId: 'measure_current.ct_l1' });
    expect(adapter.routeReport(view, 'measure_power.grid_l1', 1_500)).toMatchObject({ capabilityId: 'measure_power.l1' });
  });

  it('reads the measured amps of an Eva Meter Reader in L1 to L3 order', async () => {
    await expect(readPhases(eva())).resolves.toEqual({
      state: 'read',
      currentA: [11.2, 7.4, 3.1],
      capabilityIds: expect.arrayContaining(['measure_power', 'measure_current.l1', 'measure_current.l2', 'measure_current.l3']),
    });
  });

  it.each([
    { measure_rms_current: 11.2 },
    { measure_rms_current: 11.2, measure_rms_current_phase_b: 7.4 },
    { ...EVA_CURRENTS, measure_rms_current_phase_c: Number.NaN },
  ] as Record<string, number>[])('requires three usable Eva currents (%j)', async (currents) => {
    await expect(readPhases(eva(currents))).resolves.toMatchObject({ state: 'none' });
  });

  it.each(['homey:app:com.example:meter', 'homey:app:com.datek.eva:smart-plug'])(
    'leaves Eva capability names unread on %s',
    async (driverId) => {
      await expect(readPhases(meter('other', driverId, EVA_CURRENTS))).resolves.toMatchObject({ state: 'none' });
    },
  );

  it.each([
    [EVA_CURRENTS, 'measure_current.l2'],
    [{ measure_rms_current: 11.2, measure_rms_current_phase_b: 7.4 }, 'measure_rms_current_phase_b'],
  ] as const)('routes Eva live reports under the projected capability name (%j)', (currents, expectedId) => {
    const device = eva(currents);
    const adapter = getDeviceAdapter(device);
    const [view] = adapter.projectRead(device);
    if (view === undefined) throw new Error('Expected a projected meter');
    expect(adapter.routeReport(view, 'measure_rms_current_phase_b', 0)).toEqual({
      deviceId: device.id,
      capabilityId: expectedId,
      value: 0,
    });
  });

  it('leaves another meter\'s look-alike names unread', async () => {
    const other = meter('other', 'homey:app:com.example:meter', {
      measure_power: 3_000, measure_power_x: 1_200, measure_power_y: 1_000, measure_power_z: 800,
    });
    await expect(readPhases(other)).resolves.toMatchObject({ state: 'none' });
  });
});

describe('the phase and month-peak reads beside a Homey Energy poll', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reuses the poll\'s read of the meter once, then reads it again', async () => {
    const device = d4z();
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [device]);
    const getRawDevice = vi.spyOn(homeyApi, 'getRawDevice').mockResolvedValue(device);
    vi.spyOn(homeyApi, 'getEnergyLiveReport').mockResolvedValue({ items: [] });

    await transport.readMeters([device.id]);
    expect(getRawDevice).toHaveBeenCalledTimes(1);

    await expect(transport.readMeterPhases(device.id, null)).resolves.toMatchObject({
      state: 'read', powerW: [1_200, 1_000, 800],
    });
    expect(getRawDevice).toHaveBeenCalledTimes(1);

    // The poll's read was taken: a phase read on its own fetches the meter.
    await transport.readMeterPhases(device.id, null);
    expect(getRawDevice).toHaveBeenCalledTimes(2);
  });

  it('lets the month-peak read take the same poll read as the phase read', async () => {
    const device = d4z();
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [device]);
    const getRawDevice = vi.spyOn(homeyApi, 'getRawDevice').mockResolvedValue(device);
    vi.spyOn(homeyApi, 'getEnergyLiveReport').mockResolvedValue({ items: [] });

    await transport.readMeters([device.id]);
    await transport.readMeterPhases(device.id, null);
    await expect(transport.readMeterMonthlyPeak(device.id)).resolves.toMatchObject({ state: 'none' });
    expect(getRawDevice).toHaveBeenCalledTimes(1);

    await transport.readMeterMonthlyPeak(device.id);
    expect(getRawDevice).toHaveBeenCalledTimes(2);
  });
});

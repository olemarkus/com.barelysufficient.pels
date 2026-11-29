// A Marstek Venus on the Marstek Battery Connector app's local driver whose
// Local API leaves the battery power out of its status answer: `measure_power`
// stays empty while the on-grid and off-grid port powers update. PELS reads the
// battery's power from those ports (`lib/device/marstek/gridSidePower.ts`).
//
// Drives the real transport parse and realtime path; only the SDK seam is mocked.
import Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTestDeviceTransport, initWithLiveFeed, seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { mockHomeyInstance } from '../mocks/homey';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';

const homeyMock = mockHomeyInstance as unknown as Homey.App;
const noop = (): void => undefined;
const loggerMock: Logger = {
  log: noop,
  error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};

const STAMP = '2026-11-29T10:00:00.000Z';
const LOCAL_DRIVER = 'homey:app:com.niewold.marstek:marstek-venus';

// The app's own defaults for a Venus E 3.0: each port value divided by -1.
const DEFAULT_FACTORS = { factor_ongrid_power: -1, factor_offgrid_power: -1, factor_bat_power: 10 };

type VenusParams = {
  id?: string;
  driverId?: string;
  measurePowerW?: number | null;
  onGridW?: number | null;
  offGridW?: number | null;
  settings?: Record<string, unknown>;
  withOffGrid?: boolean;
};

/** The readings a Venus E 3.0 shows in Homey when its status answer has no battery power. */
const venus = ({
  id = 'venus', driverId = LOCAL_DRIVER, measurePowerW = null, onGridW = 0, offGridW = 0,
  settings = DEFAULT_FACTORS, withOffGrid = true,
}: VenusParams = {}): HomeyDeviceLike => {
  const readings: Record<string, unknown> = {
    battery_charging_state: null,
    measure_power: measurePowerW,
    measure_battery: 40,
    meter_power: 2.048,
    'meter_power.imported': 406.797,
    'meter_power.exported': 279.05,
    measure_power_ongrid: onGridW,
    ...(withOffGrid ? { measure_power_offgrid: offGridW } : {}),
    measure_temperature: 1.5,
  };
  return {
    ...HOMEY_DEVICE_FIELDS,
    id,
    name: 'VNSE3-0-synthetic',
    class: 'battery',
    driverId,
    ownerUri: 'homey:app:com.niewold.marstek',
    capabilities: Object.keys(readings),
    capabilitiesObj: Object.fromEntries(Object.entries(readings).map(([capabilityId, value]) => (
      [capabilityId, { id: capabilityId, value, lastUpdated: STAMP }]
    ))),
    settings,
  };
};

const parse = async (device: HomeyDeviceLike) => {
  const transport = createTestDeviceTransport(homeyMock, loggerMock);
  const [parsed] = await seedTransportDevices(transport, [device]);
  return parsed;
};

describe('Marstek Venus power read from its AC ports', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads a charging battery from its on-grid port when the app publishes no battery power', async () => {
    // The app shows the grid port divided by -1: +600 W published is 600 W into the battery.
    const parsed = await parse(venus({ onGridW: 600 }));

    expect(parsed.batteryPower).toEqual({ signedW: 600, observedAtMs: Date.parse(STAMP) });
  });

  it('reads a discharging battery as negative', async () => {
    const parsed = await parse(venus({ onGridW: -600 }));

    expect(parsed.batteryPower?.signedW).toBe(-600);
  });

  it('reads an idle battery as 0 W', async () => {
    const parsed = await parse(venus({ onGridW: 0 }));

    expect(parsed.batteryPower?.signedW).toBe(0);
    expect(Object.is(parsed.batteryPower?.signedW, -0)).toBe(false);
  });

  it('adds the off-grid port, which also delivers from the battery', async () => {
    const parsed = await parse(venus({ onGridW: -400, offGridW: -300 }));

    expect(parsed.batteryPower?.signedW).toBe(-700);
  });

  it('follows a port factor the owner changed in the app', async () => {
    // With the factor at +1 the app shows the raw value: +600 W is 600 W out of the battery.
    const parsed = await parse(venus({
      onGridW: 600, settings: { ...DEFAULT_FACTORS, factor_ongrid_power: 1 },
    }));

    expect(parsed.batteryPower?.signedW).toBe(-600);
  });

  it('undoes a wrapped off-grid port, as a charging Venus E 3.0 reported it', async () => {
    // Charging at full power: grid port +2491 W, off-grid port published -65525 W
    // (raw 65525, an unsigned 16-bit -11 W).
    const parsed = await parse(venus({ onGridW: 2491, offGridW: -65525 }));

    expect(parsed.batteryPower?.signedW).toBe(2502);
  });

  it('undoes a wrapped on-grid port the same way', async () => {
    // Raw 65036 is -500 W: the battery takes 500 W from the grid port.
    const parsed = await parse(venus({ onGridW: -65036 }));

    expect(parsed.batteryPower?.signedW).toBe(500);
  });

  it('reads no battery power from a port beyond what a Venus can carry', async () => {
    const parsed = await parse(venus({ onGridW: 9000 }));

    expect(parsed.batteryPower).toBeUndefined();
  });

  it('keeps the last battery power through a live report beyond what a Venus can carry', async () => {
    const transport = createTestDeviceTransport(homeyMock, loggerMock);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [venus({ onGridW: 600 })]);

    await emitCapability('venus', 'measure_power_ongrid', 40_000);

    expect(transport.getSnapshotByDeviceId('venus')?.batteryPower?.signedW).toBe(600);
  });

  it('keeps the battery power the app does publish', async () => {
    const parsed = await parse(venus({ measurePowerW: 1200, onGridW: -900 }));

    expect(parsed.batteryPower?.signedW).toBe(1200);
  });

  it('reads no battery power when the on-grid port has no reading either', async () => {
    const parsed = await parse(venus({ onGridW: null }));

    expect(parsed.batteryPower).toBeUndefined();
  });

  it('reads no battery power when a declared off-grid port has no reading', async () => {
    const parsed = await parse(venus({ onGridW: 600, offGridW: null }));

    expect(parsed.batteryPower).toBeUndefined();
  });

  it('reads the on-grid port alone on a battery without an off-grid port', async () => {
    const parsed = await parse(venus({ onGridW: 450, withOffGrid: false }));

    expect(parsed.batteryPower?.signedW).toBe(450);
  });

  it('reads no battery power when the port factor is not readable', async () => {
    const parsed = await parse(venus({ onGridW: 600, settings: {} }));

    expect(parsed.batteryPower).toBeUndefined();
  });

  it('leaves the Bluetooth driver alone: PELS only watches it', async () => {
    const parsed = await parse(venus({
      id: 'venus-ble', driverId: 'homey:app:com.niewold.marstek:marstek-venus-ble', onGridW: 600,
    }));

    expect(parsed.batteryPower).toBeUndefined();
  });

  it('updates the battery power from a live on-grid report', async () => {
    const transport = createTestDeviceTransport(homeyMock, loggerMock);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [venus({ onGridW: 0 })]);

    const beforeMs = Date.now();
    await emitCapability('venus', 'measure_power_ongrid', -850);

    const snapshot = transport.getSnapshotByDeviceId('venus');
    expect(snapshot?.batteryPower?.signedW).toBe(-850);
    expect(snapshot?.batteryPower?.observedAtMs).toBeGreaterThanOrEqual(beforeMs);
  });

  it('keeps the last battery power through a live on-grid report without a value', async () => {
    const transport = createTestDeviceTransport(homeyMock, loggerMock);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [venus({ onGridW: 600 })]);

    await emitCapability('venus', 'measure_power_ongrid', null);

    expect(transport.getSnapshotByDeviceId('venus')?.batteryPower?.signedW).toBe(600);
  });
});

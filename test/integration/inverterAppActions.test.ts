// The transport half of an inverter whose own app holds export at zero: what
// PELS reads as its export setting, what it needs from the owner, and the
// cards it runs. The SDK seam is simulated; the key owner's runner is
// observed, so no HTTP leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Homey from 'homey';
import { CARD_INVENTORY_RETRY_MS } from '../../lib/device/flowActionCardInventory';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import type { InverterZeroExportCommand } from '../../lib/ports/inverterControl';
import { createTestDeviceTransport, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { MockDevice, MockDriver, mockHomeyInstance, setMockDrivers } from '../mocks/homey';

const noop = (): void => undefined;
const logger: Logger = {
  log: noop, error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};
const HUAWEI = 'homey:app:com.huawei.fusionsolar';
const SOLAX = 'homey:app:com.msd.inverter.solax';
const FRONIUS = 'homey:app:se.andreas.fronius-modbus-control';
const HUAWEI_CARDS = [`${HUAWEI}:sun2000_enable_zero_export`, `${HUAWEI}:sun2000_disable_zero_export`];
const FRONIUS_CARDS = [`${FRONIUS}:symo_start_zero_export`, `${FRONIUS}:symo_stop_zero_export`];
const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };

const inverter = (driverId: string, readings: Record<string, unknown>): MockDevice => {
  const device = new MockDevice('pv', 'Roof', ['measure_power', ...Object.keys(readings)], 'solarpanel');
  device.setDriverIdentity({ driverId });
  device.setActualCapabilityValue('measure_power', 5000, quiet);
  for (const [id, value] of Object.entries(readings)) device.setActualCapabilityValue(id, value as string, quiet);
  return device;
};
const huawei = (mode: unknown = '0') => inverter(`${HUAWEI}:sun2000_modbus`, { activepower_controlmode: mode });
const solax = (limitW: unknown = 5050, driver = 'solax_modbus_g4') => inverter(
  `${SOLAX}:${driver}`, { status_inverter_run_mode: 'Normal', measure_export_limit: limitW },
);
const fronius = (pct = 100, driver = 'symo') => inverter(`${FRONIUS}:${driver}`, { production_limit_pct: pct });

const setup = async (device: MockDevice, cards: string[]) => {
  setMockDrivers({ solar: new MockDriver('solar', [device]) });
  const original = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/flow/flowcardaction' ? cards.map((id) => ({ id })) : original(path)
  ));
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  await seedTransportDevices(transport, [device.toHomeyApiDevice() as HomeyDeviceLike]);
  await transport.batteryAppActions.refreshCards();
  const run = vi.spyOn(transport.chargingAccess, 'runAction').mockResolvedValue(undefined);
  return {
    transport, run, cards,
    setting: () => {
      const [snapshot] = transport.getSnapshot() as TransportDeviceSnapshot[];
      const observation = snapshot?.inverterObservation;
      return observation?.kind === 'zero_export' ? observation.setting : undefined;
    },
    option: () => transport.readInverterControlOptions()[0],
    canStart: () => transport.inverterAppActions.canRun('pv', 'zero_export_start'),
    ran: async (command: InverterZeroExportCommand) => {
      await transport.requestProductionControl(command);
      expect(run).toHaveBeenLastCalledWith('pv', expect.anything(), 'inverter', expect.any(Function));
      return run.mock.lastCall?.[1];
    },
  };
};

const START: InverterZeroExportCommand = { kind: 'zero_export_start', deviceId: 'pv' };
const APP = { kind: 'restorable', restore: { kind: 'app' } };

describe('inverters that hold zero export through their own app', () => {
  beforeEach(() => { mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'saved-key'); });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
    setMockDrivers({});
  });

  it('starts and stops Huawei on its two cards', async () => {
    const h = await setup(huawei(), HUAWEI_CARDS);
    expect(h.option()).toEqual({ id: 'pv', name: 'Roof', usesHomeyApiKey: true, setupNeed: 'none' });
    expect(await h.ran(START)).toEqual({ ownerUri: HUAWEI, cardId: HUAWEI_CARDS[0], args: { device: { id: 'pv' } } });
    expect(await h.ran({ kind: 'zero_export_stop', deviceId: 'pv', restore: { kind: 'app' } }))
      .toEqual({ ownerUri: HUAWEI, cardId: HUAWEI_CARDS[1], args: { device: { id: 'pv' } } });
  });

  it.each([
    ['0', APP], ['6', { kind: 'zero_export' }], ['1', { kind: 'other_limit' }],
    ['5', { kind: 'other_limit' }], ['7', { kind: 'other_limit' }], [null, undefined],
  ])('reads Huawei mode %s', async (mode, setting) => {
    expect((await setup(huawei(mode), HUAWEI_CARDS)).setting()).toEqual(setting);
  });

  it('keeps the last setting through an unreadable report', async () => {
    const h = await setup(huawei(), HUAWEI_CARDS);
    await seedTransportDevices(h.transport, [huawei(null).toHomeyApiDevice() as HomeyDeviceLike]);
    expect(h.setting()).toEqual(APP);
  });

  it.each([
    ['solax_modbus_g3', 'g3'], ['solax_modbus_g4', 'g4'], ['solax_modbus_g4_pro', 'g4_pro'],
    ['solax_modbus_x3_ies', 'x3_ies'], ['solax_modbus_x3_ultra', 'ultra'],
  ])('sets the export limit of %s to 0 and restores the saved one, never higher', async (driver, suffix) => {
    const cardId = `${SOLAX}:export_control_user_limit_${suffix}`;
    const h = await setup(solax(5050, driver), [cardId]);
    expect(h.setting()).toEqual({ kind: 'restorable', restore: { kind: 'export_limit', limitW: 5000 } });
    expect(await h.ran(START)).toEqual({ ownerUri: SOLAX, cardId, args: { device: { id: 'pv' }, limit: 0 } });
    expect(await h.ran({ kind: 'zero_export_stop', deviceId: 'pv', restore: { kind: 'export_limit', limitW: 5000 } }))
      .toEqual({ ownerUri: SOLAX, cardId, args: { device: { id: 'pv' }, limit: 5000 } });
  });

  it('restores an X1-VAST limit to the watt', async () => {
    const h = await setup(solax(5051, 'solax_modbus_x1_vast'), [`${SOLAX}:export_control_user_limit_x1_vast`]);
    expect(h.setting()).toEqual({ kind: 'restorable', restore: { kind: 'export_limit', limitW: 5051 } });
  });

  it.each([
    [0, { kind: 'zero_export' }], [50, { kind: 'other_limit' }], [60_000, { kind: 'restorable', restore: { kind: 'export_limit', limitW: 60_000 } }],
    [60_100, { kind: 'other_limit' }], [-100, { kind: 'other_limit' }], [null, undefined],
  ])('reads a SolaX export limit of %s W', async (limitW, setting) => {
    expect((await setup(solax(limitW), [`${SOLAX}:export_control_user_limit_g4`])).setting()).toEqual(setting);
  });

  it('starts Fronius Symo from full production alone', async () => {
    const h = await setup(fronius(), FRONIUS_CARDS);
    expect(h.setting()).toEqual(APP);
    expect(h.transport.getSnapshot()[0]?.inverterControl).toEqual({
      kind: 'zero_export', confirmation: { kind: 'accepted_command', renewEveryMs: 30 * 60_000 },
    });
    expect((await h.ran(START))?.cardId).toBe(FRONIUS_CARDS[0]);
  });

  it('leaves a Fronius Symo with a production limit alone', async () => {
    expect((await setup(fronius(80), FRONIUS_CARDS)).setting()).toEqual({ kind: 'other_limit' });
  });

  it('does not offer a Fronius GEN24', async () => {
    expect((await setup(fronius(100, 'gen24'), FRONIUS_CARDS)).option()).toBeUndefined();
  });

  it('lists an inverter without a key, says what it needs and runs nothing', async () => {
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
    const h = await setup(huawei(), HUAWEI_CARDS);
    expect(h.option()).toMatchObject({ setupNeed: 'homey_api_key' });
    expect(h.canStart()).toBe(false);
    await expect(h.transport.requestProductionControl(START)).rejects.toThrow();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('asks for Flow permission when Homey refuses the key', async () => {
    const h = await setup(huawei(), HUAWEI_CARDS);
    vi.spyOn(h.transport.chargingAccess, 'status').mockReturnValue({ configured: true, state: 'permission_denied' });
    expect(h.option()).toMatchObject({ setupNeed: 'flow_permission' });
    expect(h.canStart()).toBe(false);
  });

  it('never starts what it cannot stop, and reports a missing card once a second read confirms it', async () => {
    const h = await setup(huawei(), [HUAWEI_CARDS[0]!]);
    expect(h.canStart()).toBe(false);
    expect(h.option()).toMatchObject({ setupNeed: 'none' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + CARD_INVENTORY_RETRY_MS });
    await h.transport.batteryAppActions.refreshCards();
    expect(h.option()).toMatchObject({ setupNeed: 'app_action' });
    h.cards.push(HUAWEI_CARDS[1]!);
    await h.transport.batteryAppActions.refreshCards();
    expect(h.option()).toMatchObject({ setupNeed: 'none' });
    expect(h.canStart()).toBe(true);
  });
});

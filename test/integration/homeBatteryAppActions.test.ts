// The transport half of a battery PELS drives through its app's Flow action
// cards: the battery control read (drivable only while every card is
// installed and the owner's Homey API key may run Flow actions), and the
// actuator's storage intents carried out as card runs on the shared key
// owner. The SDK seam is simulated; the key owner's runner is observed, so no
// HTTP leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Homey from 'homey';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { HomeBatteryControlOwner } from '../../lib/battery/batteryControlOwner';
import { BATTERY_RELEASE_RETRY_BACKOFF_MS } from '../../lib/battery/pendingHandBacks';
import { BatteryManagedSettings } from '../../lib/battery/batteryControlSettings';
import { BATTERY_CONTROL_DEVICES, PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX } from '../../lib/utils/settingsKeys';

import { createTestDeviceTransport, seedTransportDevices } from '../helpers/deviceTransportHarness';
import {
  buildFroniusGen24BatteryDevice, buildHuaweiLuna2000Device, buildMarstekBluetoothBatteryDevice, buildMarstekConnectorBatteryDevice, buildSigenergyDevices, buildSolaxDevices,
  buildZendureLocalBatteryDevice,
} from '../helpers/homeBatteryMock';
import { mockHomeyInstance, MockDriver, setMockDrivers, type MockDevice } from '../mocks/homey';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import type { HomeyFlowAction } from '../../lib/device/transport/homeyActionAccess';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { CARD_INVENTORY_RETRY_MS } from '../../lib/device/flowActionCardInventory';
import { TransportSnapshotStore } from '../../lib/device/transport/transportSnapshotStore';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import type { BatteryCommandKeepAlive } from '../../lib/ports/batteryControlOwner';

const homeyMock = mockHomeyInstance as unknown as Homey.App;
const noop = (): void => undefined;
const loggerMock: Logger = {
  log: noop,
  error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};
const MARSTEK_APP = 'homey:app:com.niewold.marstek';
const SIGENERGY_APP = 'homey:app:com.sigenergy';
const MARSTEK_CARDS = [`${MARSTEK_APP}:marstek_passive_mode`, `${MARSTEK_APP}:marstek_auto_mode`];
const SIGENERGY_CARDS = [
  'force_charge_from_grid', 'set_ess_max_discharge_power', 'set_remote_ems_control_mode', 'set_remote_ems',
  'remove_ess_charge_limit', 'remove_ess_discharge_limit',
].map((id) => `${SIGENERGY_APP}:${id}`);
const ZENDURE_APP = 'homey:app:com.tweakers.zendure';
const HUAWEI_APP = 'homey:app:com.huawei.fusionsolar';
const HUAWEI_CARDS = [
  'luna2000_start_force_charge_duration', 'luna2000_start_force_discharge_duration',
  'luna2000_stop_force_charge_discharge',
].map((id) => `${HUAWEI_APP}:${id}`);

const SOLAX_APP = 'homey:app:com.msd.inverter.solax';
const SOLAX_CARDS = ['set_remote_control_power_ram_ultra', 'disable_remote_control_ram_ultra']
  .map((id) => `${SOLAX_APP}:${id}`);
const SOLAX_CONTROL = { kind: 'app_actions' as const, target: { appUri: SOLAX_APP, deviceId: 'inverter' } };
const MARSTEK_CONTROL = { kind: 'app_actions' as const, target: { appUri: MARSTEK_APP, deviceId: 'venus' } };
const SIGENERGY_CONTROL = { kind: 'app_actions' as const, target: { appUri: SIGENERGY_APP, deviceId: 'plant' } };
const ZENDURE_CONTROL = { kind: 'app_actions' as const, target: { appUri: ZENDURE_APP, deviceId: 'zendure' } };
const HUAWEI_CONTROL = { kind: 'app_actions' as const, target: { appUri: HUAWEI_APP, deviceId: 'luna' } };
const FRONIUS_APP = 'homey:app:se.andreas.fronius-modbus-control';
const FRONIUS_CARDS = ['set_charge_kw', 'force_discharge_kw', 'pause_battery', 'reset_control']
  .map((id) => `${FRONIUS_APP}:${id}`);
const FRONIUS_CONTROL = { kind: 'app_actions' as const, target: { appUri: FRONIUS_APP, deviceId: 'gen24' } };

type Setup = { transport: DeviceTransport; runs: () => Array<[string, HomeyFlowAction]> };

/** How a battery's charge, discharge and 0 W hold are each kept in force, in that order. */
const keepAlives = (transport: DeviceTransport, deviceId: string): BatteryCommandKeepAlive[] => {
  const control = transport.readBatteryControl(deviceId);
  if (control.kind !== 'app_actions') throw new Error(`${deviceId} reads ${control.kind}`);
  return [1000, -1000, 0].map((setpointW) => control.keepAliveFor(setpointW));
};

const setup = async (
  devices: MockDevice[],
  cards: readonly string[],
  options: { logger?: Logger; rawRead?: (device: HomeyDeviceLike) => HomeyDeviceLike } = {},
): Promise<Setup> => {
  setMockDrivers({ batteries: new MockDriver('batteries', devices) });
  const original = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/flow/flowcardaction' ? cards.map((id) => ({ id })) : original(path)
  ));
  const transport = createTestDeviceTransport(homeyMock, options.logger ?? loggerMock);
  const rawRead = options.rawRead ?? ((device: HomeyDeviceLike) => device);
  await seedTransportDevices(transport, devices.map((device) => rawRead(device.toHomeyApiDevice() as HomeyDeviceLike)));
  await transport.batteryAppActions.refreshCards();
  const run = vi.spyOn(transport.chargingAccess, 'runAction').mockResolvedValue(undefined);
  return {
    transport,
    runs: () => run.mock.calls.map(([deviceId, action, purpose]) => {
      expect(purpose).toBe(action.cardId.endsWith(':marstek_get_mode') ? 'home_battery_mode_observation' : 'home_battery');
      return [deviceId, action];
    }),
  };
};

const claimOwner = (transport: DeviceTransport) => {
  const settings = mockHomeyInstance.settings;
  const actuator = createDeviceActuator({
    requestCarWake: async () => false,
    requestChargingPhaseControl: async () => false,
    requestProductionControl: (command) => transport.requestProductionControl(command),
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
    canTurnOnDevice: (id) => transport.canTurnOnDevice(id),
    requestBinaryControl: (id, desired) => transport.requestBinaryControl(id, desired, async () => {
      throw new Error('Unexpected binary Flow in battery test');
    }),
    requestTemperatureTarget: (id, desired) => transport.requestTemperatureTarget(id, desired),
    resolveTemperatureTarget: (id, desired) => transport.resolveTemperatureTarget(id, desired),
    requestSteppedLoadStep: (command) => transport.requestSteppedLoadStep(command),
    requestStoragePower: (command) => transport.requestStoragePower(command),
    requestStorageOwnMode: (command) => transport.requestStorageOwnMode(command),
    releaseStorageControl: (command) => transport.releaseStorageControl(command),
  });
  const owner = new HomeBatteryControlOwner(
    settings, new BatteryManagedSettings(settings), actuator,
    transport,
    { readMembership: () => 'main', isPowerLimitEnabled: () => true },
    () => false, () => false,
  );
  return { owner, actuator };
};

describe('home battery app actions', () => {
  beforeEach(() => {
    setMockDrivers({});
    mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'saved-key');
    mockHomeyInstance.settings.unset(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}sigen`);
    mockHomeyInstance.settings.unset(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}second-battery`);
    mockHomeyInstance.settings.unset(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`);
    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { sigen: true, 'second-battery': true, venus: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads a Marstek with its cards and a saved key as drivable, its command kept alive', async () => {
    const { transport } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);

    expect(transport.readBatteryControl('venus')).toEqual({
      kind: 'app_actions',
      target: MARSTEK_CONTROL.target,
      forcedLeases: { charge: { quantumMs: 1000, maximumMs: 900_000 }, discharge: { quantumMs: 1000, maximumMs: 900_000 } },
      range: { minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function),
      pacing: { kind: 'paced', importRaisingIntervalMs: 30_000, minimumIntervalMs: 5_000 },
      ownModeBalancesMeter: true, controlMode: { kind: 'homey', observedAtMs: expect.any(Number) },
    });
    // A third of the app's passive countdown: 15 minutes for a charge or a
    // discharge, an hour for a 0 W hold, so a held 0 W goes out three times an hour.
    const resend = { kind: 'resend', everyMs: 300_000 };
    expect(keepAlives(transport, 'venus')).toEqual([resend, resend, { kind: 'resend', everyMs: 1_200_000 }]);
  });

  it('selects Auto through the actuator and retains the durable claim', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);
    const { owner, actuator } = claimOwner(transport);
    const result = await owner.dispatchOwnMode('venus', -Infinity, async (control) => (
      (await actuator.apply({ kind: 'storage_own_mode', deviceId: 'venus', control })).requested ? 'sent' : 'skipped'
    ));

    expect(result).toEqual({ status: 'dispatched', result: 'sent' });
    expect(runs().map(([, action]) => action.cardId)).toEqual([`${MARSTEK_APP}:marstek_auto_mode`]);
    expect(owner.readControl('venus')).toMatchObject({
      claimHeld: true, sent: { kind: 'own_mode' }, ownModeBalancesMeter: true,
    });
    expect(mockHomeyInstance.settings.get(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`))
      .toMatchObject({ target: MARSTEK_CONTROL.target, ownModeSinceMs: expect.any(Number) });
  });

  it('reads the reported mode after selecting Auto when the optional device card is available', async () => {
    const readModeCard = 'homey:device:venus:marstek_get_mode';
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })],
      [...MARSTEK_CARDS, readModeCard]);
    const { owner, actuator } = claimOwner(transport);
    await expect(owner.dispatchOwnMode('venus', -Infinity, async (control) => (
      (await actuator.apply({ kind: 'storage_own_mode', deviceId: 'venus', control })).requested ? 'sent' : 'skipped'
    ))).resolves.toMatchObject({ status: 'dispatched', result: 'sent' });
    expect(runs().map(([, action]) => action.cardId)).toEqual([MARSTEK_CARDS[1], readModeCard]);
    expect(owner.readControl('venus')).toMatchObject({ claimHeld: true, sent: { kind: 'own_mode' } });
  });

  it.each(['auto', 'passive'])('refreshes mode for a Passive command only when the prior mode was %s and differs', async mode => {
    const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
    battery.setActualCapabilityValue('battery_mode', mode);
    const readModeCard = `${MARSTEK_APP}:marstek_get_mode`;
    const { transport, runs } = await setup([battery], [...MARSTEK_CARDS, readModeCard]);
    await expect(transport.requestStoragePower({
      kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 0,
    })).resolves.toEqual({ kind: 'written', setpointW: 0 });
    expect(runs().map(([, action]) => action.cardId))
      .toEqual(mode === 'auto' ? [MARSTEK_CARDS[0], readModeCard] : [MARSTEK_CARDS[0]]);
  });

  it('keeps a successful Passive command when its optional mode query fails', async () => {
    const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
    battery.setActualCapabilityValue('battery_mode', 'auto');
    const readModeCard = `${MARSTEK_APP}:marstek_get_mode`;
    const { transport, runs } = await setup([battery], [...MARSTEK_CARDS, readModeCard]);
    vi.mocked(transport.chargingAccess.runAction).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('read failed'));
    await expect(transport.requestStoragePower({
      kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 0,
    })).resolves.toEqual({ kind: 'written', setpointW: 0 });
    expect(runs().map(([, action]) => action.cardId)).toEqual([MARSTEK_CARDS[0], readModeCard]);
  });

  it('adopts a durable Auto claim with no additional write', async () => {
    const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
    battery.setActualCapabilityValue('battery_mode', 'auto');
    const { transport, runs } = await setup([battery], MARSTEK_CARDS);
    mockHomeyInstance.settings.set(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`, {
      handBack: 'app_actions', target: MARSTEK_CONTROL.target,
      claimedAtMs: Date.now() - 10000, ownModeSinceMs: Date.now() - 5000,
    });
    const { owner } = claimOwner(transport);
    const write = vi.fn(async () => 'sent' as const);
    expect(owner.readControl('venus')).toMatchObject({ claimHeld: true, sent: { kind: 'own_mode' } });
    await expect(owner.dispatchOwnMode('venus', -Infinity, write))
      .resolves.toMatchObject({ status: 'dispatched', result: 'already_auto' });
    expect(write).not.toHaveBeenCalled();
    expect(runs()).toEqual([]);
  });

  it('does not adopt a pre-restart Auto report when the durable claim was Passive', async () => {
    const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
    battery.setActualCapabilityValue('battery_mode', 'auto');
    const { transport, runs } = await setup([battery], MARSTEK_CARDS);
    mockHomeyInstance.settings.set(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`, {
      handBack: 'app_actions', target: MARSTEK_CONTROL.target, claimedAtMs: Date.now() - 10000,
    });
    const { owner, actuator } = claimOwner(transport);
    const result = await owner.dispatchOwnMode('venus', -Infinity, async (control) => (
      (await actuator.apply({ kind: 'storage_own_mode', deviceId: 'venus', control })).requested ? 'sent' : 'skipped'
    ));
    expect(result).toEqual({ status: 'dispatched', result: 'sent' });
    expect(runs().map(([, action]) => action.cardId)).toEqual([`${MARSTEK_APP}:marstek_auto_mode`]);
  });

  it('commands and hands back a Marstek through its app cards, in the app\'s sign', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);

    await expect(transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 1500.4 }))
      .resolves.toEqual({ kind: 'written', setpointW: 1500 });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target });

    expect(runs()).toEqual([
      ['venus', {
        ownerUri: MARSTEK_APP, cardId: `${MARSTEK_APP}:marstek_passive_mode`,
        args: { device: { id: 'venus' }, power: -1500, seconds: 900 },
      }],
      ['venus', { ownerUri: MARSTEK_APP, cardId: `${MARSTEK_APP}:marstek_auto_mode`, args: { device: { id: 'venus' } } }],
    ]);
  });

  it.each([
    ['a command', (transport: DeviceTransport) => transport.requestStoragePower({
      kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 1500,
    })],
    ['Auto', (transport: DeviceTransport) => transport.requestStorageOwnMode({
      kind: 'storage_own_mode', control: MARSTEK_CONTROL, deviceId: 'venus',
    })],
    ['a hand-back', (transport: DeviceTransport) => transport.releaseStorageControl({
      kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target,
    })],
  ])('confirms %s run on the app\'s cards with the next read of every device', async (_label, send) => {
    const { transport } = await setup([
      buildMarstekConnectorBatteryDevice({ id: 'venus' }), buildMarstekConnectorBatteryDevice({ id: 'second-battery' }),
    ], MARSTEK_CARDS);
    expect(transport.hasCommandAwaitingRead()).toBe(false);

    await send(transport);

    expect(transport.hasCommandAwaitingRead()).toBe(true);
    const get = vi.mocked(mockHomeyInstance.api.get);
    get.mockClear();
    await transport.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });
    const reads = get.mock.calls.map(([path]) => path).filter((path) => path.startsWith('manager/devices/device'));
    // The app's cards act on whatever device the app drives: every device is read, not only the battery.
    expect(reads).toEqual(['manager/devices/device/venus', 'manager/devices/device/second-battery']);
    expect(transport.hasCommandAwaitingRead()).toBe(false);
  });

  it.each([
    { id: 'venus', device: buildMarstekConnectorBatteryDevice({ id: 'venus' }), cards: MARSTEK_CARDS,
      control: MARSTEK_CONTROL, countdown: 'seconds', expected: 97, quantum: 1000 },
    { id: 'luna', device: buildHuaweiLuna2000Device({ id: 'luna', maxChargePowerW: 5000, maxDischargePowerW: 4000 }),
      cards: HUAWEI_CARDS, control: HUAWEI_CONTROL, countdown: 'duration', expected: 1, quantum: 60_000 },
  ])('limits both forced directions on $id to the live price window at the public action',
    async ({ id, device, cards, control, countdown, expected, quantum }) => {
      const { transport, runs } = await setup([device], cards);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      for (const watts of [1000, -1000]) {
        const receipt = await transport.requestStoragePower({ kind: 'storage_power', deviceId: id, control, setpointW: watts,
          validUntilMs: now + 99_000 });
        expect(receipt).toEqual({ kind: 'written', setpointW: watts, leaseEndsAtMs: now + expected * quantum });
        await expect(transport.requestStoragePower({ kind: 'storage_power', deviceId: id, control, setpointW: watts,
          validUntilMs: now + quantum })).rejects.toThrow('window ended');
      }
      expect(runs().map(([, action]) => action.args[countdown])).toEqual([expected, expected]);
    });

  it('only watches a battery whose app actions need a Homey API key none is saved for', async () => {
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'homey_api_key_missing' });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 500 }))
      .rejects.toThrow();
    expect(runs()).toEqual([]);
  });

  it('only watches a battery whose saved key is denied permission, and its hand-back still runs', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);
    await transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 500 });
    vi.spyOn(transport.chargingAccess, 'status').mockReturnValue({ configured: true, state: 'permission_denied' });
    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target });
    expect(runs().at(-1)?.[1].cardId).toBe(`${MARSTEK_APP}:marstek_auto_mode`);
  });

  it('rechecks denied access on device observations before admitting a normal command', async () => {
    const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
    const { transport, runs } = await setup([battery], MARSTEK_CARDS);
    const status = vi.spyOn(transport.chargingAccess, 'status')
      .mockReturnValue({ configured: true, state: 'permission_denied' });
    let finish!: () => void;
    const check = vi.spyOn(transport.chargingAccess, 'check').mockImplementation(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      const ready = { configured: true, state: 'ready' as const };
      status.mockReturnValue(ready);
      return ready;
    });
    const { owner } = claimOwner(transport);
    transport.batteryAppActions.observeDevices([battery.toHomeyApiDevice() as HomeyDeviceLike], 1000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(owner.admitClaim('venus')).toEqual({ status: 'refused', reason: 'not_drivable' });
    expect(runs()).toEqual([]);

    const pending = transport.chargingAccess.retryDeniedAccess(1000);
    finish();
    await pending;
    expect(transport.readBatteryControl('venus').kind).toBe('app_actions');
    expect(owner.admitClaim('venus')).toEqual({ status: 'admitted' });
    expect(runs()).toEqual([]);
  });

  it('fails closed on a missing card: the battery is observe-only and no card runs', async () => {
    const { transport, runs } = await setup(
      [buildMarstekConnectorBatteryDevice({ id: 'venus' })], [`${MARSTEK_APP}:marstek_passive_mode`],
    );

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 500 }))
      .rejects.toThrow('unavailable');
    await expect(transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target }))
      .rejects.toThrow('unavailable');
    expect(runs()).toEqual([]);
  });

  it('only watches a battery whose command card is missing, and its hand-back still runs', async () => {
    const { transport, runs } = await setup(
      [buildMarstekConnectorBatteryDevice({ id: 'venus' })], [`${MARSTEK_APP}:marstek_auto_mode`],
    );

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 500 }))
      .rejects.toThrow('action_card_missing:marstek_passive_mode');
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target });

    expect(runs()).toEqual([
      ['venus', { ownerUri: MARSTEK_APP, cardId: `${MARSTEK_APP}:marstek_auto_mode`, args: { device: { id: 'venus' } } }],
    ]);
  });

  it('reads the card inventory again a minute after a read that lacked a bound battery\'s card', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const cards = [`${MARSTEK_APP}:marstek_auto_mode`];
      const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
      const { transport } = await setup([battery], cards);
      const inventoryReads = () => vi.mocked(mockHomeyInstance.api.get).mock.calls
        .filter(([path]) => path === 'manager/flow/flowcardaction').length;
      expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
      const readsBefore = inventoryReads();
      const raw = [battery.toHomeyApiDevice() as HomeyDeviceLike];

      transport.batteryAppActions.observeDevices(raw, Date.now() + CARD_INVENTORY_RETRY_MS - 1);
      expect(inventoryReads()).toBe(readsBefore);
      // The app finished starting: its passive-mode card is installed now.
      cards.push(`${MARSTEK_APP}:marstek_passive_mode`);
      transport.batteryAppActions.observeDevices(raw, Date.now() + CARD_INVENTORY_RETRY_MS);
      await vi.waitFor(() => expect(transport.readBatteryControl('venus')).toMatchObject({ kind: 'app_actions' }));
      expect(inventoryReads()).toBe(readsBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  const warnLogger = () => {
    const warn = vi.fn();
    const logger: Logger = { ...loggerMock, structuredLog: { ...loggerMock.structuredLog, warn } as Logger['structuredLog'] };
    const unavailableWarnings = () => warn.mock.calls
      .map(([event]) => event as { event?: string; reasonCode?: string })
      .filter(({ event }) => event === 'home_battery_actions_unavailable');
    return { logger, unavailableWarnings };
  };

  // After a Homey restart every device arrives with its capability entries
  // missing while its app starts, and the app registers its cards a moment
  // later. Nothing is known about the cards yet, so nothing is reported.
  it('reads a battery whose app is still starting as not observed, without a missing-card warning', async () => {
    const { logger, unavailableWarnings } = warnLogger();
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], [], {
      logger, rawRead: (device) => ({ ...device, capabilitiesObj: {} }),
    });

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'unobserved', cause: 'unknown' });
    expect(unavailableWarnings()).toEqual([]);
    expect(runs()).toEqual([]);
  });

  // At boot a battery's snapshot can stand before its first read arrives. A
  // battery PELS has not read is not one it cannot drive: boot recovery waits.
  it('reads a battery whose first read has not arrived as not observed, without a warning', async () => {
    const { logger, unavailableWarnings } = warnLogger();
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS, { logger });
    vi.spyOn(TransportSnapshotStore.prototype, 'getTrackedRawDevice').mockReturnValue(undefined);

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'unobserved', cause: 'unknown' });
    expect(unavailableWarnings()).toEqual([]);
    expect(runs()).toEqual([]);
  });

  // A Marstek whose Local API is off: its app lists the battery's readings and
  // fills none, for as long as it runs. Its owner is told why PELS only watches it.
  it('reads a battery whose app lists its readings with no value as not reporting', async () => {
    const { logger, unavailableWarnings } = warnLogger();
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], [], {
      logger,
      rawRead: (device) => ({
        ...device,
        capabilitiesObj: Object.fromEntries(Object.entries(device.capabilitiesObj)
          .map(([id, entry]) => [id, { ...entry, value: null }])),
      }),
    });

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'unobserved', cause: 'local_api_off' });
    expect(unavailableWarnings()).toEqual([]);
    expect(runs()).toEqual([]);
  });

  it('only watches a Marstek on its Bluetooth driver, saying the local driver is the one PELS controls', async () => {
    const { transport, runs } = await setup([buildMarstekBluetoothBatteryDevice({ id: 'ble' })], MARSTEK_CARDS);

    expect(transport.readBatteryControl('ble')).toEqual({ kind: 'observe_only', cause: 'controlled_through_local_device' });
    expect(runs()).toEqual([]);
  });

  it('reports a missing card only once a later inventory read still lacks it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { logger, unavailableWarnings } = warnLogger();
      const battery = buildMarstekConnectorBatteryDevice({ id: 'venus' });
      const { transport, runs } = await setup([battery], [`${MARSTEK_APP}:marstek_passive_mode`], { logger });

      expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
      expect(unavailableWarnings()).toEqual([]);

      vi.setSystemTime(Date.now() + CARD_INVENTORY_RETRY_MS);
      transport.batteryAppActions.observeDevices([battery.toHomeyApiDevice() as HomeyDeviceLike], Date.now());
      await transport.batteryAppActions.refreshCards();
      expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
      expect(transport.readBatteryControl('venus')).toEqual({ kind: 'observe_only', cause: 'other' });
      expect(unavailableWarnings()).toEqual([
        expect.objectContaining({ reasonCode: 'action_card_missing:marstek_auto_mode' }),
      ]);
      expect(runs()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a battery as not observed yet until the card inventory has been read', async () => {
    setMockDrivers({ batteries: new MockDriver('batteries', [buildMarstekConnectorBatteryDevice({ id: 'venus' })]) });
    const original = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path === 'manager/flow/flowcardaction') throw new Error('Homey busy');
      return original(path);
    });
    const transport = createTestDeviceTransport(homeyMock, loggerMock);
    await seedTransportDevices(transport, [buildMarstekConnectorBatteryDevice({ id: 'venus' }).toHomeyApiDevice() as HomeyDeviceLike]);
    await transport.batteryAppActions.refreshCards();

    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'unobserved', cause: 'unknown' });
  });

  it('refuses a claim-value hand-back for a battery driven through its app\'s actions', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);

    await expect(transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'claim_capability', restoreClaimValue: 'x' }))
      .rejects.toThrow('does not match');
    expect(runs()).toEqual([]);
  });

  it('logs each change of the EMS mode a Sigenergy plant reports, once', async () => {
    const info = vi.fn();
    const logger: Logger = { ...loggerMock, structuredLog: { ...loggerMock.structuredLog, info } as Logger['structuredLog'] };
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const { transport } = await setup([battery, plant], SIGENERGY_CARDS, { logger });
    const modeEvents = () => info.mock.calls.map(([event]) => event as Record<string, unknown>)
      .filter((event) => event.event === 'home_battery_control_mode_changed');

    transport.readBatteryControl('sigen');
    transport.readBatteryControl('sigen');
    plant.setActualCapabilityValue('ems_work_mode', 'Remote EMS', { emitCapabilityEvent: false, emitDeviceUpdate: false });
    await seedTransportDevices(transport, [battery, plant].map((device) => device.toHomeyApiDevice() as HomeyDeviceLike));
    expect(transport.readBatteryControl('sigen')).toMatchObject({ controlMode: { kind: 'homey' } });

    expect(modeEvents()).toEqual([
      { event: 'home_battery_control_mode_changed', deviceId: 'sigen', controlMode: 'AI mode', previousControlMode: null },
      { event: 'home_battery_control_mode_changed', deviceId: 'sigen', controlMode: 'homey', previousControlMode: 'AI mode' },
    ]);
  });

  it('drives a Sigenergy battery through its plant\'s cards, in kW, as an ordered sequence', async () => {
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const { transport, runs } = await setup([battery, plant], SIGENERGY_CARDS);

    expect(transport.readBatteryControl('sigen')).toEqual({
      kind: 'app_actions',
      target: SIGENERGY_CONTROL.target,
      range: { minW: -5000, maxW: 5000, stepW: 100, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function), pacing: { kind: 'unpaced' }, ownModeBalancesMeter: false, controlMode: { kind: 'own', mode: 'AI mode' },
    });
    expect(keepAlives(transport, 'sigen')).toEqual([{ kind: 'none' }, { kind: 'none' }, { kind: 'none' }]);
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SIGENERGY_CONTROL, deviceId: 'sigen', setpointW: -1234 }))
      .resolves.toEqual({ kind: 'written', setpointW: -1200 });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'sigen', handBack: 'app_actions', target: SIGENERGY_CONTROL.target });

    const plantCard = (actionId: string, args: Record<string, unknown> = {}): [string, HomeyFlowAction] => [
      'sigen', { ownerUri: SIGENERGY_APP, cardId: `${SIGENERGY_APP}:${actionId}`, args: { device: { id: 'plant' }, ...args } },
    ];
    expect(runs()).toEqual([
      plantCard('set_ess_max_discharge_power', { power: 1.2 }),
      plantCard('set_remote_ems_control_mode', { mode: '6' }),
      plantCard('set_remote_ems', { state: 'off' }),
      plantCard('remove_ess_charge_limit'),
      plantCard('remove_ess_discharge_limit'),
    ]);
  });

  it.each(['ratings', 'shared', 'ambiguous', 'missing', 'replacement'])('hands back the original Sigenergy plant after %s resolution degrades', async (failure) => {
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const { transport, runs } = await setup([battery, plant], SIGENERGY_CARDS);
    await transport.requestStoragePower({ kind: 'storage_power', control: SIGENERGY_CONTROL, deviceId: 'sigen', setpointW: -1000 });
    const batteryRaw = battery.toHomeyApiDevice() as HomeyDeviceLike;
    const plantRaw = plant.toHomeyApiDevice() as HomeyDeviceLike;
    const devices = [batteryRaw, plantRaw];
    if (failure === 'ratings') plantRaw.settings = {};
    if (failure === 'shared') devices.push({ ...batteryRaw, id: 'second-battery' });
    if (failure === 'ambiguous') devices.push({ ...plantRaw, id: 'second-plant' });
    if (failure === 'missing') devices.pop();
    if (failure === 'replacement') devices[1] = { ...plantRaw, id: 'replacement-plant' };
    await seedTransportDevices(transport, devices);

    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SIGENERGY_CONTROL, deviceId: 'sigen', setpointW: 1000 }))
      .rejects.toThrow();
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'sigen', handBack: 'app_actions', target: SIGENERGY_CONTROL.target });
    expect(runs().at(-3)).toEqual(['sigen', {
      ownerUri: SIGENERGY_APP, cardId: `${SIGENERGY_APP}:set_remote_ems`,
      args: { device: { id: 'plant' }, state: 'off' },
    }]);
  });

  it.each([null, undefined, 'unreadable', 42])('retains the last card inventory after a malformed envelope: %s', async (raw) => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);
    await transport.requestStoragePower({ kind: 'storage_power', control: MARSTEK_CONTROL, deviceId: 'venus', setpointW: 500 });
    vi.mocked(mockHomeyInstance.api.get).mockResolvedValueOnce(raw);
    await transport.batteryAppActions.refreshCards();
    expect(transport.readBatteryControl('venus').kind).toBe('app_actions');
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'venus', handBack: 'app_actions', target: MARSTEK_CONTROL.target });
    expect(runs().at(-1)?.[1].cardId).toBe(`${MARSTEK_APP}:marstek_auto_mode`);
  });

  it('drops the recorded Sigenergy claim without a write after a restart with only a replacement plant', async () => {
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const first = await setup([battery, plant], SIGENERGY_CARDS);
    const { owner, actuator } = claimOwner(first.transport);
    await owner.dispatchSetpoint('sigen', async (control) => {
      expect(mockHomeyInstance.settings.get(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}sigen`))
        .toMatchObject({ target: SIGENERGY_CONTROL.target });
      const result = await actuator.apply({ kind: 'storage_power', deviceId: 'sigen', setpointW: -1000, control });
      return result.requested && result.kind === 'storage_power' ? result.requestedSetpointW : 'skipped';
    });
    vi.restoreAllMocks();
    const replacement = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'replacement' });
    const restarted = await setup([replacement.battery, replacement.plant], SIGENERGY_CARDS);
    const recovered = claimOwner(restarted.transport).owner;
    recovered.onSnapshotCommitted({ entries: [] });
    await vi.waitFor(() => expect(mockHomeyInstance.settings.get(`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}sigen`)).toBeNull());
    expect(restarted.runs()).toEqual([]);
  });

  it.each(['unknown vendor rating', 'missing cleanup card'])('turns remote EMS off and retries the price-only cleanup after %s', async (failure) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const cards = [...SIGENERGY_CARDS];
    const { transport, runs } = await setup([battery, plant], cards);
    const { owner, actuator } = claimOwner(transport);
    const key = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}sigen`;
    await owner.dispatchSetpoint('sigen', async (control) => {
      const result = await actuator.apply({ kind: 'storage_power', deviceId: 'sigen', setpointW: -1000, control });
      return result.requested && result.kind === 'storage_power' ? result.requestedSetpointW : 'skipped';
    });
    const plantRaw = plant.toHomeyApiDevice() as HomeyDeviceLike;
    await seedTransportDevices(transport, [battery.toHomeyApiDevice() as HomeyDeviceLike, { ...plantRaw, settings: {} }]);
    if (failure === 'missing cleanup card') {
      cards.splice(cards.indexOf(`${SIGENERGY_APP}:remove_ess_charge_limit`), 1);
      await transport.batteryAppActions.refreshCards();
    } else {
      vi.mocked(transport.chargingAccess.runAction).mockImplementation(async (_id, action) => {
        if (action.cardId.endsWith(':remove_ess_charge_limit')) throw new Error('Rated charging power not known yet');
      });
    }
    expect(transport.readBatteryControl('sigen')).toEqual({ kind: 'observe_only', cause: 'other' });
    await expect(owner.releaseClaim('sigen', 'idle')).resolves.toBe('not_released');
    expect(runs()[2]?.[1]).toEqual({
      ownerUri: SIGENERGY_APP, cardId: `${SIGENERGY_APP}:set_remote_ems`,
      args: { device: { id: 'plant' }, state: 'off' },
    });
    expect(mockHomeyInstance.settings.get(key)).toMatchObject({ target: SIGENERGY_CONTROL.target });

    cards.splice(0, cards.length, ...SIGENERGY_CARDS);
    await transport.batteryAppActions.refreshCards();
    vi.mocked(transport.chargingAccess.runAction).mockResolvedValue(undefined);
    vi.setSystemTime(Date.now() + BATTERY_RELEASE_RETRY_BACKOFF_MS[0]);
    await expect(owner.releaseClaim('sigen', 'idle')).resolves.toBe('released');
    expect(runs().slice(-3).map(([, action]) => action.cardId)).toEqual([
      `${SIGENERGY_APP}:set_remote_ems`, `${SIGENERGY_APP}:remove_ess_charge_limit`,
      `${SIGENERGY_APP}:remove_ess_discharge_limit`,
    ]);
    expect(mockHomeyInstance.settings.get(key)).toBeNull();
    vi.useRealTimers();
  });

  it.each(['plant', 'replacement'])('drops a legacy claim at boot without a write, with current plant %s', async (plantId) => {
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId });
    const { transport, runs } = await setup([battery, plant], SIGENERGY_CARDS);
    const key = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}sigen`;
    mockHomeyInstance.settings.set(key, { handBack: 'app_actions', claimedAtMs: 1 });
    const { owner } = claimOwner(transport);
    owner.onSnapshotCommitted({ entries: [] });
    await vi.waitFor(() => expect(mockHomeyInstance.settings.get(key)).toBeNull());

    expect(runs()).toEqual([]);
    const removeKey = vi.fn();
    await expect(owner.stopBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(removeKey).toHaveBeenCalledOnce();
  });

  it('drops a legacy self-target claim at boot without a write', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);
    const key = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`;
    mockHomeyInstance.settings.set(key, { handBack: 'app_actions', claimedAtMs: 1 });
    const { owner } = claimOwner(transport);
    owner.onSnapshotCommitted({ entries: [] });
    await vi.waitFor(() => expect(mockHomeyInstance.settings.get(key)).toBeNull());
    expect(runs()).toEqual([]);
  });

  // Nothing about an unreachable battery can keep a record that owes nothing:
  // the read itself removes it, before any hand-back would wait for the battery.
  it('removes a legacy claim of an offline battery at boot, and claims the battery once it reports', async () => {
    const { transport, runs } = await setup([buildMarstekConnectorBatteryDevice({ id: 'venus' })], MARSTEK_CARDS);
    const offline = vi.spyOn(TransportSnapshotStore.prototype, 'getTrackedRawDevice').mockReturnValue(undefined);
    expect(transport.readBatteryControl('venus')).toEqual({ kind: 'unobserved', cause: 'unknown' });
    const key = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}venus`;
    mockHomeyInstance.settings.set(key, { handBack: 'app_actions', claimedAtMs: 1, releasePending: true });
    const { owner, actuator } = claimOwner(transport);
    owner.onSnapshotCommitted({ entries: [] });

    expect(mockHomeyInstance.settings.get(key)).toBeNull();
    expect(owner.readStorageClaimHeld('venus')).toBe(false);
    const removeKey = vi.fn();
    await expect(owner.stopBeforeHomeyApiKeyRemoval(removeKey)).resolves.toBe('removed');
    expect(removeKey).toHaveBeenCalledOnce();
    expect(runs()).toEqual([]);

    offline.mockRestore();
    await expect(owner.dispatchSetpoint('venus', async (control) => {
      const result = await actuator.apply({ kind: 'storage_power', deviceId: 'venus', setpointW: -500, control });
      return result.requested && result.kind === 'storage_power' ? result.requestedSetpointW : 'skipped';
    })).resolves.toMatchObject({ status: 'dispatched' });
    expect(mockHomeyInstance.settings.get(key)).toMatchObject({ handBack: 'app_actions', target: MARSTEK_CONTROL.target });
  });

  it('stops a sequence at the step that failed', async () => {
    const { battery, plant } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const { transport, runs } = await setup([battery, plant], SIGENERGY_CARDS);
    vi.mocked(transport.chargingAccess.runAction).mockRejectedValueOnce(new Error('plant offline'));

    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SIGENERGY_CONTROL, deviceId: 'sigen', setpointW: -1000 }))
      .rejects.toThrow('plant offline');
    expect(runs().map(([, action]) => action.cardId)).toEqual([`${SIGENERGY_APP}:set_ess_max_discharge_power`]);
  });

  it('waits to resolve a Sigenergy hand-back while its plant is not in Homey', async () => {
    const { battery } = buildSigenergyDevices({ batteryId: 'sigen', plantId: 'plant' });
    const { transport } = await setup([battery], SIGENERGY_CARDS);

    expect(transport.readBatteryControl('sigen')).toEqual({ kind: 'unobserved', cause: 'unknown' });
  });
  it('bounds local Zendure set-power without a known model to 800 W in the app\'s sign, keeping only a charge alive', async () => {
    const { transport, runs } = await setup([buildZendureLocalBatteryDevice({ id: 'zendure' })], [`${ZENDURE_APP}:set-power`]);

    expect(transport.readBatteryControl('zendure')).toEqual({
      kind: 'app_actions',
      target: ZENDURE_CONTROL.target,
      range: { minW: -800, maxW: 800, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function), pacing: { kind: 'unpaced' }, ownModeBalancesMeter: false, controlMode: { kind: 'unreported' },
    });
    // The app's idle poll drops a charge; a discharge and the 0 W hold stand until the next command.
    expect(keepAlives(transport, 'zendure')).toEqual([
      { kind: 'resend', everyMs: 30_000 }, { kind: 'none' }, { kind: 'none' },
    ]);
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: ZENDURE_CONTROL, deviceId: 'zendure', setpointW: 900 }))
      .resolves.toEqual({ kind: 'written', setpointW: 800 });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: ZENDURE_CONTROL, deviceId: 'zendure', setpointW: -3000 }))
      .resolves.toEqual({ kind: 'written', setpointW: -800 });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'zendure', handBack: 'app_actions', target: ZENDURE_CONTROL.target });

    const setPower = (power: number): [string, HomeyFlowAction] => [
      'zendure', { ownerUri: ZENDURE_APP, cardId: `${ZENDURE_APP}:set-power`, args: { device: { id: 'zendure' }, power } },
    ];
    expect(runs()).toEqual([setPower(-800), setPower(800), setPower(0)]);
  });

  it('ranges local Zendure set-power by the model in its model_name setting', async () => {
    const battery = buildZendureLocalBatteryDevice({ id: 'zendure', modelName: 'SolarFlow 800 Pro' });
    const { transport, runs } = await setup([battery], [`${ZENDURE_APP}:set-power`]);

    expect(transport.readBatteryControl('zendure')).toMatchObject({
      range: { minW: -800, maxW: 2000, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
    });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: ZENDURE_CONTROL, deviceId: 'zendure', setpointW: 1800 }))
      .resolves.toEqual({ kind: 'written', setpointW: 1800 });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: ZENDURE_CONTROL, deviceId: 'zendure', setpointW: -1800 }))
      .resolves.toEqual({ kind: 'written', setpointW: -800 });

    const setPower = (power: number): [string, HomeyFlowAction] => [
      'zendure', { ownerUri: ZENDURE_APP, cardId: `${ZENDURE_APP}:set-power`, args: { device: { id: 'zendure' }, power } },
    ];
    expect(runs()).toEqual([setPower(-1800), setPower(800)]);
  });

  it('drives a Fronius GEN24 on a 300 W grid, paced, through the app\'s charge, discharge, pause and reset cards', async () => {
    const battery = buildFroniusGen24BatteryDevice({ id: 'gen24', maxBatteryKw: 5 });
    const { transport, runs } = await setup([battery], FRONIUS_CARDS);

    expect(transport.readBatteryControl('gen24')).toEqual({
      kind: 'app_actions',
      target: FRONIUS_CONTROL.target,
      range: { minW: -4800, maxW: 4800, stepW: 300, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function), pacing: { kind: 'paced', importRaisingIntervalMs: 300_000, minimumIntervalMs: 0 }, ownModeBalancesMeter: false, controlMode: { kind: 'unreported' },
    });
    const holds = { kind: 'none' };
    expect(keepAlives(transport, 'gen24')).toEqual([holds, holds, holds]);
    const request = (setpointW: number) => transport.requestStoragePower(
      { kind: 'storage_power', control: FRONIUS_CONTROL, deviceId: 'gen24', setpointW },
    );
    await expect(request(1000)).resolves.toEqual({ kind: 'written', setpointW: 900 });
    await expect(request(-1300)).resolves.toEqual({ kind: 'written', setpointW: -1200 });
    await expect(request(0)).resolves.toEqual({ kind: 'written', setpointW: 0 });
    await transport.releaseStorageControl(
      { kind: 'storage_release', deviceId: 'gen24', handBack: 'app_actions', target: FRONIUS_CONTROL.target },
    );

    const card = (actionId: string, args: Record<string, unknown> = {}): [string, HomeyFlowAction] => [
      'gen24', { ownerUri: FRONIUS_APP, cardId: `${FRONIUS_APP}:${actionId}`, args: { device: { id: 'gen24' }, ...args } },
    ];
    expect(runs()).toEqual([
      card('set_charge_kw', { power: 900 }), card('force_discharge_kw', { power: 1200 }), card('pause_battery'),
      card('reset_control'),
    ]);
  });

  it('drives a LUNA2000 through forced runs kept alive at a third of their 10 minutes, and stops them to hand back', async () => {
    const battery = buildHuaweiLuna2000Device({ id: 'luna', maxChargePowerW: 5000, maxDischargePowerW: 4000 });
    const { transport, runs } = await setup([battery], HUAWEI_CARDS);

    expect(transport.readBatteryControl('luna')).toEqual({
      kind: 'app_actions',
      target: HUAWEI_CONTROL.target,
      forcedLeases: { charge: { quantumMs: 60_000, maximumMs: 600_000 }, discharge: { quantumMs: 60_000, maximumMs: 600_000 } },
      range: { minW: -4000, maxW: 5000, stepW: 100, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function), pacing: { kind: 'unpaced' }, ownModeBalancesMeter: false, controlMode: { kind: 'unreported' },
    });
    const resend = { kind: 'resend', everyMs: 200_000 };
    expect(keepAlives(transport, 'luna')).toEqual([resend, resend, resend]);
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: HUAWEI_CONTROL, deviceId: 'luna', setpointW: -1234 }))
      .resolves.toEqual({ kind: 'written', setpointW: -1200 });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: HUAWEI_CONTROL, deviceId: 'luna', setpointW: 0 }))
      .resolves.toEqual({ kind: 'written', setpointW: 0 });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'luna', handBack: 'app_actions', target: HUAWEI_CONTROL.target });

    const card = (actionId: string, args: Record<string, unknown> = {}): [string, HomeyFlowAction] => [
      'luna', { ownerUri: HUAWEI_APP, cardId: `${HUAWEI_APP}:${actionId}`, args: { device: { id: 'luna' }, ...args } },
    ];
    expect(runs()).toEqual([
      card('luna2000_start_force_discharge_duration', { power: 1200, duration: 10 }),
      card('luna2000_start_force_charge_duration', { power: 0, duration: 10 }),
      card('luna2000_stop_force_charge_discharge'),
    ]);
  });

  it('only watches a LUNA2000 whose max powers the app has not read yet, or without its stop card', async () => {
    const unread = await setup([buildHuaweiLuna2000Device({ id: 'luna', maxChargePowerW: 0 })], HUAWEI_CARDS);
    expect(unread.transport.readBatteryControl('luna')).toEqual({ kind: 'observe_only', cause: 'other' });
    vi.restoreAllMocks();

    const noStop = await setup([buildHuaweiLuna2000Device({ id: 'luna' })], HUAWEI_CARDS.slice(0, 2));
    expect(noStop.transport.readBatteryControl('luna')).toEqual({ kind: 'observe_only', cause: 'other' });
    await expect(noStop.transport.requestStoragePower({ kind: 'storage_power', control: HUAWEI_CONTROL, deviceId: 'luna', setpointW: 500 }))
      .rejects.toThrow('unavailable');
    expect(noStop.runs()).toEqual([]);
  });

  it('drives a SolaX battery through its inverter\'s RAM cards, kept alive at a third of their timeout', async () => {
    const { battery, inverter } = buildSolaxDevices({
      batteryId: 'solax', inverterId: 'inverter', inverterDriver: 'solax_modbus_x3_ultra',
    });
    const { transport, runs } = await setup([battery, inverter], SOLAX_CARDS);

    expect(transport.readBatteryControl('solax')).toEqual({
      kind: 'app_actions',
      target: SOLAX_CONTROL.target,
      range: { minW: -30_000, maxW: 30_000, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
      keepAliveFor: expect.any(Function), pacing: { kind: 'unpaced' }, ownModeBalancesMeter: false, controlMode: { kind: 'unreported' },
    });
    const resend = { kind: 'resend', everyMs: 100_000 };
    expect(keepAlives(transport, 'solax')).toEqual([resend, resend, resend]);
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SOLAX_CONTROL, deviceId: 'solax', setpointW: 2500 }))
      .resolves.toEqual({ kind: 'written', setpointW: 2500 });
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SOLAX_CONTROL, deviceId: 'solax', setpointW: -1800 }))
      .resolves.toEqual({ kind: 'written', setpointW: -1800 });
    await transport.releaseStorageControl({ kind: 'storage_release', deviceId: 'solax', handBack: 'app_actions', target: SOLAX_CONTROL.target });

    const card = (actionId: string, args: Record<string, unknown> = {}): [string, HomeyFlowAction] => [
      'solax', { ownerUri: SOLAX_APP, cardId: `${SOLAX_APP}:${actionId}`, args: { device: { id: 'inverter' }, ...args } },
    ];
    expect(runs()).toEqual([
      card('set_remote_control_power_ram_ultra', { mode: '4', power: 2500, timeout: 300 }),
      card('set_remote_control_power_ram_ultra', { mode: '4', power: -1800, timeout: 300 }),
      card('disable_remote_control_ram_ultra'),
    ]);
  });

  it('only watches a SolaX battery whose inverter has no remote control, and runs nothing', async () => {
    const { battery, inverter } = buildSolaxDevices({
      batteryId: 'solax', inverterId: 'inverter', inverterDriver: 'solax_modbus_g3',
    });
    const { transport, runs } = await setup([battery, inverter], SOLAX_CARDS);
    expect(transport.readBatteryControl('solax').kind).not.toBe('app_actions');
    await expect(transport.requestStoragePower({ kind: 'storage_power', control: SOLAX_CONTROL, deviceId: 'solax', setpointW: 500 }))
      .rejects.toThrow('unavailable');
    expect(runs()).toEqual([]);
  });
});

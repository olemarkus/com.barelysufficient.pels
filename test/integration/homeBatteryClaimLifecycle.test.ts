// Claim, stop and price-only hand-back through the battery owner, actuator and transport.
// The SDK seam is simulated and specs send capability reports explicitly.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Homey from 'homey';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { HomeBatteryControlOwner } from '../../lib/battery/batteryControlOwner';
import { BatteryManagedSettings } from '../../lib/battery/batteryControlSettings';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import { BATTERY_CONTROL_DEVICES, PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import {
  buildAnkerSolixBatteryDevice,
  buildSetpointBatteryDevice,
  buildZinvoltBatteryDevice,
} from '../helpers/homeBatteryMock';
import { mockHomeyInstance, resetMockHomey, MockDriver, setMockDrivers, type MockDevice } from '../mocks/homey';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import { captureLogger } from '../utils/loggerCapture';

const homeyMock = mockHomeyInstance as unknown as Homey.App;
const noop = (): void => undefined;
const loggerMock: Logger = {
  log: noop,
  error: noop,
  structuredLog: { info: noop, error: noop, debug: noop, warn: noop } as unknown as Logger['structuredLog'],
};
const BATTERY = 'battery-1';
const CLAIM_KEY = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${BATTERY}`;

const unusedWrite = (): Promise<never> => Promise.reject(new Error('Only storage intents in this spec'));

const setup = async (
  device: MockDevice = buildSetpointBatteryDevice({ id: BATTERY, claimValue: 'anti_feed', targetPowerW: 0 }),
) => {
  setMockDrivers({ batteries: new MockDriver('batteries', [device]) });
  const settings = mockHomeyInstance.settings;
  const managed = new BatteryManagedSettings(settings);
  // The app's managed filter: active, and asking the battery's Managed toggle.
  const transport: DeviceTransport = createTestDeviceTransport(homeyMock, loggerMock, {
    settings: {
      isManaged: (deviceId: string) => managed.isManaged(deviceId),
    },
    batteryManaged: { isManaged: (deviceId: string) => managed.isManaged(deviceId) },
  });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, [device.toHomeyApiDevice() as HomeyDeviceLike]);
  const actuator = createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
    canTurnOnDevice: () => false,
    resolveTemperatureTarget: (_deviceId, desired) => desired,
    requestBinaryControl: unusedWrite,
    requestTemperatureTarget: unusedWrite,
    requestSteppedLoadStep: unusedWrite,
    requestStoragePower: (command) => transport.requestStoragePower(command),
    requestStorageOwnMode: (command) => transport.requestStorageOwnMode(command),
    releaseStorageControl: (command) => transport.releaseStorageControl(command),
  });
  const owner = new HomeBatteryControlOwner(
    settings,
    managed,
    actuator,
    transport,
    { readMembership: () => 'main', isPowerLimitEnabled: () => true },
    () => false,
    () => false,
  );
  const sdkPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const put = vi.spyOn(mockHomeyInstance.api, 'put');
  const writes = (): Array<[string, unknown]> => put.mock.calls.map(([path, body]) => [
    path.replace(`manager/devices/device/${BATTERY}/capability/`, ''),
    (body as { value?: unknown } | undefined)?.value,
  ]);
  /** The executor's serialized claim-and-write path through the real actuator. */
  const command = async (setpointW: number) => {
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'admitted' });
    await owner.dispatchSetpoint(BATTERY, async (control) => {
      const outcome = await actuator.apply({ kind: 'storage_power', deviceId: BATTERY, setpointW, control });
      return outcome.requested && outcome.kind === 'storage_power' ? outcome.requestedSetpointW : 'skipped';
    });
  };
  return { device, owner, settings, writes, command, transport, put, sdkPut };
};

describe('home battery claim, stop and hand-back through the real transport', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(Date.now() + 60_000);
    resetMockHomey();
    mockHomeyInstance.settings.set('capacity_limit_kw', 10);
    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('finishes an in-flight claim, then stops commanding an opted-out battery without a write', async () => {
    const { device, owner, settings, writes, command, put, sdkPut } = await setup();
    let finish!: () => void;
    put.mockImplementationOnce(async (path, body) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return sdkPut(path, body);
    });
    const pending = command(1500);
    await vi.advanceTimersByTimeAsync(0);
    owner.setControlEnabled(BATTERY, false);
    finish();
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(writes()).toEqual([['target_power_mode', 'homey'], ['target_power', 1500]]);
    expect(device.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it('stops commanding a battery opted out through the Managed map: it keeps its last setpoint', async () => {
    const { device, owner, settings, writes, command } = await setup();

    await command(1500);
    expect(settings.get(CLAIM_KEY)).toMatchObject({ capabilityId: 'target_power_mode', previousValue: 'anti_feed' });
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await vi.advanceTimersByTimeAsync(0);

    expect(writes()).toEqual([['target_power_mode', 'homey'], ['target_power', 1500]]);
    expect(device.getActualCapabilityValue('target_power')).toBe(1500);
    expect(settings.get(CLAIM_KEY)).toBeNull();
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'control_disabled' });
  });

  it('drives a battery again once its owner turns control back on after a stop that wrote nothing', async () => {
    const { device, owner, settings, writes, command } = await setup();

    await command(1500);
    vi.setSystemTime(Date.now() + 5_000);
    await emitCapability(BATTERY, 'target_power_mode', 'homey');
    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(device.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(settings.get(CLAIM_KEY)).toBeNull();

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: true });
    owner.applyControlSettings();
    await command(-800);
    expect(writes()).toEqual([['target_power_mode', 'homey'], ['target_power', 1500], ['target_power', -800]]);
    expect(device.getActualCapabilityValue('target_power')).toBe(-800);
    expect(settings.get(CLAIM_KEY)).toMatchObject({ capabilityId: 'target_power_mode', previousValue: 'homey' });
  });

  it('keeps reading a battery turned Managed off on the realtime feed', async () => {
    const { owner, settings, command, transport } = await setup();
    await command(-800);

    settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    owner.applyControlSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.isManaged(BATTERY)).toBe(false);

    // The owner changes the mode in the battery's own app: the snapshot still sees it.
    await emitCapability(BATTERY, 'target_power_mode', 'manual');
    expect(transport.getSnapshotByDeviceId(BATTERY)?.batteryClaim?.value).toBe('manual');
  });

  it('reads the battery app\'s stale echo of its own mode after the claim as no takeover', async () => {
    const { owner, writes, command } = await setup();
    await command(1500);

    // The battery's app read its mode early in a poll, before PELS's claim
    // landed, and writes it back at the end; its next poll reports the claim.
    vi.setSystemTime(Date.now() + 2_000);
    await emitCapability(BATTERY, 'target_power_mode', 'anti_feed');
    owner.onSnapshotCommitted({ entries: [] });
    expect(owner.admitClaim(BATTERY)).toEqual({ status: 'refused', reason: 'claim_contested' });
    vi.setSystemTime(Date.now() + 5_000);
    await emitCapability(BATTERY, 'target_power_mode', 'homey');
    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    owner.onSnapshotCommitted({ entries: [] });

    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
    await command(1200);
    expect(writes().at(-1)).toEqual(['target_power', 1200]);
  });

  it('reads a hand-back that landed but reported failure as handed back, not as a takeover', async () => {
    const { owner, settings, command, put, sdkPut } = await setup();
    await command(-800);
    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);

    // The restore lands on the battery, but its answer never comes back.
    put.mockImplementation(async (path, body) => {
      const answer = await sdkPut(path, body);
      if (path.endsWith('/target_power_mode')) throw new HomeyRequestTimeoutError('PUT', path);
      return answer;
    });
    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    expect(settings.get(CLAIM_KEY)).not.toBeNull();

    const logs = captureLogger('info');
    vi.setSystemTime(Date.now() + 1_000);
    await emitCapability(BATTERY, 'target_power_mode', 'anti_feed');
    owner.onSnapshotCommitted({ entries: [] });

    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
    expect(settings.get(CLAIM_KEY)).toBeNull();
    expect(logs.findEvent('battery_control_released')).toMatchObject({
      deviceId: BATTERY, restoredClaimValue: 'anti_feed', recordRemoved: true,
    });
    logs.restore();
  });

  it('claims an Anker SOLIX and writes PELS\'s setpoints in its app\'s sign, where positive discharges', async () => {
    const { owner, settings, writes, command } = await setup(
      buildAnkerSolixBatteryDevice({ id: BATTERY, mode: 'self_consumption' }),
    );

    await command(1500);
    await command(-800);
    expect(settings.get(CLAIM_KEY)).toMatchObject({ capabilityId: 'target_power_mode', previousValue: 'self_consumption' });
    expect(await owner.releaseClaim(BATTERY, 'idle')).toBe('released');

    expect(writes()).toEqual([
      // Homey's echo confirms the claimed mode, so the second setpoint does not repeat it.
      ['target_power_mode', 'homey'], ['target_power', -1500],
      ['target_power', 800],
      ['target_power', 0], ['target_power_mode', 'self_consumption'],
    ]);
    expect(settings.get(CLAIM_KEY)).toBeNull();
  });

  it.each([
    { restart: false, previousMode: 'SELF_USE' },
    { restart: true, previousMode: 'SELF_USE' },
    { restart: true, previousMode: 'INACTIVE' },
  ])('retries a Zinvolt restore to $previousMode after an Inactive zero echo (restart=$restart)', async ({
    restart, previousMode,
  }) => {
    const device = buildZinvoltBatteryDevice({ id: BATTERY, mode: previousMode });
    const started = await setup(device);
    await started.command(-800);
    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    started.put.mockImplementation(async (path, body) => {
      if (path.endsWith('/target_power_mode')) throw new Error('Restore failed');
      const answer = await started.sdkPut(path, body);
      vi.setSystemTime(Date.now() + 1);
      device.setActualCapabilityValue('target_power_mode', 'INACTIVE', {
        emitCapabilityEvent: false, emitDeviceUpdate: false,
      });
      await emitCapability(BATTERY, 'target_power_mode', 'INACTIVE');
      return answer;
    });
    expect(await started.owner.releaseClaim(BATTERY, 'idle')).toBe('not_released');
    expect(started.settings.get(CLAIM_KEY)).toMatchObject({ previousValue: previousMode, releasePending: true });
    expect(device.getActualCapabilityValue('target_power')).toBe(0);
    expect(started.transport.getSnapshotByDeviceId(BATTERY)?.batteryClaim?.value).toBe('INACTIVE');

    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    if (restart) started.put.mockRestore();
    else started.put.mockClear().mockImplementation(started.sdkPut);
    const active = restart ? await setup(device) : started;
    active.owner.onSnapshotCommitted({ entries: [] });
    await vi.advanceTimersByTimeAsync(0);

    expect(active.owner.isManaged(BATTERY)).toBe(true);
    expect(active.owner.wasTakenOver(BATTERY)).toBe(false);
    expect(active.writes()).toEqual([
      ['target_power', 0], ['target_power_mode', previousMode],
    ]);
    expect(device.getActualCapabilityValue('target_power_mode')).toBe(previousMode);
    expect(active.settings.get(CLAIM_KEY)).toBeNull();
  });

  it('stops commanding a Zinvolt without a write when its first setpoint after an accepted claim fails', async () => {
    const device = buildZinvoltBatteryDevice({ id: BATTERY, mode: 'SELF_USE' });
    const { owner, settings, writes, command, put, sdkPut } = await setup(device);
    const failedSetpoint = new HomeyRequestTimeoutError('PUT', 'target_power');
    put.mockImplementation(async (path, body) => {
      const value = (body as { value?: unknown } | undefined)?.value;
      if (path.endsWith('/target_power') && value === -800) {
        vi.setSystemTime(Date.now() + 5_000);
        await emitCapability(BATTERY, 'target_power_mode', 'INACTIVE');
        throw failedSetpoint;
      }
      return sdkPut(path, body);
    });
    await expect(command(-800)).rejects.toBe(failedSetpoint);
    await vi.advanceTimersByTimeAsync(0);
    expect(writes()).toEqual([['target_power_mode', 'homey'], ['target_power', -800]]);
    expect(settings.get(CLAIM_KEY)).toBeNull();

    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    owner.onSnapshotCommitted({ entries: [] });
    expect(owner.isManaged(BATTERY)).toBe(true);
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
  });

  it('holds a Zinvolt at 0 W without its app reading Inactive, and still reads an owner\'s Inactive as a takeover', async () => {
    const { owner, writes, command } = await setup(buildZinvoltBatteryDevice({ id: BATTERY, mode: 'SELF_USE' }));

    await command(0);
    expect(writes()).toEqual([['target_power_mode', 'homey'], ['target_power', 10]]);

    // The Zinvolt app's next poll: an exact 0 W would report its own INACTIVE
    // mode; the 10 W it was written keeps it under Homey.
    const reportedMode = (targetPowerW: unknown) => (targetPowerW === 0 ? 'INACTIVE' : 'homey');
    vi.setSystemTime(Date.now() + 5_000);
    await emitCapability(BATTERY, 'target_power_mode', reportedMode(writes().at(-1)?.[1]));
    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    owner.onSnapshotCommitted({ entries: [] });
    expect(owner.wasTakenOver(BATTERY)).toBe(false);
    expect(owner.isManaged(BATTERY)).toBe(true);

    // The owner picks Inactive in the Zinvolt app while PELS holds the battery.
    await emitCapability(BATTERY, 'target_power_mode', 'INACTIVE');
    vi.setSystemTime(Date.now() + CONTROL_COMMAND_CONFIRMATION_MS);
    owner.onSnapshotCommitted({ entries: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.wasTakenOver(BATTERY)).toBe(true);
    expect(owner.isManaged(BATTERY)).toBe(false);
  });
});

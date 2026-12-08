// Executor-layer cover for the storage lane: claim before the first setpoint,
// no re-send while one is in flight, the verification lifecycle that keeps a
// battery that does not follow (or follows backwards) from earning credit, and
// the hand-back. The verdicts land in the real `BatteryVerificationLedger`.
import {
  BatteryExecutor, KEEP_ALIVE_RETRY_MS, VERIFICATION_MAX_WAIT_MS, VERIFICATION_RESPONSE_WAIT_MS,
} from '../../lib/executor/batteryExecutor';
import { DIRECTION_DWELL_MS, OWN_MODE_DWELL_MS } from '../../lib/executor/batteryCommandHold';
import type { StorageDecidedDevice } from '../../lib/planContract/storageDecision';
import { BatteryVerificationLedger, DELIVERY_CEILING_TTL_MS } from '../../lib/battery/batteryVerification';
import type {
  BatteryCommandKeepAlive,
  BatteryCommandPacing,
  BatteryControlOwner,
  BatteryHandBackOutcome,
  BatteryLeverRead,
  BatteryLeverResponse,
} from '../../lib/ports/batteryControlOwner';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import type { ActuatorOutcome, DeviceCommand } from '../../lib/actuator/deviceCommand';
import type {
  HomeBatteryLevelObservation,
  HomeBatteryPowerObservation,
  HomeBatterySetpointRange,
} from '../../packages/contracts/src/types';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { ExecutorDeviceReadDeps, ObserverDeviceRead } from '../../lib/executor/executorDeviceRead';
import type { DeviceConfigurationRead } from '../../lib/ports/deviceConfigurationRead';
import type { StorageDecision } from '../../lib/planContract/storageDecision';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';
import { buildPlanDevice } from '../utils/planTestUtils';
import { captureDebugTopic } from '../utils/loggerCapture';

const BATTERY = 'battery';
const BATTERY_PEER = 'battery-peer';
const LOAD = 'heater';
const RANGE: HomeBatterySetpointRange = { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 };
const START_MS = Date.UTC(2026, 9, 5, 12, 0, 0);
const MARSTEK_CONTROL = {
  kind: 'app_actions', target: { appUri: 'homey:app:com.niewold.marstek', deviceId: BATTERY },
} as const;

const decided = (storageDecision: StorageDecision, id = BATTERY): StorageDecidedDevice => (
  { ...buildPlanDevice({ id, name: 'Battery' }), storageDecision }
);

const setpoint = (setpointW: number): StorageDecidedDevice => decided({ kind: 'setpoint', setpointW, stepW: 5 });
const OWN_MODE = decided({ kind: 'own_mode' });

const sentSetpoints = (apply: { mock: { calls: [DeviceCommand][] } }): (number | undefined)[] => (
  apply.mock.calls.map(([command]) => (command.kind === 'storage_power' ? command.setpointW : undefined))
);

const buildLane = () => {
  const ledger = new BatteryVerificationLedger();
  const makeOwned = () => ({
    held: false, takenOver: false, deferred: false, releaseOutcome: 'released' as BatteryHandBackOutcome,
    keepAliveFor: (_setpointW: number): BatteryCommandKeepAlive => ({ kind: 'none' }),
    pacing: { kind: 'unpaced' } as BatteryCommandPacing,
    response: { kind: 'delivers_setpoint' } as BatteryLeverResponse,
    ownModeBalancesMeter: false,
    ownMode: undefined as Extract<BatteryLeverRead, { kind: 'setpoint' }>['ownMode'],
  });
  const owned = makeOwned();
  const peer = makeOwned();
  const ownedFor = (id: string) => id === BATTERY_PEER ? peer : owned;
  const bindingFor = (id: string) => ({ ...MARSTEK_CONTROL, target: { ...MARSTEK_CONTROL.target, deviceId: id } });
  let lastActionAtMs = Number.NEGATIVE_INFINITY;
  const owner: BatteryControlOwner = {
    admitClaim: vi.fn((id) => {
      ownedFor(id).held = true;
      return { status: 'admitted' as const };
    }),
    dispatchSetpoint: vi.fn(async (id, write) => {
      const admission = owner.admitClaim(id);
      if (admission.status === 'refused') return admission;
      const binding = ownedFor(id).ownModeBalancesMeter ? bindingFor(id) : { kind: 'capability' } as const;
      return { status: 'dispatched' as const, setpointW: await write(binding) };
    }),
    dispatchOwnMode: vi.fn(async (id, afterMs, write) => {
      const admission = owner.admitClaim(id);
      const current = ownedFor(id);
      if (admission.status === 'refused') return admission;
      if (current.ownMode?.mode === 'auto' && current.ownMode.observedAtMs > afterMs) {
        return { status: 'dispatched', result: 'already_auto', observedAtMs: current.ownMode.observedAtMs } as const;
      }
      return { status: 'dispatched' as const, result: await write(bindingFor(id)) };
    }),
    readStorageClaimHeld: (id) => ownedFor(id).held,
    readClaimedOwnModeDeviceIds: vi.fn(() => []),
    readControl: vi.fn((id): BatteryLeverRead => {
      const owned = ownedFor(id);
      return ({
      kind: 'setpoint',
      range: RANGE,
      claimHeld: owned.held,
      handBackDeferred: owned.deferred,
      claimEngaged: owned.held && !owned.takenOver,
      keepAliveFor: owned.keepAliveFor,
      pacing: owned.pacing,
      response: owned.response,
      ownModeBalancesMeter: owned.ownModeBalancesMeter,
      ownMode: owned.ownMode,
      gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' },
      admissible: true, sent: { kind: 'none' as const },
      ...ledger.read(id, RANGE, Date.now()),
      });
    }),
    releaseClaim: vi.fn(async () => {
      if (owned.releaseOutcome === 'released') owned.held = false;
      return owned.releaseOutcome;
    }),
    verification: ledger,
    onSnapshotCommitted: vi.fn(),
    applyControlSettings: vi.fn(),
    isManaged: vi.fn(() => true),
    wasTakenOver: vi.fn(() => false),
    isWatchOnly: vi.fn(() => false),
    readControlCapability: vi.fn(() => 'drivable' as const),
    isStoredEnergyExportUnsupported: vi.fn(() => false),
    readDelivery: vi.fn(() => ({ kind: 'following' as const })),
    readReportedOwnMode: () => undefined,
    usesHomeyApiKey: vi.fn(() => false),
    dropClaim: vi.fn(async () => undefined),
    stopBeforeHomeyApiKeyRemoval: vi.fn(async (removeKey: () => void) => { removeKey(); return 'removed' as const; }),
  };
  const apply = vi.fn(async (command: DeviceCommand): Promise<ActuatorOutcome> => {
    switch (command.kind) {
      case 'storage_power': return { requested: true, kind: command.kind, requestedSetpointW: command.setpointW };
      case 'storage_own_mode': return { requested: true, kind: command.kind };
      default: return { requested: false, reason: 'command_unavailable' };
    }
  });
  const actuator: Actuator = { canTurnOnDevice: () => true, resolveTemperatureTarget: (_id, desired) => desired, apply };
  let power: HomeBatteryPowerObservation = { signedW: 0, observedAtMs: START_MS - 1_000 };
  let level: HomeBatteryLevelObservation | undefined;
  let managedW = 2000;
  const tracker: PowerTrackerState = { lastPowerW: 4000, lastTimestamp: START_MS };
  const recordRestore = vi.fn();
  // The observer's records: the battery's own power, and one metered managed load.
  const devices: ExecutorDeviceReadDeps = {
    getDeviceConfiguration: () => undefined,
    getDeviceConfigurations: () => [{ id: LOAD, isBatteryOrSolar: false } as DeviceConfigurationRead],
    getObservedState: (deviceId) => (deviceId === BATTERY || deviceId === BATTERY_PEER
      ? { id: deviceId, batteryPower: power, batteryLevel: level }
      : { id: deviceId, measuredPowerKw: managedW / 1000 }) as ObserverDeviceRead,
  };
  const lane = new BatteryExecutor(
    owner,
    actuator,
    devices,
    () => tracker,
    { hasShedOrRestoreSince: (sinceMs: number) => lastActionAtMs >= sinceMs },
    recordRestore,
  );
  const at = (afterMs: number) => vi.setSystemTime(new Date(START_MS + afterMs));
  return {
    lane,
    at,
    recordRestore,
    owner,
    owned,
    apply,
    ledger,
    verdict: () => ledger.read(BATTERY, RANGE, Date.now()).verdict,
    enableOwnMode: (id = BATTERY) => {
      const owned = ownedFor(id);
      owned.ownModeBalancesMeter = true;
      owned.pacing = { kind: 'paced', importRaisingIntervalMs: 30_000, minimumIntervalMs: 5_000 };
      owned.keepAliveFor = () => ({ kind: 'resend', everyMs: 150_000 });
    },
    observeMode: (mode: string, afterMs: number, id = BATTERY) => {
      ownedFor(id).ownMode = { mode, observedAtMs: START_MS + afterMs };
    },
    send: async (setpointW: number, afterMs: number): Promise<boolean> => {
      at(afterMs);
      return lane.apply(setpoint(setpointW));
    },
    /** A new reading at `afterMs`: the battery's own power, the meter, and the managed devices' draw. */
    read: (signedW: number, meterW: number, afterMs: number, managed = managedW) => {
      at(afterMs);
      power = { signedW, observedAtMs: START_MS + afterMs };
      tracker.lastPowerW = meterW;
      tracker.lastTimestamp = START_MS + afterMs;
      managedW = managed;
      lane.sync(Date.now());
    },
    /** A plan reading with nothing new from the battery. */
    tick: (meterW: number, afterMs: number) => {
      at(afterMs);
      tracker.lastPowerW = meterW;
      tracker.lastTimestamp = START_MS + afterMs;
      lane.sync(Date.now());
    },
    pelsActedAt: (afterMs: number) => { lastActionAtMs = START_MS + afterMs; },
    /** The battery's own charge level from now on. */
    setLevel: (percent: number) => { level = { percent, observedAtMs: Date.now() }; },
  };
};

describe('battery storage lane', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(START_MS));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enters Auto once the setpoint in force is answered and never verifies or renews Auto as a setpoint', async () => {
    const { lane, at, apply, enableOwnMode, observeMode, send, read, verdict } = buildLane();
    enableOwnMode();
    observeMode('passive', -1_000);
    expect(await send(-2_000, 0)).toBe(true);

    at(5_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(CONTROL_COMMAND_CONFIRMATION_MS - 1);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(CONTROL_COMMAND_CONFIRMATION_MS);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    expect(apply.mock.calls[1]?.[0]).toEqual({
      kind: 'storage_own_mode', deviceId: BATTERY, control: MARSTEK_CONTROL,
    });
    observeMode('auto', CONTROL_COMMAND_CONFIRMATION_MS + 1_000);
    read(-700, 100, CONTROL_COMMAND_CONFIRMATION_MS + 1_000);
    expect(lane.hasDrift(OWN_MODE)).toBe(false);
    read(1_800, 0, 500_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(verdict()).toBe('unverified');
  });

  it('holds each switch between Auto and Passive for the mode dwell and rejects a stale Auto reading on re-entry', async () => {
    const { lane, at, apply, enableOwnMode, observeMode, send, read } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    // Auto covers the house: an idle setpoint would raise grid import.
    read(-700, 0, 1_000);
    expect(await send(0, 5_000)).toBe(false);
    expect(await send(0, OWN_MODE_DWELL_MS - 1)).toBe(false);
    expect(await send(0, OWN_MODE_DWELL_MS)).toBe(true);

    // Homey has not refreshed battery_mode since the Passive command.
    at(OWN_MODE_DWELL_MS + 10_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(2 * OWN_MODE_DWELL_MS - 1);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(2 * OWN_MODE_DWELL_MS);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    expect(apply.mock.calls.map(([command]) => command.kind)).toEqual([
      'storage_own_mode', 'storage_power', 'storage_own_mode',
    ]);
    read(-700, 0, 2 * OWN_MODE_DWELL_MS + CONTROL_COMMAND_CONFIRMATION_MS + 20_000);
    // The successful action restored Auto before Homey reported Passive.
    expect(await lane.apply(OWN_MODE)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('leaves Auto after spacing alone for a setpoint that lowers grid import', async () => {
    const { lane, apply, enableOwnMode, observeMode, send, read } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    read(1_000, 0, 1_000);
    expect(await send(0, 4_999)).toBe(false);
    expect(await send(0, 5_000)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, 0]);
  });

  it('holds an exit over a reading from before Auto or a setpoint at Auto\'s own power for the dwell', async () => {
    const { lane, enableOwnMode, observeMode, send, read } = buildLane();
    enableOwnMode();
    read(0, 0, -1_000);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    expect(await send(0, 5_000)).toBe(false);
    read(0, 0, 6_000);
    expect(await send(0, 7_000)).toBe(false);
    expect(await send(0, OWN_MODE_DWELL_MS)).toBe(true);
  });

  it('keeps the dwell after leaving Auto through a later setpoint the actuator skipped', async () => {
    const { lane, at, apply, enableOwnMode, observeMode, send, read } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    read(1_000, 0, 1_000);
    expect(await send(0, 5_000)).toBe(true);
    observeMode('passive', 6_000);
    read(0, 0, CONTROL_COMMAND_CONFIRMATION_MS + 10_000);
    apply.mockResolvedValueOnce({ requested: false, reason: 'command_unavailable' });
    expect(await send(-500, CONTROL_COMMAND_CONFIRMATION_MS + 20_000)).toBe(false);
    at(OWN_MODE_DWELL_MS + 4_999);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(OWN_MODE_DWELL_MS + 5_000);
    expect(await lane.apply(OWN_MODE)).toBe(true);
  });

  it('leaves Auto at once for a fail-closed setpoint', async () => {
    const { lane, at, apply, enableOwnMode, observeMode, read } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    read(-700, 0, 1_000);
    at(2_000);
    expect(await lane.apply(decided({ kind: 'setpoint', setpointW: 0, stepW: 5, failClosed: true }))).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, 0]);
  });

  it('requires fresh power before judging the first setpoint after Auto', async () => {
    const { lane, enableOwnMode, observeMode, send, read, tick, verdict } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    read(-1_000, 0, 1_000);

    // Auto's own power as a setpoint changes only the mode: it waits for the dwell.
    expect(await send(-1_000, 5_000)).toBe(false);
    expect(await send(-1_000, OWN_MODE_DWELL_MS)).toBe(true);
    tick(0, OWN_MODE_DWELL_MS + 1);
    expect(verdict()).toBe('unverified');
    observeMode('passive', OWN_MODE_DWELL_MS + 1_000);
    read(-1_000, 0, OWN_MODE_DWELL_MS + 1_000);
    expect(verdict()).toBe('responding');
  });

  it('retries unconfirmed Auto with backoff and settles only on a new Auto report', async () => {
    const { lane, at, apply, enableOwnMode, observeMode, tick, verdict } = buildLane();
    enableOwnMode();
    observeMode('passive', -1_000);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    tick(0, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    const retryAt = CONTROL_COMMAND_CONFIRMATION_MS + 20_000;
    at(retryAt - 1);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    at(retryAt);
    expect(await lane.apply(OWN_MODE)).toBe(true);

    observeMode('auto', retryAt + 1);
    tick(0, retryAt + 1);
    tick(0, retryAt + CONTROL_COMMAND_CONFIRMATION_MS + 40_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(verdict()).toBe('unverified');
  });

  it('adopts Auto after restart and reasserts it on fresh external mode changes', async () => {
    const { lane, apply, enableOwnMode, observeMode, owned, tick } = buildLane();
    owned.held = true;
    enableOwnMode();
    observeMode('auto', -1_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);
    expect(apply).not.toHaveBeenCalled();

    observeMode('passive', -2_000);
    tick(0, 10_000);
    expect(await lane.apply(OWN_MODE)).toBe(false);

    observeMode('manual', 11_000);
    tick(0, 11_000);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('defers a grid charge until Auto peer reports Passive (charge first: %s)', async (first) => {
    const { lane, at, apply, enableOwnMode, observeMode } = buildLane();
    enableOwnMode();
    expect(await lane.apply(OWN_MODE)).toBe(true);
    observeMode('auto', 1_000);
    const hold = setpoint(0);
    const charge = decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, BATTERY_PEER);
    const devices = first ? [charge, hold] : [hold, charge];

    at(5_000);
    for (const device of devices) await lane.apply(device, devices);
    expect(sentSetpoints(apply)).toEqual([undefined, 0]);
    expect(lane.hasDrift(charge)).toBe(true);

    at(6_000);
    observeMode('passive', 4_000);
    expect(await lane.apply(charge, devices)).toBe(false);
    at(7_000);
    observeMode('passive', 7_000);
    expect(await lane.apply(charge, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, 0, 1_000]);
  });

  it('prepares both Auto peers at zero before their grid-charge or export targets', async () => {
    const { lane, at, apply, enableOwnMode, observeMode } = buildLane();
    for (const id of [BATTERY, BATTERY_PEER]) {
      enableOwnMode(id);
      await lane.apply(decided({ kind: 'own_mode' }, id));
      observeMode('auto', 1_000, id);
    }
    const devices = [BATTERY, BATTERY_PEER].map((id) => (
      decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, id)
    ));

    at(5_000);
    for (const device of devices) expect(await lane.apply(device, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, undefined, 0, 0]);
    at(9_999);
    for (const id of [BATTERY, BATTERY_PEER]) observeMode('passive', 9_999, id);
    for (const device of devices) expect(await lane.apply(device, devices)).toBe(false);
    at(10_000);
    // Both actual setpoints go out after the 5 s spacing, without the usual
    // import-raise pacing or answer wait on the temporary zero.
    for (const device of devices) expect(await lane.apply(device, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, undefined, 0, 0, 1_000, 1_000]);
  });

  it('accepts unchanged Passive after the confirmation window when Homey never reported the intervening Auto', async () => {
    const { lane, at, apply, enableOwnMode, observeMode } = buildLane();
    enableOwnMode();
    observeMode('passive', -1_000);
    expect(await lane.apply(OWN_MODE)).toBe(true);
    const hold = setpoint(0);
    const charge = decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, BATTERY_PEER);
    const devices = [hold, charge];
    at(5_000);
    expect(await lane.apply(hold, devices)).toBe(true);
    expect(await lane.apply(charge, devices)).toBe(false);
    at(5_000 + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(await lane.apply(charge, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([undefined, 0, 1_000]);
  });

  it('reasserts Passive only on a newer external Auto report, respecting command spacing', async () => {
    const { apply, enableOwnMode, observeMode, send } = buildLane();
    enableOwnMode();
    observeMode('passive', -1_000);
    expect(await send(0, 0)).toBe(true);
    observeMode('auto', -500);
    expect(await send(0, 5_000)).toBe(false);

    observeMode('auto', 5_001);
    expect(await send(0, 5_001)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 0]);
    observeMode('auto', 5_002);
    expect(await send(0, 10_000)).toBe(false);
    expect(await send(0, 10_001)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 0, 0]);
  });

  it('prepares peers whose previously confirmed Passive commands were overridden by external Auto', async () => {
    const { lane, at, apply, enableOwnMode, observeMode } = buildLane();
    for (const id of [BATTERY, BATTERY_PEER]) {
      enableOwnMode(id);
      observeMode('passive', -1_000, id);
      await lane.apply(decided({ kind: 'setpoint', setpointW: 0, stepW: 5 }, id));
      observeMode('auto', 1_000, id);
    }
    const devices = [BATTERY, BATTERY_PEER].map((id) => (
      decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, id)
    ));

    at(5_000);
    for (const device of devices) expect(await lane.apply(device, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 0, 0, 0]);
    at(10_000);
    for (const id of [BATTERY, BATTERY_PEER]) observeMode('passive', 10_000, id);
    for (const device of devices) expect(await lane.apply(device, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 0, 0, 0, 1_000, 1_000]);
  });

  it('does not judge externally overridden Auto power as an unanswered Passive command', async () => {
    const { enableOwnMode, observeMode, send, read, verdict } = buildLane();
    enableOwnMode();
    observeMode('passive', -1_000);
    expect(await send(-1_500, 0)).toBe(true);
    observeMode('auto', 20_000);
    read(0, 2_000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(verdict()).toBe('unverified');
    expect(await send(-1_500, CONTROL_COMMAND_CONFIRMATION_MS)).toBe(true);
  });

  it.each([true, false])('blocks a charge for an absent claimed Auto peer (persisted only: %s)', async (persistedOnly) => {
    const { lane, owner, at, apply, enableOwnMode, owned, observeMode, tick } = buildLane();
    enableOwnMode();
    if (persistedOnly) {
      owned.held = true;
      vi.mocked(owner.readClaimedOwnModeDeviceIds).mockReturnValue([BATTERY]);
    } else {
      expect(await lane.apply(OWN_MODE)).toBe(true);
      observeMode('auto', 1_000);
    }
    const reads = vi.mocked(owner.readControl).getMockImplementation()!;
    vi.mocked(owner.readControl).mockImplementation((id) => id === BATTERY ? { kind: 'none' } : reads(id));
    tick(0, 60_000);
    const charge = decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, BATTERY_PEER);
    expect(await lane.apply(charge, [charge])).toBe(false);
    expect(sentSetpoints(apply)).toEqual(persistedOnly ? [] : [undefined]);
    // An opt-out ends the claim; the known absent battery no longer blocks.
    owned.held = false;
    vi.mocked(owner.readClaimedOwnModeDeviceIds).mockReturnValue([]);
    at(65_000);
    expect(await lane.apply(charge, [charge])).toBe(true);
  });

  it('pauses an active grid charge when another claimed battery externally enters Auto', async () => {
    const { lane, at, apply, enableOwnMode, observeMode } = buildLane();
    enableOwnMode();
    enableOwnMode(BATTERY_PEER);
    observeMode('passive', -1_000);
    const hold = setpoint(0);
    const charge = decided({ kind: 'setpoint', setpointW: 1_000, stepW: 5, requiresPassivePeers: true }, BATTERY_PEER);
    const devices = [hold, charge];
    await lane.apply(hold, devices);
    await lane.apply(charge, devices);
    expect(sentSetpoints(apply)).toEqual([0, 1_000]);

    observeMode('auto', 1_000);
    at(4_999);
    expect(lane.hasDrift(charge, devices)).toBe(false);
    at(5_000);
    expect(lane.hasDrift(charge, devices)).toBe(true);
    expect(await lane.apply(charge, devices)).toBe(true);
    expect(await lane.apply(hold, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 1_000, 0, 0]);
    observeMode('passive', 6_000);
    at(10_000);
    expect(await lane.apply(charge, devices)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 1_000, 0, 0, 1_000]);
  });

  it('sends the setpoint in force again before a command that expires runs out, keeping its verdict', async () => {
    const { lane, apply, send, read, owner, owned, recordRestore } = buildLane();
    owned.keepAliveFor = () => ({ kind: 'resend', everyMs: 150_000 });
    const restored = (setpointW: number) => decided({ kind: 'setpoint', setpointW, stepW: 5, restored: true });
    await lane.apply(restored(-1500));
    read(-1500, 2500, 10_000);
    expect(owner.readControl(BATTERY)).toMatchObject({ verdict: 'responding' });

    expect(lane.hasDrift(setpoint(-1500))).toBe(false);
    expect(await send(-1500, 149_000)).toBe(false);
    vi.setSystemTime(new Date(START_MS + 150_000));
    expect(lane.hasDrift(restored(-1500))).toBe(true);
    expect(await lane.apply(restored(-1500))).toBe(true);
    expect(await send(-1500, 160_000)).toBe(false);
    expect(await send(-1500, 300_000)).toBe(true);

    expect(apply.mock.calls.map(([command]) => command)).toEqual([
      { kind: 'storage_power', control: { kind: 'capability' }, deviceId: BATTERY, setpointW: -1500 },
      { kind: 'storage_power', control: { kind: 'capability' }, deviceId: BATTERY, setpointW: -1500 },
      { kind: 'storage_power', control: { kind: 'capability' }, deviceId: BATTERY, setpointW: -1500 },
    ]);
    // The same command, not a new one: its verdict stands and the restore is not stamped again.
    read(-1500, 2500, 310_000);
    expect(owner.readControl(BATTERY)).toMatchObject({ verdict: 'responding' });
    expect(recordRestore).toHaveBeenCalledTimes(1);
  });

  it('tries a failed keep-alive again soon rather than a whole interval later', async () => {
    const { apply, send, read, owned } = buildLane();
    owned.keepAliveFor = () => ({ kind: 'resend', everyMs: 100_000 });
    await send(-1500, 0);
    read(-1500, 2500, 10_000);
    apply.mockRejectedValueOnce(new Error('battery app busy'));

    expect(await send(-1500, 100_000)).toBe(false);
    expect(await send(-1500, 100_000 + KEEP_ALIVE_RETRY_MS - 1)).toBe(false);
    expect(await send(-1500, 100_000 + KEEP_ALIVE_RETRY_MS)).toBe(true);
    // A re-send that landed waits a whole interval again.
    expect(await send(-1500, 199_999 + KEEP_ALIVE_RETRY_MS)).toBe(false);
    expect(await send(-1500, 200_000 + KEEP_ALIVE_RETRY_MS)).toBe(true);
    expect(apply).toHaveBeenCalledTimes(4);
  });

  it('keeps alive only the setpoints whose command expires', async () => {
    const { apply, send, read, owned } = buildLane();
    // An app that drops a charge on its own but holds a discharge and a 0 W hold.
    owned.keepAliveFor = (setpointW) => (setpointW > 0 ? { kind: 'resend', everyMs: 30_000 } : { kind: 'none' });
    await send(1500, 0);
    read(1500, 2500, 10_000);
    expect(await send(1500, 29_999)).toBe(false);
    expect(await send(1500, 30_000)).toBe(true);
    expect(await send(1500, 60_000)).toBe(true);

    await send(0, 61_000);
    expect(await send(0, 60 * 60_000)).toBe(false);
    await send(-1500, 60 * 60_000 + 1000);
    expect(await send(-1500, 2 * 60 * 60_000)).toBe(false);

    expect(apply.mock.calls.map(([command]) => command.kind === 'storage_power' && command.setpointW)).toEqual([
      1500, 1500, 1500, 0, -1500,
    ]);
  });

  it('never re-sends a command that holds until the next one', async () => {
    const { apply, send } = buildLane();
    await send(-1500, 0);
    expect(await send(-1500, 60 * 60_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('holds back a paced battery\'s import-raising setpoint until its interval has passed', async () => {
    const debug = captureDebugTopic('plan');
    const { lane, apply, send, owned } = buildLane();
    owned.pacing = { kind: 'paced', importRaisingIntervalMs: 300_000, minimumIntervalMs: 0 };
    // The first setpoint is never paced.
    expect(await send(-1500, 0)).toBe(true);
    // Less discharge raises grid import: it waits, and the plan keeps deciding it.
    expect(lane.hasDrift(setpoint(-1200))).toBe(false);
    expect(await send(-1200, 60_000)).toBe(false);
    // Back at the setpoint in force: nothing was written, nothing is due.
    expect(await send(-1500, 120_000)).toBe(false);
    // More discharge lowers grid import: at once, however recent the last write.
    expect(await send(-1800, 130_000)).toBe(true);
    // A charge after a discharge raises import too, and waits from the last write.
    expect(await send(900, 400_000)).toBe(false);
    expect(await send(900, 430_000)).toBe(true);
    // Less charge lowers import: at once.
    expect(await send(300, 440_000)).toBe(true);
    expect(apply.mock.calls.map(([command]) => (command.kind === 'storage_power' ? command.setpointW : undefined)))
      .toEqual([-1500, -1800, 900, 300]);
    // Each held setpoint is logged once, however many cycles decide it, with when it is due.
    expect(debug.findEvents('battery_storage_setpoint_paced')).toEqual([
      expect.objectContaining({
        deviceId: BATTERY, decidedSetpointW: -1200, inForceSetpointW: -1500, nextCommandDueAtMs: START_MS + 300_000,
      }),
      expect.objectContaining({
        deviceId: BATTERY, decidedSetpointW: 900, inForceSetpointW: -1800, nextCommandDueAtMs: START_MS + 430_000,
      }),
    ]);
  });

  it('sends more discharge at once, and less only once the battery answered or its window ended', async () => {
    const debug = captureDebugTopic('plan');
    const { apply, send, read } = buildLane();
    await send(-1000, 0);
    // More discharge lowers grid import: at once, before any answer.
    expect(await send(-1600, 5_000)).toBe(true);
    // Less discharge waits for the answer to the one in force.
    expect(await send(-1000, 20_000)).toBe(false);
    expect(await send(-1000, 50_000)).toBe(false);
    // Unanswered, it goes once the confirmation window has ended.
    expect(await send(-1000, 4_000 + CONTROL_COMMAND_CONFIRMATION_MS)).toBe(false);
    expect(await send(-1000, 5_000 + CONTROL_COMMAND_CONFIRMATION_MS)).toBe(true);
    // Confirmed, the next one goes at once.
    read(-1000, 3000, 100_000);
    expect(await send(-600, 101_000)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([-1000, -1600, -1000, -600]);
    expect(debug.findEvents('battery_storage_setpoint_paced')).toEqual([expect.objectContaining({
      decidedSetpointW: -1000, inForceSetpointW: -1600, heldBy: 'answer',
      nextCommandDueAtMs: START_MS + 5_000 + CONTROL_COMMAND_CONFIRMATION_MS,
    })]);
  });

  it('sends no new setpoint to a covering battery while the house wanders within the tolerance', async () => {
    const { apply, send, read } = buildLane();
    await send(-1000, 0);
    read(-1000, 3000, 30_000);
    // A meter wandering by up to 140 W around a 1 kW draw moves the plan's cover by as much.
    for (const [index, setpointW] of [-1140, -870, -1100, -900, -1050, -950].entries()) {
      expect(await send(setpointW, 40_000 + index * 10_000)).toBe(false);
    }
    // A 600 W step goes once; nothing more until the battery answers it.
    expect(await send(-1600, 120_000)).toBe(true);
    expect(await send(-1400, 125_000)).toBe(false);
    expect(await send(-1000, 140_000)).toBe(false);
    expect(sentSetpoints(apply)).toEqual([-1000, -1600]);
  });

  it('keeps a discharge it just started for the dwell before a load around the deadband stops it', async () => {
    const { apply, send, read } = buildLane();
    await send(0, 0);
    read(0, 3000, 20_000);
    // Starting a discharge lowers grid import: at once.
    expect(await send(-210, 30_000)).toBe(true);
    read(-210, 3000, 50_000);
    // Answered, but stopping it waits until it has held for the dwell.
    expect(await send(0, 60_000)).toBe(false);
    expect(await send(-210, 90_000)).toBe(false);
    expect(await send(0, 120_000)).toBe(false);
    expect(await send(0, 30_000 + DIRECTION_DWELL_MS)).toBe(true);
    // A stop is no turn toward export: the next start goes at once, and its stop waits again.
    expect(await send(-210, 40_000 + DIRECTION_DWELL_MS)).toBe(true);
    read(-210, 3000, 60_000 + DIRECTION_DWELL_MS);
    expect(await send(0, 70_000 + DIRECTION_DWELL_MS)).toBe(false);
    expect(sentSetpoints(apply)).toEqual([0, -210, 0, -210]);
  });

  it('keeps the dwell of a started discharge through a deeper discharge after it', async () => {
    const { apply, send, read } = buildLane();
    await send(0, 0);
    read(0, 3000, 20_000);
    expect(await send(-210, 30_000)).toBe(true);
    read(-210, 3000, 45_000);
    // More discharge on the same side keeps the dwell the start began.
    expect(await send(-600, 50_000)).toBe(true);
    read(-600, 3000, 70_000);
    expect(await send(0, 80_000)).toBe(false);
    expect(await send(0, 30_000 + DIRECTION_DWELL_MS)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, -210, -600, 0]);
  });

  it('keeps a first discharge, sent with nothing before it, for the dwell', async () => {
    const { apply, send, read } = buildLane();
    expect(await send(-210, 0)).toBe(true);
    read(-210, 3000, 20_000);
    expect(await send(0, 30_000)).toBe(false);
    expect(await send(0, DIRECTION_DWELL_MS)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([-210, 0]);
  });

  it('starts a planned charge after a hold or a discharge it did not just turn to', async () => {
    const { apply, send, read } = buildLane();
    await send(0, 0);
    read(0, 3000, 20_000);
    expect(await send(1500, 30_000)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([0, 1500]);
  });

  it('keeps a price schedule\'s setpoints on the schedule\'s timing', async () => {
    const { apply, lane, at } = buildLane();
    const scheduled = (setpointW: number) => decided({ kind: 'setpoint', setpointW, stepW: 5, scheduleAuthority: 'plan-1' });
    at(0);
    await lane.apply(scheduled(-1500));
    at(5_000);
    expect(await lane.apply(scheduled(0))).toBe(true);
    expect(sentSetpoints(apply)).toEqual([-1500, 0]);
  });

  it('waits out the retry delay before any new setpoint to a battery whose writes fail', async () => {
    const { apply, send } = buildLane();
    apply.mockRejectedValue(new Error('timeout'));
    await send(-1000, 0);
    // A new setpoint each cycle while the app does not answer: no write before the retry is due.
    expect(await send(-1300, 5_000)).toBe(false);
    expect(await send(-700, 10_000)).toBe(false);
    expect(await send(-700, 20_000)).toBe(false);
    // The delay doubles across setpoints: 40 s after the second failure.
    expect(await send(-1300, 30_000)).toBe(false);
    expect(await send(-1300, 59_000)).toBe(false);
    expect(await send(-1300, 60_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(3);
    expect(sentSetpoints(apply)).toEqual([-1000, -700, -1300]);
  });

  it('spaces any two commands to a battery that cannot take them in quick succession', async () => {
    const { apply, send, owned } = buildLane();
    owned.pacing = { kind: 'paced', importRaisingIntervalMs: 30_000, minimumIntervalMs: 5_000 };
    await send(-1000, 0);
    // More discharge three seconds later still waits for the spacing.
    expect(await send(-1600, 3_000)).toBe(false);
    expect(await send(-1600, 5_000)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([-1000, -1600]);
  });

  it('spaces a keep-alive a short schedule lease makes due from the command before it', async () => {
    const { apply, send, owned } = buildLane();
    owned.pacing = { kind: 'paced', importRaisingIntervalMs: 30_000, minimumIntervalMs: 5_000 };
    owned.keepAliveFor = () => ({ kind: 'resend', everyMs: 1_000 });
    await send(-1000, 0);
    expect(await send(-1000, 2_000)).toBe(false);
    expect(await send(-1000, 5_000)).toBe(true);
    expect(sentSetpoints(apply)).toEqual([-1000, -1000]);
  });

  it('counts a battery report received before the write promise resolves', async () => {
    const { lane, apply, send, read, owner } = buildLane();
    let finish!: () => void;
    apply.mockImplementationOnce(async (command) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return command.kind === 'storage_power'
        ? { requested: true, kind: 'storage_power', requestedSetpointW: command.setpointW }
        : { requested: false, reason: 'command_unavailable' };
    });
    const pending = send(-1500, 0);
    read(-1500, 2500, 1000);
    finish();
    await pending;
    lane.sync(Date.now());
    expect(owner.readControl(BATTERY)).toMatchObject({ verdict: 'responding' });
  });

  it('judges the watts actually dispatched by the actuator', async () => {
    const { apply, send, read, owner } = buildLane();
    apply.mockResolvedValueOnce({ requested: true, kind: 'storage_power', requestedSetpointW: 0 });
    await send(-500, 0);
    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(owner.readControl(BATTERY)).toMatchObject({ verdict: 'unverified' });
  });

  it('gives a replacement setpoint its own window before learning a ceiling', async () => {
    const { send, read, owner } = buildLane();
    await send(-1500, 0);
    read(-800, 3200, 80_000);
    await send(-2500, 85_000);
    read(-1200, 2800, 90_000);
    expect(owner.readControl(BATTERY)).toMatchObject({ deliveryCeilingW: 2500 });
    read(-2100, 1900, 175_000);
    expect(owner.readControl(BATTERY)).toMatchObject({ deliveryCeilingW: 2100 });
  });

  it('bounds an unresponsive battery even when replacement decisions keep arriving', async () => {
    const { send, read, verdict } = buildLane();
    for (const afterMs of [0, 50_000, 100_000, 150_000, 200_000]) await send(-1500 - afterMs / 200, afterMs);
    // Its answer to the last one, dated after the answer wait, shows it never moved.
    read(0, 4000, 200_000 + VERIFICATION_RESPONSE_WAIT_MS);
    expect(verdict()).toBe('unverified');
    read(0, 4000, VERIFICATION_MAX_WAIT_MS + 10_000);
    expect(verdict()).toBe('not_responding');
  });

  it('does not expire a new settling window after earlier replacements made progress', async () => {
    const { send, read, owner } = buildLane();
    await send(-1500, 0);
    read(-800, 3200, 80_000);
    await send(-2000, 85_000);
    read(-1200, 2800, 160_000);
    await send(-2500, 299_000);
    read(-1600, 2400, 301_000);
    expect(owner.readControl(BATTERY)).toMatchObject({ deliveryCeilingW: 2500 });
  });

  it('transfers an absent release to the owner even when the battery cannot be read', async () => {
    const { lane, owner } = buildLane();
    vi.mocked(owner.readControl).mockReturnValue({ kind: 'none' });
    const intent = { deviceId: BATTERY, reason: 'not_admissible' as const };
    expect(lane.hasReleaseDrift(intent)).toBe(true);
    await lane.releaseAbsent(intent);
    expect(owner.releaseClaim).toHaveBeenCalledWith(BATTERY, 'not_admissible');
  });

  it('admits the claim before the first setpoint and has no write due for one already sent', async () => {
    const { lane, owner, apply, send } = buildLane();

    expect(await send(-1500, 0)).toBe(true);
    expect(owner.admitClaim).toHaveBeenCalledBefore(apply);
    expect(apply).toHaveBeenCalledWith({ kind: 'storage_power', control: { kind: 'capability' }, deviceId: BATTERY, setpointW: -1500 });

    expect(await send(-1500, 1_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(lane.hasDrift(setpoint(-1500))).toBe(false);
    expect(lane.hasDrift(setpoint(-1800))).toBe(true);
  });

  it('confirms a battery whose own power reaches the setpoint, and its sign on two readings', async () => {
    const { send, read, verdict } = buildLane();
    await send(-1500, 0);

    read(-1450, 2500, 5_000);
    expect(verdict()).toBe('responding');
    read(-1500, 2480, 15_000);
    read(-1500, 2470, 25_000);
    // A battery that agreed with the meter is not sampled again.
    expect(verdict()).toBe('responding');
  });

  it('waits for a slow cloud reporter instead of calling it not responding', async () => {
    const { send, read, tick, verdict } = buildLane();
    await send(-1500, 0);

    tick(4000, CONTROL_COMMAND_CONFIRMATION_MS);
    tick(4000, 2 * 60_000);
    expect(verdict()).toBe('unverified');

    read(-1500, 2500, 2 * 60_000 + 30_000);
    expect(verdict()).toBe('responding');
  });

  it('reports a battery whose reading does not move as not responding, and stops commanding it', async () => {
    const { lane, send, read, apply, verdict, ledger } = buildLane();
    await send(-1500, 0);

    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS);

    expect(verdict()).toBe('not_responding');
    expect(await send(-1500, CONTROL_COMMAND_CONFIRMATION_MS + 1_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(lane.hasDrift(setpoint(-1500))).toBe(false);
    expect(ledger.read(BATTERY, RANGE, Date.now() + 15 * 60_000).verdict).toBe('reprobing');
  });

  it('gives no verdict to a battery that reports nothing new, however long it waits', async () => {
    // Homey dates a report only when its value changes, and a battery may report every few minutes.
    const { send, tick, verdict, apply } = buildLane();
    await send(-1500, 0);

    tick(4000, VERIFICATION_MAX_WAIT_MS);
    tick(4000, 2 * VERIFICATION_MAX_WAIT_MS);
    expect(verdict()).toBe('unverified');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('confirms a setpoint the battery already shows without a newer report', async () => {
    const { send, read, tick, verdict } = buildLane();
    read(-1500, 2500, -30_000);
    await send(-1500, 0);
    tick(2500, 5_000);
    expect(verdict()).toBe('responding');
  });

  it('judges a setpoint only on a report dated after the answer wait', async () => {
    const { send, read, tick, verdict, ledger } = buildLane();
    const before = ledger.read(BATTERY, RANGE, Date.now());
    await send(-2500, 0);
    // A report seconds after the write may predate the battery's response.
    read(-800, 3200, 5_000);
    tick(3200, CONTROL_COMMAND_CONFIRMATION_MS + 10_000);
    expect(verdict()).toBe('unverified');
    expect(ledger.read(BATTERY, RANGE, Date.now()).deliveryCeilingW).toBe(before.deliveryCeilingW);
    // Its answer stops short: that is where it plateaus.
    read(-1600, 2400, CONTROL_COMMAND_CONFIRMATION_MS + 20_000);
    expect(verdict()).toBe('responding');
    expect(ledger.read(BATTERY, RANGE, Date.now()).deliveryCeilingW).toBe(1600);
  });

  it('judges a refused write like an unanswered setpoint instead of resending it every rebuild', async () => {
    const { send, read, apply, verdict } = buildLane();
    apply.mockRejectedValueOnce(new Error('Homey refused the claim'));

    expect(await send(-1500, 0)).toBe(false);
    expect(await send(-1500, KEEP_ALIVE_RETRY_MS - 1)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);

    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(verdict()).toBe('not_responding');
  });

  it('sends a failed setpoint again after a growing delay, without waiting for the battery to report', async () => {
    const { send, apply } = buildLane();
    apply.mockRejectedValueOnce(new Error('battery app busy')).mockRejectedValueOnce(new Error('battery app busy'));

    expect(await send(-1500, 0)).toBe(false);
    expect(await send(-1500, KEEP_ALIVE_RETRY_MS - 1)).toBe(false);
    expect(await send(-1500, KEEP_ALIVE_RETRY_MS)).toBe(false);
    // The second failure waits twice as long; the write that lands is not repeated.
    expect(await send(-1500, 3 * KEEP_ALIVE_RETRY_MS - 1)).toBe(false);
    expect(await send(-1500, 3 * KEEP_ALIVE_RETRY_MS)).toBe(true);
    expect(await send(-1500, 60 * 60_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('times the answer wait from the retry that went out, not the write that failed', async () => {
    const { send, read, verdict, apply } = buildLane();
    apply.mockRejectedValueOnce(new Error('battery app busy')).mockRejectedValueOnce(new Error('battery app busy'));
    await send(-1500, 0);
    await send(-1500, KEEP_ALIVE_RETRY_MS);
    const landedAtMs = 3 * KEEP_ALIVE_RETRY_MS;
    expect(await send(-1500, landedAtMs)).toBe(true);

    // Past the window from the first failed write, but seconds after the write that landed.
    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS + 5_000);
    expect(verdict()).toBe('unverified');
    read(-1500, 2500, landedAtMs + 40_000);
    expect(verdict()).toBe('responding');
  });

  it('keeps a landed setpoint\'s answer wait through a failed keep-alive and its retry', async () => {
    const { send, read, verdict, apply } = buildLane();
    expect(await send(-1500, 0)).toBe(true);
    apply.mockRejectedValueOnce(new Error('battery app busy'));
    // A keep-alive of the setpoint that went out fails, and its retry lands.
    await send(-1500, 60_000);
    await send(-1500, 60_000 + KEEP_ALIVE_RETRY_MS);
    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS + 1_000);
    expect(verdict()).toBe('not_responding');
  });

  it('gives no verdict on a setpoint too small to tell from a minimum the battery may have', async () => {
    const { send, read, verdict } = buildLane();
    await send(-300, 0);

    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(verdict()).toBe('unverified');
  });

  it('learns its plateau on an increase, keeps it through a step down, and re-learns it on a re-probe', async () => {
    const { send, read, ledger } = buildLane();
    const ceiling = () => ledger.read(BATTERY, RANGE, Date.now()).deliveryCeilingW;

    // Asked for 2.5 kW, it delivers 2 kW and no more.
    await send(-2500, 0);
    read(-2000, 2000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ceiling()).toBe(2000);

    // A step down that stops short teaches nothing.
    await send(-500, 100_000);
    read(-1200, 2800, 100_000 + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ceiling()).toBe(2000);
    expect(ledger.read(BATTERY, RANGE, Date.now()).verdict).toBe('responding');

    // Back at the plateau, and long enough later that the lesson has expired.
    const laterMs = 100_000 + DELIVERY_CEILING_TTL_MS;
    await send(-2000, laterMs);
    read(-2000, 2000, laterMs + 10_000);
    expect(ceiling()).toBe(2500);

    // A raise from the plateau that gets no further re-learns it.
    await send(-2500, laterMs + 60_000);
    read(-2000, 2000, laterMs + 60_000 + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ledger.read(BATTERY, RANGE, Date.now()))
      .toEqual({
        verdict: 'responding', deliveryCeilingW: 2000, chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] },
      });
  });

  it('learns a plateau from a raise that starts at a discharge the battery already delivers', async () => {
    const { send, read, ledger } = buildLane();
    // Asked for 1.7 kW it gives 0.5 kW; the plan steps back to that before the window ends.
    await send(-1700, 0);
    read(-500, 4000, 15_000);
    await send(-500, 20_000);
    read(-500, 4000, 20_000 + CONTROL_COMMAND_CONFIRMATION_MS);
    // Asked again, it holds 0.5 kW: what it delivers now, not a battery ignoring PELS.
    const raisedAtMs = 20_000 + CONTROL_COMMAND_CONFIRMATION_MS + 10_000;
    await send(-1700, raisedAtMs);
    read(-500, 4000, raisedAtMs + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ledger.read(BATTERY, RANGE, Date.now())).toMatchObject({ verdict: 'responding', deliveryCeilingW: 500 });
  });

  it('confirms a charge setpoint and checks its sign the other way round', async () => {
    const { send, read, verdict, ledger } = buildLane();
    await send(1500, 0);

    // Charging is load: the house's net rises with the battery's own power.
    read(1480, 5500, 5_000);
    expect(verdict()).toBe('responding');
    read(1500, 5510, 15_000);
    read(1500, 5520, 25_000);
    expect(verdict()).toBe('responding');
    expect(ledger.read(BATTERY, RANGE, Date.now()).chargeCeiling).toEqual({ everyLevelW: 2500, taper: [], planningTaper: [] });
  });

  it('learns a charge ceiling from a charge that stops short, and a full battery is no failure', async () => {
    const { lane, send, read, verdict, ledger } = buildLane();
    const chargeCeiling = () => ledger.read(BATTERY, RANGE, Date.now()).chargeCeiling.everyLevelW;

    // A full battery asked to charge does not move: its own limit, not a fault.
    await send(2000, 0);
    read(0, 3000, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(chargeCeiling()).toBe(0);
    expect(verdict()).toBe('unverified');
    expect(lane.hasDrift(setpoint(2000))).toBe(false);

    // Once the lesson expires, one that charges some and stops short teaches
    // that, and shows the battery follows.
    const laterMs = DELIVERY_CEILING_TTL_MS + 60_000;
    await send(2500, laterMs);
    read(1200, 4200, laterMs + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(chargeCeiling()).toBe(1200);
    expect(verdict()).toBe('responding');

    // A charge delivered past it lifts it.
    await send(2000, laterMs + 200_000);
    read(2000, 5000, laterMs + 205_000);
    expect(chargeCeiling()).toBe(2500);
  });

  it('caps only the charge band near full where a full battery stopped charging, and only for live control', async () => {
    const { send, read, setLevel, ledger } = buildLane();

    setLevel(98);
    await send(2000, 0);
    read(0, 3000, CONTROL_COMMAND_CONFIRMATION_MS);
    // A stop (no charge taken) is not a taper: the plan, whose live control asks
    // no more than it plans, would otherwise never charge above 95 % that week.
    expect(ledger.read(BATTERY, RANGE, Date.now()).chargeCeiling)
      .toEqual({ everyLevelW: 2500, taper: [{ fromPercent: 95, ceilingW: 0 }], planningTaper: [] });
  });

  it('plans around a charge taper only once a second plateau confirms the first', async () => {
    const { send, read, setLevel, ledger } = buildLane();
    const ceiling = () => ledger.read(BATTERY, RANGE, Date.now()).chargeCeiling;

    // One fresh reading after the confirmation window: a battery that ramps
    // slower than that looks tapered, so live control holds it, the plan does not.
    setLevel(86);
    await send(2500, 0);
    read(1200, 4200, CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ceiling()).toEqual({ everyLevelW: 2500, taper: [{ fromPercent: 85, ceilingW: 1200 }], planningTaper: [] });

    // Asked for full charge again after the live hold, it stops at the same plateau.
    const laterMs = DELIVERY_CEILING_TTL_MS + 60_000;
    setLevel(88);
    await send(0, laterMs - 30_000);
    read(0, 3000, laterMs - 20_000);
    // A charge after the hold waits until the hold has had its dwell.
    const chargeAtMs = laterMs - 30_000 + DIRECTION_DWELL_MS;
    expect(await send(2500, chargeAtMs)).toBe(true);
    read(1200, 4200, chargeAtMs + CONTROL_COMMAND_CONFIRMATION_MS);
    expect(ceiling().planningTaper).toEqual([{ fromPercent: 85, ceilingW: 1200 }]);
  });

  it('marks a battery sign-inverted from charge steps too', async () => {
    const { send, read, verdict } = buildLane();
    const invertedStep = async (setpointW: number, meterW: number, atMs: number) => {
      await send(setpointW, atMs);
      read(setpointW, meterW, atMs + 10_000);
      read(setpointW, meterW + 10, atMs + 20_000);
    };

    // The battery reports the charge it was asked for; the house draws LESS.
    await invertedStep(1500, 2500, 0);
    await invertedStep(2500, 1500, 60_000);
    expect(verdict()).toBe('responding');
    await invertedStep(1000, 3000, 120_000);
    expect(verdict()).toBe('sign_inverted');
  });

  it('discounts a managed load ramping during the sign check', async () => {
    const { send, read, verdict } = buildLane();
    // Each step, a managed load moves twice as far the other way: the meter
    // alone reads as if the battery's sign were inverted.
    let meterW = 4000;
    let managedW = 2000;
    const rampedStep = async (fromW: number, toW: number, atMs: number) => {
      const managedDeltaW = -2 * (toW - fromW);
      await send(toW, atMs);
      meterW += (toW - fromW) + managedDeltaW;
      managedW += managedDeltaW;
      read(toW, meterW, atMs + 10_000, managedW);
      read(toW, meterW + 10, atMs + 20_000, managedW);
      meterW += 10;
    };

    await rampedStep(0, -1500, 0);
    await rampedStep(-1500, -2500, 60_000);
    await rampedStep(-2500, -1500, 120_000);

    expect(verdict()).toBe('responding');
  });

  it('marks a battery sign-inverted only after three inverted steps, one of them down', async () => {
    const { send, read, verdict } = buildLane();
    const invertedStep = async (setpointW: number, meterW: number, atMs: number) => {
      await send(setpointW, atMs);
      read(setpointW, meterW, atMs + 10_000);
      read(setpointW, meterW + 10, atMs + 20_000);
    };

    // The battery reports the discharge it was asked for; the house draws MORE.
    await invertedStep(-1500, 5500, 0);
    await invertedStep(-2500, 6500, 60_000);
    expect(verdict()).toBe('responding');
    await invertedStep(-1500, 5500, 120_000);
    expect(verdict()).toBe('sign_inverted');
  });

  it('takes no sign evidence from readings near PELS\'s own shed or restore', async () => {
    const { send, read, pelsActedAt, verdict } = buildLane();
    const invertedStep = async (setpointW: number, meterW: number, atMs: number) => {
      pelsActedAt(atMs);
      await send(setpointW, atMs);
      read(setpointW, meterW, atMs + 10_000);
      read(setpointW, meterW + 10, atMs + 20_000);
    };

    await invertedStep(-1500, 5500, 0);
    await invertedStep(-2500, 6500, 60_000);
    await invertedStep(-1500, 5500, 120_000);
    expect(verdict()).toBe('responding');
  });

  it('stops driving a battery another controller took over instead of claiming it back', async () => {
    const { send, read, owned, apply, verdict } = buildLane();
    await send(-1500, 0);
    read(-1500, 2500, 5_000);

    owned.takenOver = true;
    read(-1500, 2500, CONTROL_COMMAND_CONFIRMATION_MS);

    expect(verdict()).toBe('not_responding');
    expect(await send(-1500, CONTROL_COMMAND_CONFIRMATION_MS + 1_000)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('forgets a battery the owner handed back mid-claim, and never calls it not responding', async () => {
    const { send, read, owned, verdict } = buildLane();
    await send(-1500, 0);

    owned.held = false;
    read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS);
    read(0, 4000, VERIFICATION_MAX_WAIT_MS);

    expect(verdict()).toBe('unverified');
  });

  it('hands a held battery back, and does nothing while a hand-back is deferred or did not happen', async () => {
    const { lane, owner, owned, send } = buildLane();
    const release = decided({ kind: 'release', reason: 'idle' });
    await send(-1500, 0);

    owned.deferred = true;
    expect(lane.hasDrift(release)).toBe(false);
    expect(await lane.apply(release)).toBe(false);
    expect(owner.releaseClaim).not.toHaveBeenCalled();

    owned.deferred = false;
    owned.releaseOutcome = 'not_released';
    expect(await lane.apply(release)).toBe(false);

    owned.releaseOutcome = 'released';
    expect(lane.hasDrift(release)).toBe(true);
    expect(await lane.apply(release)).toBe(true);
    expect(owner.releaseClaim).toHaveBeenLastCalledWith(BATTERY, 'idle');
    expect(lane.hasDrift(release)).toBe(false);
  });

  it('stamps the restore clocks only for a restore hand-back the owner made', async () => {
    const { lane, owned, send, recordRestore } = buildLane();
    const restored = decided({ kind: 'release', reason: 'restored' });
    await send(-1500, 0);

    owned.releaseOutcome = 'not_released';
    expect(await lane.apply(restored)).toBe(false);
    expect(recordRestore).not.toHaveBeenCalled();

    owned.releaseOutcome = 'released';
    expect(await lane.apply(restored)).toBe(true);
    expect(recordRestore).toHaveBeenCalledTimes(1);
    expect(recordRestore).toHaveBeenCalledWith(BATTERY, expect.any(String), expect.any(Number));

    await send(-1500, 60_000);
    owned.held = true;
    expect(await lane.apply(decided({ kind: 'release', reason: 'idle' }))).toBe(true);
    expect(recordRestore).toHaveBeenCalledTimes(1);
  });

  it('records a continuous hand-back at the existing setpoint without resending it', async () => {
    const { lane, send, apply, recordRestore } = buildLane();
    await send(0, 0);
    const restored = decided({ kind: 'setpoint', setpointW: 0, stepW: 5, restored: true });
    expect(lane.hasDrift(restored)).toBe(false);
    expect(await lane.apply(restored)).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(recordRestore).toHaveBeenCalledExactlyOnceWith(BATTERY, 'Battery', START_MS);
  });

  it('does not record an equivalent restore when control is unavailable or inadmissible', async () => {
    const { lane, send, owner, apply, recordRestore } = buildLane();
    await send(0, 0);
    const restored = decided({ kind: 'setpoint', setpointW: 0, stepW: 5, restored: true });
    const control = owner.readControl(BATTERY);
    if (control.kind !== 'setpoint') throw new Error('Expected a setpoint battery');
    for (const unavailable of [
      { kind: 'none' as const }, { ...control, admissible: false },
      { ...control, verdict: 'not_responding' as const },
    ]) {
      vi.mocked(owner.readControl).mockReturnValue(unavailable);
      expect(await lane.apply(restored)).toBe(false);
    }
    expect(recordRestore).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

describe('battery storage lane: a battery that follows the meter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(START_MS));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A lane whose battery follows the meter in the mode its setpoint maps to:
   * `reported` is the mode it reports now, a setpoint's sign standing in for
   * its mode, as `meterModeFor` maps it.
   */
  const buildMeterFollowingLane = () => {
    const lane = buildLane();
    const modeOf = (setpointW: number) => Math.sign(setpointW);
    const battery = { reported: Number.NaN };
    lane.owned.response = {
      kind: 'follows_meter',
      reportsSetpoint: (setpointW: number) => battery.reported === modeOf(setpointW),
    };
    return { ...lane, report: (setpointW: number) => { battery.reported = modeOf(setpointW); } };
  };

  it('confirms a command once the battery reports its mode, and sends it once', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(-1000, 0);
    lane.read(-200, 3800, 30_000);
    expect(lane.lane.hasDrift(setpoint(-1000))).toBe(false);
    lane.report(-1000);
    lane.read(-200, 3800, 40_000);
    // Past the window it stays confirmed: no re-send.
    lane.read(-200, 3800, CONTROL_COMMAND_CONFIRMATION_MS + 60_000);
    expect(lane.lane.hasDrift(setpoint(-1000))).toBe(false);
    expect(lane.apply).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for a new setpoint whose mode the battery already reports', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(-1000, 0);
    lane.report(-1000);
    lane.read(-300, 3700, 30_000);
    // The plan resizes the discharge each reading; the mode stays the same.
    expect(lane.lane.hasDrift(setpoint(-460))).toBe(false);
    expect(lane.lane.hasDrift(setpoint(-270))).toBe(false);
    // A setpoint in another mode is a command, once the discharge it started held for its dwell.
    lane.read(-300, 3700, DIRECTION_DWELL_MS);
    expect(lane.lane.hasDrift(setpoint(0))).toBe(true);
    expect(lane.apply).toHaveBeenCalledTimes(1);
  });

  it('sends a command again when the battery kept its old mode past the window (a change its app dropped)', async () => {
    const lane = buildMeterFollowingLane();
    lane.report(0);
    await lane.send(-1000, 0);
    lane.read(0, 4000, 30_000);
    expect(lane.lane.hasDrift(setpoint(-1000))).toBe(false);
    lane.read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS + 1_000);
    expect(lane.lane.hasDrift(setpoint(-1000))).toBe(true);
    expect(lane.verdict()).not.toBe('not_responding');
    await lane.send(-1000, CONTROL_COMMAND_CONFIRMATION_MS + 2_000);
    expect(lane.apply).toHaveBeenCalledTimes(2);
  });

  it('reads a battery that left PELS\'s modes after the window as taken over', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(-1000, 0);
    lane.owned.takenOver = true;
    lane.read(0, 4000, CONTROL_COMMAND_CONFIRMATION_MS + 1_000);
    expect(lane.verdict()).toBe('not_responding');
    expect(lane.lane.hasDrift(setpoint(-1000))).toBe(false);
  });

  it('learns no delivery ceiling from a discharge that covers only what the house imports', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(-2000, 0);
    lane.report(-2000);
    lane.read(-300, 3700, VERIFICATION_MAX_WAIT_MS + 1_000);
    const read = lane.ledger.read(BATTERY, RANGE, Date.now());
    expect(read.deliveryCeilingW).toBe(-RANGE.minW);
    expect(read.chargeCeiling.everyLevelW).toBe(RANGE.maxW);
  });

  it('learns no charge ceiling from a charge that takes only the surplus', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(1500, 0);
    lane.report(1500);
    lane.read(400, -100, VERIFICATION_MAX_WAIT_MS + 1_000);
    expect(lane.ledger.read(BATTERY, RANGE, Date.now()).chargeCeiling.everyLevelW).toBe(RANGE.maxW);
  });

  it('never judges a battery idle for lack of import not responding', async () => {
    const lane = buildMeterFollowingLane();
    await lane.send(-1500, 0);
    lane.report(-1500);
    lane.read(0, 0, VERIFICATION_MAX_WAIT_MS + 1_000);
    lane.read(0, 0, VERIFICATION_MAX_WAIT_MS + 120_000);
    expect(lane.verdict()).toBe('unverified');
    expect(lane.lane.hasDrift(setpoint(-1500))).toBe(false);
  });
});

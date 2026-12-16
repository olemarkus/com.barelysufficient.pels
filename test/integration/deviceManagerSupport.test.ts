import { resolveEvTargetPowerConfirmedProfile } from '../../lib/device/targetPowerReachability';
import type { Mock } from 'vitest';
import {
  createTestDeviceTransport,
  seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import type { EvObservedProbe } from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { transportSnapshotFixture, transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import type { Logger } from '../../lib/utils/types';
import {
  getCanSetControl,
  getControlCapabilityId,
  getEvCharging,
  getCurrentOn,
  getEvChargingState,
  logEvCapabilityAccepted,
  logEvCapabilityRequest,
  logEvSnapshotChanges,
} from '../../lib/device/managerControl';
import {
  buildTargets,
  getExactPowerCapabilityValue,
  getCurrentTemperature,
  resolveDeviceCapabilities,
} from '../../lib/device/transport/managerParse';
import { resolveCandidateCapabilities } from '../../lib/device/managerNativeEv';
import { getBinaryControlPlan } from '../../lib/executor/binaryControlPreflight';
import {
  reconcileRealtimeDeviceUpdate,
  updateLastKnownPower,
} from '../../lib/device/managerRuntime';
import { TransportObservationState } from '../../lib/device/transport/transportObservationState';
import {
  getRawDevice,
  readRawDeviceInventory,
  hasRestClient,
  logDeviceTransportRuntimeError,
  setRawCapabilityValue,
  setRestClient,
  writeErrorToStderr,
} from '../../lib/device/transport/managerHomeyApi';
import { fetchDevicesByIds } from '../../lib/device/transport/managerFetch';
import type Homey from 'homey';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import {
  PEAK_REANCHOR_INTERVAL_MS,
  PEAK_WINDOW_MS,
  type LearnedPeaksByDeviceId,
} from '../../lib/device/devicePowerPeak';
import { mockHomeyInstance } from '../mocks/homey';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

async function collectRows(rows: AsyncIterable<unknown>): Promise<unknown[]> {
  const result: unknown[] = [];
  for await (const row of rows) result.push(row);
  return result;
}

const createLogger = () => ({
  log: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  structuredLog: {
    debug: vi.fn(),
    warn: vi.fn(),
  },
}) as unknown as Logger & {
  log: Mock;
  debug: Mock;
  error: Mock;
  structuredLog: { debug: Mock; warn: Mock };
};

const mockRestClient = { get: vi.fn(), put: vi.fn() };

// A transport module that has never been handed a REST client: what every
// caller sees before `initHomeyHttpClient` has run.
const importUninitializedHomeyApi = async (): Promise<
  typeof import('../../lib/device/transport/managerHomeyApi.ts')
> => {
  vi.resetModules();
  return import('../../lib/device/transport/managerHomeyApi.ts');
};

describe('device manager support helpers', () => {
  // The device-lane debug events go through `getDebugEmitter('devices', 'devices')`,
  // not the injected logger, so they are read back from the structured capture.
  let logCapture: LoggerCapture;

  beforeEach(() => {
    logCapture = captureLogger();
    mockRestClient.get.mockClear();
    mockRestClient.put.mockClear();
    setRestClient(mockRestClient);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    logCapture.restore();
  });

  it('resolves EV control capability and charging state helpers', () => {
    const capabilityObj = {
      evcharger_charging: { value: false, setable: true },
      evcharger_charging_state: { value: 'plugged_in_paused' },
      onoff: { value: true, setable: false },
      measure_temperature: { value: 21 },
      target_temperature: { value: 22, units: 'C', min: 35, max: 75, step: 5 },
    };

    expect(getControlCapabilityId({ deviceClassKey: 'evcharger', capabilities: ['onoff', 'evcharger_charging'] })).toBe('evcharger_charging');
    expect(getControlCapabilityId({ deviceClassKey: 'socket', capabilities: ['onoff'] })).toBe('onoff');
    expect(getControlCapabilityId({ deviceClassKey: 'evcharger', capabilities: ['onoff'] })).toBeUndefined();
    expect(getCurrentOn(capabilityObj, undefined)).toBeUndefined();
    expect(getCurrentOn(capabilityObj, 'evcharger_charging')).toBe(false);
    expect(getCurrentOn(
      { evcharger_charging_state: { value: 'plugged_in_paused' } },
      'evcharger_charging',
    )).toBeUndefined();
    expect(getCurrentOn(
      { evcharger_charging_state: { value: 'plugged_in_charging' } },
      'evcharger_charging',
    )).toBeUndefined();
    // Charging-state telemetry does not redefine the command/readback axis.
    expect(getCurrentOn(
      {
        evcharger_charging: { value: true },
        evcharger_charging_state: { value: 'plugged_in_paused' },
      },
      'evcharger_charging',
    )).toBe(true);
    expect(getCurrentOn(
      {
        evcharger_charging: { value: true },
        evcharger_charging_state: { value: 'plugged_out' },
      },
      'evcharger_charging',
    )).toBe(true);
    expect(getCurrentOn(
      { onoff: { value: true } },
      'onoff',
    )).toBe(true);
    expect(getCanSetControl('evcharger_charging', capabilityObj)).toBe(true);
    expect(getCanSetControl('onoff', capabilityObj)).toBe(false);
    expect(getEvCharging(capabilityObj)).toBe(false);
    expect(getEvChargingState(capabilityObj)).toBe('plugged_in_paused');
    expect(getCurrentTemperature(capabilityObj)).toBe(21);
    expect(buildTargets({
      targetCaps: ['target_temperature'],
      capabilityObj,
      deviceLabel: 'Device',
    })).toEqual([{
      id: 'target_temperature',
      value: 22,
      unit: 'C',
      min: 35,
      max: 75,
      step: 5,
    }]);

    expect(buildTargets({
      targetCaps: ['target_temperature'],
      capabilityObj: {
        target_temperature: { value: 'invalid', units: 'C', min: 35, max: 75, step: 5 },
      },
      deviceId: 'broken-device',
      deviceLabel: 'Broken Device',
    })).toEqual([]);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_capability_value_malformed',
      deviceId: 'broken-device',
      deviceName: 'Broken Device',
      capabilityId: 'target_temperature',
      rawValue: 'invalid',
    }));
  });

  it('logs EV command and snapshot changes', () => {
    const previousSnapshot: (TransportDeviceSnapshot & EvObservedProbe)[] = transportSnapshotFixtures([
      { available: true, id: 'ev1', name: 'EV 1', deviceClass: 'evcharger', targets: [], binaryControl: { on: false }, evChargingState: 'plugged_in_paused', expectedPowerKw: 0, expectedPowerSource: 'default', binaryCapabilityId: 'evcharger_charging' },
    ]);
    const nextSnapshot: (TransportDeviceSnapshot & EvObservedProbe)[] = transportSnapshotFixtures([
      { available: true, id: 'ev1', name: 'EV 1', deviceClass: 'evcharger', targets: [], binaryControl: { on: true }, evChargingState: 'plugged_in_charging', expectedPowerKw: 7.2, expectedPowerSource: 'default', binaryCapabilityId: 'evcharger_charging' },
      { available: true, id: 'ev2', name: 'EV 2', deviceClass: 'evcharger', targets: [], binaryControl: { on: false }, evChargingState: 'plugged_out', expectedPowerKw: 0, expectedPowerSource: 'default', binaryCapabilityId: 'evcharger_charging' },
    ]);

    logEvCapabilityRequest('ev1', 'evcharger_charging', true, previousSnapshot[0]);
    logEvCapabilityAccepted('ev1', 'evcharger_charging', true, nextSnapshot[0]);
    logEvSnapshotChanges({ previousSnapshot, nextSnapshot });
    logEvSnapshotChanges({ previousSnapshot: nextSnapshot, nextSnapshot: [nextSnapshot[0]] });

    const devicesDebug = { component: 'devices', debugTopic: 'devices' };
    expect(logCapture.findEvent('ev_command_requested')).toMatchObject({ ...devicesDebug, deviceId: 'ev1' });
    expect(logCapture.findEvent('ev_command_accepted')).toMatchObject({ ...devicesDebug, deviceId: 'ev1' });
    expect(logCapture.findEvent('ev_snapshot_changed')).toMatchObject({ ...devicesDebug, deviceName: 'EV 1' });
    expect(logCapture.findEvent('ev_snapshot_discovered')).toMatchObject({ ...devicesDebug, deviceName: 'EV 2' });
    expect(logCapture.findEvent('ev_snapshot_removed')).toMatchObject({ ...devicesDebug, deviceName: 'EV 2' });
  });

  it('resolves device parse capabilities and power capability lookup', () => {
    expect(resolveDeviceCapabilities({
      deviceClassKey: 'evcharger',
      deviceId: 'ev1',
      deviceLabel: 'EV 1',
      capabilities: ['measure_power'],
    })).toBeNull();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'device_skipped_missing_capability',
      deviceId: 'ev1',
      missingCapability: 'evcharger_charging',
    }));
    // Plug-state observation is independent of the valid power/control facets.
    expect(resolveCandidateCapabilities(
      { deviceClassKey: 'evcharger', deviceId: 'ev2', deviceLabel: 'EV 2' },
      { capabilities: ['evcharger_charging', 'measure_power'] },
    )).toEqual({ targetCaps: [], hasPower: true });
    expect(resolveCandidateCapabilities(
      { deviceClassKey: 'evcharger', deviceId: 'ev3', deviceLabel: 'EV 3' },
      { capabilities: ['target_power', 'measure_power'], controlAdapter: {
        kind: 'capability_adapter', activationAvailable: true, activationRequired: false, activationEnabled: true,
      } },
    )).toEqual({ targetCaps: [], hasPower: true });
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'device_skipped_missing_capability', missingCapability: 'evcharger_charging_state',
    }));
    expect(resolveDeviceCapabilities({
      deviceClassKey: 'heater',
      deviceId: 'heater1',
      deviceLabel: 'Heater',
      capabilities: ['measure_temperature', 'target_temperature', 'measure_power'],
    })).toEqual({ targetCaps: ['target_temperature'], hasPower: true });
    expect(resolveDeviceCapabilities({
      deviceClassKey: 'socket',
      deviceId: 'socket1',
      deviceLabel: 'Socket',
      capabilities: ['measure_power', 'onoff'],
    })).toEqual({ targetCaps: [], hasPower: true });
    expect(resolveDeviceCapabilities({
      deviceClassKey: 'socket',
      deviceId: 'socket2',
      deviceLabel: 'Socket 2',
      capabilities: ['measure_power.internal', 'onoff'],
    })).toEqual({ targetCaps: [], hasPower: false });
    expect(getExactPowerCapabilityValue(
      ['measure_power'],
      { measure_power: { value: 400 } },
      'measure_power',
    )).toBe(400);
    expect(getExactPowerCapabilityValue(
      ['measure_power.internal'],
      { 'measure_power.internal': { value: 400 } },
      'measure_power',
    )).toBeUndefined();
  });

  it('updates runtime device manager power state helpers', async () => {
    const logger = createLogger();
    const state = {
      lastKnownPowerKw: { dev1: { kw: 0.5, observedAtMs: 0 } },
      peakReadings: new Map(),
      lastPeakPowerLogByDevice: new Map(),
    };
    // Readings above the standing peak count once three have reached a level:
    // the peak is the third-highest of them.
    [1.2, 1.3].forEach((kw) => updateLastKnownPower({
      state, deviceId: 'dev1', sourceDeviceId: 'dev1', measuredKw: kw, deviceLabel: 'Device 1', nowMs: 0,
    }));
    expect(state.lastKnownPowerKw.dev1?.kw).toBe(0.5);
    updateLastKnownPower({
      state, deviceId: 'dev1', sourceDeviceId: 'dev1', measuredKw: 1.25, deviceLabel: 'Device 1', nowMs: 0,
    });
    expect(state.lastKnownPowerKw.dev1?.kw).toBe(1.2);

    const mockGet = vi.fn().mockResolvedValue([{ id: 'direct' }]);
    setRestClient({ get: mockGet, put: vi.fn() });
    await expect(readRawDeviceInventory(collectRows)).resolves.toEqual([{ id: 'direct' }]);

    mockGet.mockResolvedValue({ wrapped: { id: 'wrapped' } });
    await expect(readRawDeviceInventory(collectRows)).resolves.toEqual([{ id: 'wrapped' }]);

    mockGet.mockResolvedValue([]);
    await expect(readRawDeviceInventory(collectRows)).resolves.toEqual([]);
    mockGet.mockResolvedValue({});
    await expect(readRawDeviceInventory(collectRows)).resolves.toEqual([]);

    const uninitialized = await importUninitializedHomeyApi();
    await expect(uninitialized.readRawDeviceInventory(collectRows)).rejects.toThrow('REST client not initialized');

    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    writeErrorToStderr('device manager failed', new Error('boom'));
    expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('device manager failed'));

    logDeviceTransportRuntimeError(logger, { event: 'device_manager_runtime_failed' }, new Error('runtime boom'));
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'device_manager_runtime_failed',
      err: expect.any(Error),
    }));
    expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('device_manager_runtime_failed'));

    logDeviceTransportRuntimeError(logger, { event: 'device_manager_string_failure' }, 'string boom');
    const stringFailureCall = logger.error.mock.calls.find(
      ([payload]) => (payload as { event?: string })?.event === 'device_manager_string_failure',
    )?.[0] as { err?: unknown } | undefined;
    expect(stringFailureCall?.err).toBeInstanceOf(Error);
    expect((stringFailureCall?.err as Error).message).toBe('string boom');
  });

  it.each([null, undefined, 'unreadable', 0, true])('rejects an unreadable device inventory envelope (%s)', async (response) => {
    mockRestClient.get.mockResolvedValueOnce(response);

    await expect(readRawDeviceInventory(collectRows)).rejects.toThrow('Invalid response for device inventory');
  });

  it('announces a re-anchored window even when the peak reads the same', () => {
    // The persistence write-back hangs off this callback. A reading equal to the
    // standing peak changes no calibration input, so the seam it used to hang off
    // never fired — and the log dedupe below would swallow it too, which is why
    // the announcement sits ahead of it.
    const state = {
      lastKnownPowerKw: { dev1: { kw: 2, observedAtMs: 0 } },
      peakReadings: new Map(),
      lastPeakPowerLogByDevice: new Map(),
    };
    const onPeakChanged = vi.fn();

    // A match before the anchor is a re-anchor interval old moves nothing.
    updateLastKnownPower({
      state, deviceId: 'dev1', sourceDeviceId: 'dev1', measuredKw: 2, deviceLabel: 'Device 1', nowMs: 60_000, onPeakChanged,
    });
    expect(onPeakChanged).not.toHaveBeenCalled();

    updateLastKnownPower({
      state,
      deviceId: 'dev1',
      sourceDeviceId: 'dev1',
      measuredKw: 2,
      deviceLabel: 'Device 1',
      nowMs: PEAK_REANCHOR_INTERVAL_MS,
      onPeakChanged,
    });
    expect(state.lastKnownPowerKw.dev1?.observedAtMs).toBe(PEAK_REANCHOR_INTERVAL_MS);
    expect(onPeakChanged).toHaveBeenCalledTimes(1);

    // A lower reading inside the open window moves nothing, so it announces nothing.
    updateLastKnownPower({
      state,
      deviceId: 'dev1',
      sourceDeviceId: 'dev1',
      measuredKw: 1,
      deviceLabel: 'Device 1',
      nowMs: PEAK_REANCHOR_INTERVAL_MS + 1000,
      onPeakChanged,
    });
    expect(onPeakChanged).toHaveBeenCalledTimes(1);
  });

  it('resets the peak sample window when the selected meter changes without reporting a reading', () => {
    const state = { lastKnownPowerKw: {} as LearnedPeaksByDeviceId, peakReadings: new Map() };
    const read = (sourceDeviceId: string, measuredKw: number | undefined) => updateLastKnownPower({
      state, deviceId: 'heater', sourceDeviceId, measuredKw, deviceLabel: 'Heater', nowMs: 0,
    });

    read('socket-a', 2);
    read('socket-a', 2.1);
    read('socket-b', undefined);
    read('socket-a', 2.2);
    expect(state.lastKnownPowerKw.heater).toBeUndefined();
    read('socket-a', 2.3);
    read('socket-a', 2.4);
    expect(state.lastKnownPowerKw.heater).toMatchObject({ kw: 2.2, sourceDeviceId: 'socket-a' });
  });

  it('retires a stored external peak when the first read after boot uses native power', () => {
    const state = {
      lastKnownPowerKw: { heater: { kw: 2.8, observedAtMs: 0, sourceDeviceId: 'socket-a' } },
      peakReadings: new Map(),
    };
    const onPeakChanged = vi.fn();
    updateLastKnownPower({
      state, deviceId: 'heater', sourceDeviceId: 'heater', measuredKw: undefined,
      deviceLabel: 'Heater', nowMs: 0, onPeakChanged,
    });
    expect(state.lastKnownPowerKw.heater).toBeUndefined();
    expect(onPeakChanged).toHaveBeenCalledOnce();
  });

  it('retires an expired peak with its readings instead of re-anchoring it from them', () => {
    const state = {
      lastKnownPowerKw: { dev1: { kw: 3, observedAtMs: 0 } },
      peakReadings: new Map(),
      lastPeakPowerLogByDevice: new Map(),
    };
    const onPeakChanged = vi.fn();
    const read = (measuredKw: number, nowMs: number): void => updateLastKnownPower({
      state, deviceId: 'dev1', sourceDeviceId: 'dev1', measuredKw, deviceLabel: 'Device 1', nowMs, onPeakChanged,
    });
    [3, 3.1, 3.2].forEach((kw) => read(kw, 0));
    expect(state.lastKnownPowerKw.dev1?.kw).toBe(3);

    // The device then holds a steady 1 kW until the window has closed: the old
    // readings must not name 3 kW again.
    const afterWindowMs = PEAK_WINDOW_MS + 1;
    read(1, 1000);
    onPeakChanged.mockClear();
    read(1, afterWindowMs);
    read(1, afterWindowMs + 60_000);
    expect(state.lastKnownPowerKw.dev1).toBeUndefined();
    expect(onPeakChanged).toHaveBeenCalledTimes(1);

    // Three readings at the new level make it the peak.
    read(1.01, afterWindowMs + 120_000);
    read(1, afterWindowMs + 180_000);
    read(1.02, afterWindowMs + 240_000);
    expect(state.lastKnownPowerKw.dev1?.kw).toBe(1);
  });

  it('forwards the learned-peak announcement from the transport parse path', async () => {
    // Covers the wiring the persistence depends on end to end: the callback is
    // handed to `DeviceTransport` on its power bag and has to reach
    // `updateLastKnownPower` through the parse pipeline.
    const onLearnedPeakChanged = vi.fn();
    const lastKnownPowerKw: LearnedPeaksByDeviceId = {};
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger() as unknown as Logger,
      { flowBacked: { persistLearnedPeaks: onLearnedPeakChanged } },
      { lastKnownPowerKw },
    );

    const heaterReporting = (watts: number, lastUpdated: string): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
      id: 'heater-1',
      name: 'Heater',
      class: 'heater',
      capabilities: ['onoff', 'measure_power'],
      available: true,
      ready: true,
      capabilitiesObj: {
        onoff: { value: true, lastUpdated },
        measure_power: { value: watts, lastUpdated },
      },
    } as unknown as HomeyDeviceLike);
    const firstReport = new Date(Date.now() - 60_000).toISOString();

    // The first report is one reading however often it is read and whatever
    // date it carries, and a second is not enough: no peak yet.
    await seedTransportDevices(deviceManager, [heaterReporting(1800, firstReport)]);
    await seedTransportDevices(deviceManager, [heaterReporting(1800, firstReport)]);
    await seedTransportDevices(deviceManager, [
      heaterReporting(1800, new Date(Date.now() - 45_000).toISOString()),
    ]);
    await seedTransportDevices(deviceManager, [
      heaterReporting(1820, new Date(Date.now() - 30_000).toISOString()),
    ]);
    expect(lastKnownPowerKw['heater-1']).toBeUndefined();
    expect(onLearnedPeakChanged).not.toHaveBeenCalled();

    await seedTransportDevices(deviceManager, [heaterReporting(1810, new Date().toISOString())]);
    expect(lastKnownPowerKw['heater-1']?.kw).toBeCloseTo(1.8);
    expect(onLearnedPeakChanged).toHaveBeenCalled();
  });

  it('dedupes peak-power updates within the same rounded band', () => {
    const state = {
      lastKnownPowerKw: { dev1: { kw: 1.231, observedAtMs: 0 } },
      peakReadings: new Map(),
      lastPeakPowerLogByDevice: new Map(),
    };

    // The peak is the third-highest reading so far: 1.232 after three readings
    // (the standing band), 1.234 after four (same band), 1.29 after five.
    [1.232, 1.234, 1.29, 1.3, 1.31].forEach((kw) => updateLastKnownPower({
      state, deviceId: 'dev1', sourceDeviceId: 'dev1', measuredKw: kw, deviceLabel: 'Device 1', nowMs: 0,
    }));

    const peakEvents = logCapture.findEvents('power_estimate_peak_updated');
    expect(peakEvents).toHaveLength(2);
    expect(peakEvents[0]).toMatchObject({ component: 'devices', debugTopic: 'devices', peakKw: 1.23 });
    expect(peakEvents[1]).toMatchObject({ component: 'devices', debugTopic: 'devices', peakKw: 1.29 });
  });

  it('does not probe an empty capability id when no binary control capability is known', () => {
    const latestSnapshot: TransportDeviceSnapshot[] = [];
    const capabilityAccesses: string[] = [];
    const capabilitiesObj = new Proxy({}, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') capabilityAccesses.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    });

    const result = reconcileRealtimeDeviceUpdate({
      latestSnapshot,
      observationState: new TransportObservationState(),
      device: {
        id: 'dev-1',
        expectedPowerKw: 1,
        capabilitiesObj,
      } as never,
      parseDevice: () => ({
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Device 1',
        binaryControl: { on: true },
        targets: [],
      } as never),
    });

    expect(result.observedControlStateChanged).toBe(false);
    expect(capabilityAccesses).not.toContain('');
  });

  it('does not let an older bundled device update roll back exact step evidence', () => {
    const newerObservedAtMs = new Date('2026-04-01T12:00:00.000Z').getTime();
    const olderObservedAtMs = new Date('2026-04-01T11:59:00.000Z').getTime();
    const config = { preset: 'ev_charger_1_phase' as const, max: 7360 };
    const latestSnapshot: TransportDeviceSnapshot[] = transportSnapshotFixtures([{ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
      id: 'ev-1',
      name: 'Charger',
      controlModel: 'stepped_load',
      controlAdapter: { kind: 'capability_adapter', activationAvailable: false,
        activationRequired: false, activationEnabled: true },
      targetPowerConfig: config,
      steppedLoadProfile: resolveEvTargetPowerConfirmedProfile(config, 5750),
      targets: [{ id: 'target_power', value: 5_750, unit: 'W' }],
      reportedStepId: '25a',
      reportedStepPowerW: 5_750,
      reportedStepObservedAtMs: newerObservedAtMs,
    }]);

    reconcileRealtimeDeviceUpdate({
      latestSnapshot,
      observationState: new TransportObservationState(),
      device: { ...HOMEY_DEVICE_FIELDS, id: 'ev-1', name: 'Charger' },
      parseDevice: () => transportSnapshotFixture({ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
        id: 'ev-1',
        name: 'Charger',
        controlModel: 'stepped_load',
        controlAdapter: { kind: 'capability_adapter', activationAvailable: false,
          activationRequired: false, activationEnabled: true },
        targetPowerConfig: config,
        steppedLoadProfile: resolveEvTargetPowerConfirmedProfile(config, 5520),
        targets: [{ id: 'target_power', value: 5_520, unit: 'W' }],
        reportedStepId: '24a',
        reportedStepPowerW: 5_520,
        reportedStepObservedAtMs: olderObservedAtMs,
      }),
    });

    expect(latestSnapshot[0]).toMatchObject({
      reportedStepId: '25a',
      reportedStepPowerW: 5_750,
      reportedStepObservedAtMs: newerObservedAtMs,
      steppedLoadProfile: { steps: expect.arrayContaining([
        { id: '25a', planningPowerW: 5750, planningCurrentA: 25 },
      ]) },
      targets: [{ id: 'target_power', value: 5_750, unit: 'W' }],
    });
  });

  it('hasRestClient reflects current state', async () => {
    expect(hasRestClient()).toBe(true);
    const uninitialized = await importUninitializedHomeyApi();
    expect(uninitialized.hasRestClient()).toBe(false);
    uninitialized.setRestClient({ get: vi.fn(), put: vi.fn() });
    expect(uninitialized.hasRestClient()).toBe(true);
  });

  it('setRawCapabilityValue calls PUT with correct path and payload, transaction id included', async () => {
    const mockPut = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: vi.fn(), put: mockPut });

    await setRawCapabilityValue('dev-1', 'target_temperature', 22, 'pels-tx-1');

    expect(mockPut).toHaveBeenCalledWith(
      'manager/devices/device/dev-1/capability/target_temperature',
      { value: 22, transactionId: 'pels-tx-1' },
    );
  });

  it('setRawCapabilityValue throws and logs on PUT failure', async () => {
    const mockPut = vi.fn().mockRejectedValue(new Error('network error'));
    setRestClient({ get: vi.fn(), put: mockPut });
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(setRawCapabilityValue('dev-1', 'onoff', true, 'pels-tx-2')).rejects.toThrow('network error');
    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining('setRawCapabilityValue PUT'),
    );
  });

  it('setRawCapabilityValue throws when REST client is not initialized', async () => {
    const uninitialized = await importUninitializedHomeyApi();
    await expect(uninitialized.setRawCapabilityValue('dev-1', 'onoff', true, 'pels-tx-3'))
      .rejects.toThrow('REST client not initialized');
  });

  it('getRawDevice returns a single device by ID', async () => {
    const device = { id: 'dev-1', name: 'Heater' };
    const mockGet = vi.fn().mockResolvedValue(device);
    setRestClient({ get: mockGet, put: vi.fn() });

    const result = await getRawDevice('dev-1');
    expect(result).toEqual(device);
    expect(mockGet).toHaveBeenCalledWith('manager/devices/device/dev-1');
  });

  it('getRawDevice throws on invalid response', async () => {
    const mockGet = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: mockGet, put: vi.fn() });

    await expect(getRawDevice('dev-1')).rejects.toThrow('Invalid response for device dev-1');
  });

  it('getRawDevice throws when REST client is not initialized', async () => {
    const uninitialized = await importUninitializedHomeyApi();
    await expect(uninitialized.getRawDevice('dev-1'))
      .rejects.toThrow('REST client not initialized');
  });

  it('compacts a fast by-id response before the slower one finishes and preserves order', async () => {
    let release!: (value: unknown) => void;
    const slow = new Promise((resolve) => { release = resolve; });
    const readUi = vi.fn(() => ({}));
    const fast = { ...HOMEY_DEVICE_FIELDS, id: 'b', name: 'B', get ui() { return readUi(); } };
    setRestClient({ get: vi.fn().mockReturnValueOnce(slow).mockResolvedValueOnce(fast), put: vi.fn() });
    const pending = fetchDevicesByIds(['a', 'b'], createLogger());
    await vi.waitFor(() => expect(readUi).toHaveBeenCalled());
    release({ ...HOMEY_DEVICE_FIELDS, id: 'a', name: 'A' });
    const result = await pending;
    expect(result.devices.map((device) => device.id)).toEqual(['a', 'b']);
    expect(result.devices[1]).not.toHaveProperty('ui');
  });

  it('propagates parser exceptions without falling back to an inventory read', async () => {
    const payload = { get id() { throw new Error('unexpected parser error'); } };
    setRestClient({ get: vi.fn().mockResolvedValue(payload), put: vi.fn() });
    const fallback = vi.fn();
    await expect(fetchDevicesByIds(['a'], createLogger(), fallback)).rejects.toThrow('unexpected parser error');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('fetchDevicesByIds returns all devices on success', async () => {
    const devices = [
      { ...HOMEY_DEVICE_FIELDS, id: 'a', name: 'A' },
      { ...HOMEY_DEVICE_FIELDS, id: 'b', name: 'B' },
    ];
    const mockGet = vi.fn()
      .mockResolvedValueOnce(devices[0])
      .mockResolvedValueOnce(devices[1]);
    setRestClient({ get: mockGet, put: vi.fn() });
    const logger = createLogger();

    const result = await fetchDevicesByIds(['a', 'b'], logger);

    expect(result.fetchSource).toBe('targeted_by_id');
    expect(result.devices).toEqual(devices);
  });

  it('fetchDevicesByIds returns empty list for empty IDs', async () => {
    const logger = createLogger();
    const result = await fetchDevicesByIds([], logger);
    expect(result.devices).toEqual([]);
    expect(result.fetchSource).toBe('targeted_by_id');
  });

  // A targeted (by-id) refresh is update-only. When SOME ids fail but at least
  // one succeeds, the surviving devices commit and the failed ids are simply
  // absent from this cycle — no cascade to the bulk full fetch.
  it('fetchDevicesByIds commits the surviving devices on a partial failure (no full fetch)', async () => {
    const deviceA = { ...HOMEY_DEVICE_FIELDS, id: 'a', name: 'A' };
    // `manager/devices/device/a` resolves; `.../b` rejects; the bulk full-fetch
    // path (`manager/devices/device`, no id) must never be hit.
    const mockGet = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device/a') return deviceA;
      if (path === 'manager/devices/device/b') throw new Error('404');
      throw new Error(`unexpected full fetch: ${path}`);
    });
    setRestClient({ get: mockGet, put: vi.fn() });
    const logger = createLogger();

    const result = await fetchDevicesByIds(['a', 'b'], logger);

    expect(result.fetchSource).toBe('targeted_by_id');
    expect(result.devices).toEqual([deviceA]);
    expect(result.devices.map((d) => (d as { id: string }).id)).not.toContain('b');
    // The bulk full-fetch path was never called — no cascade.
    expect(mockGet).not.toHaveBeenCalledWith('manager/devices/device');
    // Structured log records the partial outcome with the failure count, with
    // per-fetch context (logger.structuredLog), not the module-scope logger.
    expect(logger.structuredLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'targeted_fetch_partial', succeeded: 1, failed: 1 }),
    );
  });

  // When EVERY requested id fails, there is nothing to commit, so the
  // authoritative full-fetch recovery path still fires.
  it('fetchDevicesByIds falls back to full fetch when every requested id fails', async () => {
    const allDevices = [
      { ...HOMEY_DEVICE_FIELDS, id: 'a', name: 'A' },
      { ...HOMEY_DEVICE_FIELDS, id: 'b', name: 'B' },
      { ...HOMEY_DEVICE_FIELDS, id: 'c', name: 'C' },
    ];
    const fullFetch = vi.fn();
    const mockGet = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') {
        fullFetch();
        return Object.fromEntries(allDevices.map((d) => [d.id, d]));
      }
      // Every targeted by-id read fails.
      throw new Error('not found');
    });
    setRestClient({ get: mockGet, put: vi.fn() });
    const logger = createLogger();

    const result = await fetchDevicesByIds(['a', 'b'], logger);

    expect(result.fetchSource).toBe('raw_manager_devices');
    expect(result.devices).toHaveLength(3);
    expect(fullFetch).toHaveBeenCalled();
    expect(logCapture.findEvent('targeted_fetch_fallback_to_full')).toMatchObject({
      component: 'devices', debugTopic: 'devices', failures: 2,
    });
    expect(logCapture.findEvent('manager_api_devices_returned')).toMatchObject({
      component: 'devices', debugTopic: 'devices', validDevices: 3, invalidEntries: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Test 1.4 / Regression 5.4: parser acceptance ≠ turn_off actuation eligibility
//
// A temperature-capable stepped device may be accepted by the parser even when
// it lacks an onoff capability. However, parser acceptance does NOT mean the
// device is eligible for turn_off actuation: getBinaryControlPlan returns null
// without onoff, so no binary command can be issued.
// ---------------------------------------------------------------------------

describe('parser-valid device without onoff is not eligible for turn_off actuation (Test 1.4 / Regression 5.4)', () => {
  it('resolveDeviceCapabilities accepts a temperature-capable device even without onoff', () => {
    // A stepped temperature water heater with target_temperature + measure_temperature
    // but no onoff capability — the parser accepts it because it has a target.
    const result = resolveDeviceCapabilities({
      deviceClassKey: 'thermostat',
      deviceId: 'dev-temp',
      deviceLabel: 'Hot Water Tank',
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
    });

    // Parser accepts the device (returns non-null)
    expect(result).not.toBeNull();
    expect(result?.targetCaps).toContain('target_temperature');
  });

  it('getBinaryControlPlan returns null for a snapshot without onoff — turn_off cannot actuate', () => {
    // Same device as above, represented as a runtime snapshot without onoff.
    // getBinaryControlPlan is the actuation gate: null means no binary command is possible.
    const result = getBinaryControlPlan({
      id: 'dev-temp',
      name: 'Hot Water Tank',
      // No binaryCapabilityId, no 'onoff' in capabilities
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
      canSetControl: true,
    } as never);

    // Null = no binary control plan = turn_off cannot actuate even though parser accepted.
    expect(result).toBeNull();
  });

  it('a parser-valid temperature device without onoff is rejected at the actuation gate', () => {
    // This is the combined assertion: the two facts above form a deliberate invariant.
    // Parser acceptance and actuation eligibility are distinct properties.
    const parseResult = resolveDeviceCapabilities({
      deviceClassKey: 'thermostat',
      deviceId: 'dev-temp',
      deviceLabel: 'Hot Water Tank',
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
    });
    const actuationGate = getBinaryControlPlan({
      id: 'dev-temp',
      name: 'Hot Water Tank',
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
      canSetControl: true,
    } as never);

    // Parser accepts; actuation gate rejects.
    expect(parseResult).not.toBeNull();
    expect(actuationGate).toBeNull();
  });
});

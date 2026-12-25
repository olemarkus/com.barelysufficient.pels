import Homey from 'homey';
import {
  createTestDeviceTransport,
  initWithLiveFeed,
  onObservedControlState,
  onObservedState,
  seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import {
  resolveNativeSteppedLoadCommand,
  resolveNativeSteppedLoadReportedStepId,
} from '../../lib/device/nativeSteppedLoadWiring';
import {
  buildEvTargetPowerCandidateProfile,
  buildTargetPowerReachabilityState,
} from '../../lib/device/targetPowerReachability';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import type { SteppedLoadProfile, TargetPowerSteppedLoadConfig } from '../../packages/contracts/src/types';
import type { DeviceCapabilityMap } from '../../lib/device/managerControl';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { mockHomeyInstance } from '../mocks/homey';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import { createEmptyEvCarLinkSnapshot } from '../../lib/device/evCarLinkSnapshot';
import { EV_CAR_LINK_SELF_STOP_MIN_MS } from '../../lib/device/evCarLink';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { normalizeUserFlowFacts } from '../../lib/flowApi/userFlows';

// Shapes are taken from a production Easee charger on the deployed Easee app
// 2.0.5: `target_charger_current` is the setable dynamic charger current in amps,
// and the driver id / owner uri are the app's.
const EASEE_ID = 'easee-1';

const evPreset: TargetPowerSteppedLoadConfig = {
  enabled: true,
  preset: 'ev_charger_1_phase',
  max: 7_360,
};

const continuousPowerConfig: TargetPowerSteppedLoadConfig = {
  enabled: true,
  min: 0,
  max: 7_000,
  step: 1_000,
};

const presetProfile: SteppedLoadProfile = buildEvTargetPowerCandidateProfile(evPreset);

const EASEE_CAPABILITIES = [
  'onoff',
  'target_circuit_current',
  'target_charger_current',
  'measure_power',
  'evcharger_charging',
  'evcharger_charging_state',
];

// When the production read was taken; Homey dates every value it holds.
const READ_AT = '2026-09-15T04:41:52.000Z';

const buildEaseeCapabilityObj = (
  capabilityOverrides: DeviceCapabilityMap = {},
): DeviceCapabilityMap => ({
  onoff: { value: true, setable: true, lastUpdated: READ_AT },
  target_circuit_current: { value: 32, setable: true, min: 0, max: 40 },
  target_charger_current: {
    value: 16,
    setable: true,
    min: 0,
    max: 40,
    lastUpdated: READ_AT,
  },
  measure_power: { value: 3_600, lastUpdated: READ_AT },
  evcharger_charging: { value: true, setable: true, lastUpdated: READ_AT },
  evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
  ...capabilityOverrides,
});

const buildEaseeCharger = (
  capabilityOverrides: DeviceCapabilityMap = {},
): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: EASEE_ID,
  name: 'Elbillader',
  class: 'evcharger',
  driverId: 'homey:app:no.easee:charger',
  ownerUri: 'homey:app:no.easee',
  capabilities: EASEE_CAPABILITIES,
  capabilitiesObj: buildEaseeCapabilityObj(capabilityOverrides),
  available: true,
  ready: true,
});

const createLogger = () => ({
  log: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  structuredLog: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}) as unknown as Logger;

const createEaseeTransport = (
  nativeWiringEnabled: boolean,
  targetPowerConfig: TargetPowerSteppedLoadConfig = evPreset,
) => createTestDeviceTransport(
  mockHomeyInstance as unknown as Homey.App,
  createLogger(),
  {
    settings: {
      getDeviceTargetPowerConfig: (deviceId) => (deviceId === EASEE_ID ? targetPowerConfig : undefined),
    },
    nativeWiring: { resolveNativeWiringEnabled: () => nativeWiringEnabled },
  },
);

const restoreMockRestClient = (): void => {
  setRestClient({
    get: (path) => mockHomeyInstance.api.get(path),
    post: (path, body) => mockHomeyInstance.api.post(path, body),
    put: (path, body) => mockHomeyInstance.api.put(path, body),
  });
};

let logCapture: LoggerCapture;
beforeEach(() => { logCapture = captureLogger(); });
afterEach(() => { logCapture.restore(); });

describe('Easee integration-derived Automatic profile', () => {
  afterEach(restoreMockRestClient);

  it.each([
    ['Locked to single phase', 'TN_3_PHASE', 230],
    ['Auto', 'TN_3_PHASE', 690],
    ['Auto', 'IT_3_PHASE', Math.sqrt(3) * 230],
  ] as const)('derives %s on %s without a PELS preset and keeps amp writes/readback', async (phaseMode, grid, wattsPerAmp) => {
    const device = {
      ...buildEaseeCharger({
        target_charger_current: { value: 10, setable: true, min: 0, max: 16, step: 1, lastUpdated: READ_AT },
        measure_power: { value: Math.round(10 * wattsPerAmp), lastUpdated: READ_AT },
      }),
      settings: { phaseMode, detectedPowerGridType: grid },
    };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: { getDevicePowerControlMode: () => 'automatic' },
      nativeWiring: { resolveNativeWiringEnabled: () => true },
    });
    try {
      await initWithLiveFeed(transport);
      const [parsed] = await seedTransportDevices(transport, [device]);
      const profile = parsed.steppedLoadProfile;
      if (!profile) throw new Error('Expected integration-derived Easee ladder');
      expect(parsed.targetPowerConfig).toBeUndefined();
      expect(parsed.automaticPowerControl).toEqual({ mode: 'automatic', profile });
      expect(profile.steps[1]).toEqual({ id: '6a', planningCurrentA: 6, planningPowerW: Math.round(6 * wattsPerAmp) });
      expect(profile.steps.at(-1)).toEqual({ id: '16a', planningCurrentA: 16, planningPowerW: Math.round(16 * wattsPerAmp) });
      expect(parsed.reportedStepId).toBe('10a');
      const put = vi.fn().mockResolvedValue(undefined);
      setRestClient({ get: vi.fn(), put });
      await transport.requestSteppedLoadStep({
        deviceId: device.id, profile, desiredStepId: '8a', planningCurrentA: 8,
        planningPowerW: Math.round(8 * wattsPerAmp),
      });
      expect(put.mock.calls).toEqual([[
        `manager/devices/device/${device.id}/capability/target_charger_current`, pelsCapabilityWrite(8),
      ]]);
      await emitCapability(device.id, 'target_charger_current', 12);
      expect(transport.getSnapshotByDeviceId(device.id)?.reportedStepId).toBe('12a');
    } finally {
      transport.destroy();
    }
  });

  it.each(['device_fetch', 'device_update'])('withholds the current step when %s rejects the current', async (source) => {
    const transport = createEaseeTransport(true);
    const valid = buildEaseeCharger();
    try {
      await initWithLiveFeed(transport);
      await seedTransportDevices(transport, [valid]);
      expect(transport.getSnapshotByDeviceId(valid.id)?.reportedStepId).toBe('16a');

      const invalid = buildEaseeCharger({
        target_charger_current: { ...valid.capabilitiesObj.target_charger_current, value: null },
      });
      if (source === 'device_update') emitDeviceUpdate(invalid);
      else await seedTransportDevices(transport, [invalid]);

      const snapshot = transport.getSnapshotByDeviceId(valid.id);
      expect(snapshot?.steppedLoadProfile).toBeDefined();
      expect(snapshot?.reportedStepId).toBeUndefined();
      expect(snapshot?.reportedStepObservedAtMs).toBeUndefined();
    } finally {
      transport.destroy();
    }
  });

  it.each(['automatic', 'manual'] as const)('keeps the saved phase model stored when the chosen mode is %s', async (mode) => {
    const saved = { enabled: true, preset: 'ev_charger_1_phase' as const, max: 7360 };
    const device = {
      ...buildEaseeCharger(),
      settings: { phaseMode: 'Auto', detectedPowerGridType: 'IT_3_PHASE', maxChargerCurrent: '16' },
    };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: { getDeviceTargetPowerConfig: () => saved, getDevicePowerControlMode: () => mode },
      nativeWiring: { resolveNativeWiringEnabled: () => true },
    });
    try {
      const [parsed] = await seedTransportDevices(transport, [device]);
      expect(parsed.automaticPowerControl?.mode).toBe(mode);
      expect(parsed.automaticPowerControl?.profile.steps[1]?.planningPowerW).toBe(Math.round(6 * Math.sqrt(3) * 230));
      expect(parsed.targetPowerConfig).toEqual(mode === 'manual' ? saved : undefined);
      expect(parsed.steppedLoadProfile?.steps[1]?.planningPowerW)
        .toBe(mode === 'manual' ? 1380 : Math.round(6 * Math.sqrt(3) * 230));
      expect(saved).toEqual({ enabled: true, preset: 'ev_charger_1_phase', max: 7360 });
      const profile = parsed.steppedLoadProfile;
      if (!profile) throw new Error('Expected Easee current ladder');
      const step = profile.steps.find((entry) => entry.id === '8a');
      if (!step) throw new Error('Expected 8 A on both control models');
      const put = vi.fn().mockResolvedValue(undefined);
      setRestClient({ get: vi.fn(), put });
      await transport.requestSteppedLoadStep({
        deviceId: device.id, profile, desiredStepId: step.id,
        planningPowerW: step.planningPowerW, planningCurrentA: step.planningCurrentA!,
      });
      expect(put.mock.calls).toEqual([[
        `manager/devices/device/${device.id}/capability/target_charger_current`, pelsCapabilityWrite(8),
      ]]);
    } finally {
      transport.destroy();
    }
  });

  it('refreshes Automatic power and current limits when the charger settings change', async () => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: { getDevicePowerControlMode: () => 'automatic' },
      nativeWiring: { resolveNativeWiringEnabled: () => true },
    });
    try {
      const initial = { ...buildEaseeCharger(), settings: {
        phaseMode: 'Auto', detectedPowerGridType: 'TN_3_PHASE', maxChargerCurrent: '32', circuitFuse: '32',
      } };
      const [tn] = await seedTransportDevices(transport, [initial]);
      expect(tn.steppedLoadProfile?.steps.at(-1)).toEqual({ id: '32a', planningPowerW: 22080, planningCurrentA: 32 });
      const changed = { ...buildEaseeCharger({
        target_charger_current: { value: 10, setable: true, min: 0, max: 20, step: 1, lastUpdated: READ_AT },
      }), settings: { phaseMode: 'Auto', detectedPowerGridType: 'IT_3_PHASE', maxChargerCurrent: '20', circuitFuse: '16' } };
      const [it] = await seedTransportDevices(transport, [changed]);
      expect(it.automaticPowerControl?.profile.steps.at(-1))
        .toEqual({ id: '16a', planningPowerW: Math.round(16 * Math.sqrt(3) * 230), planningCurrentA: 16 });
      expect(it.steppedLoadProfile).toEqual(it.automaticPowerControl?.profile);

      const [single] = await seedTransportDevices(transport, [{ ...changed, settings: {
        phaseMode: 'Locked to single phase', detectedPowerGridType: 'IT_3_PHASE', maxChargerCurrent: '8', circuitFuse: '16',
      } }]);
      expect(single.steppedLoadProfile?.steps[1]).toEqual({ id: '6a', planningPowerW: 1380, planningCurrentA: 6 });
      expect(single.steppedLoadProfile?.steps.at(-1)).toEqual({ id: '8a', planningPowerW: 1840, planningCurrentA: 8 });
    } finally {
      transport.destroy();
    }
  });

  it.each([
    ['unknown wiring', {}, 16],
    ['undetected grid', { phaseMode: 'Auto', detectedPowerGridType: 'NOT_YET_DETECTED' }, 16],
    ['missing amp maximum', { phaseMode: 'Auto', detectedPowerGridType: 'IT_3_PHASE' }, undefined],
    ['maximum below charging floor', { phaseMode: 'Auto', detectedPowerGridType: 'IT_3_PHASE' }, 5],
    ['invalid amp maximum', { phaseMode: 'Auto', detectedPowerGridType: 'IT_3_PHASE' }, Number.NaN],
  ] as const)('does not offer Automatic with %s', async (_case, settings, max) => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: { getDevicePowerControlMode: () => 'automatic' },
      nativeWiring: { resolveNativeWiringEnabled: () => true },
    });
    try {
      const [parsed] = await seedTransportDevices(transport, [{
        ...buildEaseeCharger({ target_charger_current: { value: 10, setable: true, min: 0, max, lastUpdated: READ_AT } }),
        settings,
      }]);
      expect(parsed.automaticPowerControl).toBeUndefined();
      expect(parsed.targetPowerConfig).toBeUndefined();
    } finally {
      transport.destroy();
    }
  });
});

describe('Easee native charger current', () => {
  it.each([false, true])('keeps a completed Easee physically connected with built-in control %s', async (builtIn) => {
    const device = buildEaseeCharger({
      charger_status: { value: 'Completed', lastUpdated: READ_AT },
      evcharger_charging: { value: false, lastUpdated: READ_AT },
      evcharger_charging_state: { value: 'plugged_out', lastUpdated: READ_AT },
      measure_power: { value: 0, lastUpdated: READ_AT },
    });
    device.capabilities = [...EASEE_CAPABILITIES, 'charger_status'];
    const [parsed] = await seedTransportDevices(createEaseeTransport(builtIn), [device]);
    expect(parsed.evChargingState).toBe('plugged_in_finished');
    // Under built-in control the 16 A the charger holds is current on offer.
    expect(parsed.binaryControl).toEqual({ on: builtIn });
  });

  it('keeps Homey\'s availability for an unmanaged charger when another device reports', async () => {
    // A fresh install: the owner has managed nothing yet, so the charger is
    // listed but not tracked live. A report from any other device must not
    // turn its Homey availability into "Unavailable".
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: {
        isManaged: (deviceId) => deviceId !== EASEE_ID,
        isControllable: (deviceId) => deviceId !== EASEE_ID,
        isManagedFilterActive: () => false,
      },
    });
    const charger = buildEaseeCharger({
      charger_status: { value: 'Car connected', lastUpdated: READ_AT },
      evcharger_charging: { value: false, lastUpdated: READ_AT },
      evcharger_charging_state: { value: 'plugged_in', lastUpdated: READ_AT },
      measure_power: { value: 0, lastUpdated: READ_AT },
    });
    charger.capabilities = [...EASEE_CAPABILITIES, 'charger_status'];
    const heater: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'heater-1', name: 'Heater', class: 'heater',
      capabilities: ['onoff', 'measure_power'],
      capabilitiesObj: {
        onoff: { value: true, setable: true, lastUpdated: READ_AT },
        measure_power: { value: 1_000, lastUpdated: READ_AT },
      },
    };
    try {
      await initWithLiveFeed(transport);
      await seedTransportDevices(transport, [charger, heater]);
      await emitCapability('heater-1', 'measure_power', 1_200);
      expect(transport.getSnapshot().find(({ id }) => id === EASEE_ID)?.available).toBe(true);
    } finally {
      transport.destroy();
    }
  });

  it.each([false, true])('preserves the linked car and battery session through completion and resume with built-in control %s', async (builtIn) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(READ_AT));
    const startMs = Date.now();
    let history: EvCarLinkSnapshot = { ...createEmptyEvCarLinkSnapshot(), sessions: {
      [EASEE_ID]: { carId: 'car-1', sinceMs: startMs - 60_000 },
    } };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, createLogger(), {
      settings: {
        getDeviceTargetPowerConfig: id => id === EASEE_ID ? evPreset : undefined,
        getEvCarAssociationCarIds: () => ['car-1'],
      },
      nativeWiring: { resolveNativeWiringEnabled: () => builtIn },
    }, undefined, { evCarLinkSnapshotAccess: {
      get: () => history, set: next => { history = next; },
    } });
    const device = buildEaseeCharger({
      charger_status: { value: 'Completed', lastUpdated: READ_AT },
      evcharger_charging: { value: false, lastUpdated: READ_AT },
      evcharger_charging_state: { value: 'plugged_out', lastUpdated: READ_AT },
      measure_power: { value: 0, lastUpdated: READ_AT },
    });
    device.capabilities = [...EASEE_CAPABILITIES, 'charger_status'];
    const car: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'car-1', name: 'Car', class: 'car',
      capabilities: ['ev_charging_state', 'measure_battery'],
      capabilitiesObj: {
        ev_charging_state: { value: 'plugged_in', lastUpdated: READ_AT },
        measure_battery: { value: 79, lastUpdated: READ_AT },
      },
    };
    try {
      await initWithLiveFeed(transport);
      let [parsed] = await seedTransportDevices(transport, [device, car]);
      // A restart while Easee says Completed resumes the saved physical pair
      // immediately; it neither forgets the car nor waits for a new plug edge.
      expect(parsed.evChargingState).toBe('plugged_in_finished');
      expect(transport.getAssociatedCar(EASEE_ID)).toMatchObject({ carId: 'car-1', socPct: 79 });
      const sessionStart = parsed.stateOfCharge?.sessionStartedAtMs;
      expect(parsed.stateOfCharge?.level).toMatchObject({ kind: 'known', percent: 79 });

      vi.setSystemTime(startMs + 1_000);
      await emitCapability(EASEE_ID, 'charger_status', 'Charging');
      await emitCapability(EASEE_ID, 'evcharger_charging', true);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_charging');
      await emitCapability(EASEE_ID, 'measure_power', 3_600);
      await emitCapability('car-1', 'ev_charging_state', 'plugged_in_charging');

      vi.setSystemTime(startMs + 60_000);
      await emitCapability(EASEE_ID, 'charger_status', 'Completed');
      await emitCapability(EASEE_ID, 'evcharger_charging', false);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_out');
      await emitCapability(EASEE_ID, 'measure_power', 0);
      await emitCapability('car-1', 'ev_charging_state', 'plugged_in');
      await emitCapability('car-1', 'measure_battery', 80);
      expect(parsed.evChargingState).toBe('plugged_in_finished');
      // Under built-in control the 10 A the charger holds is still on offer.
      expect(parsed.binaryControl).toEqual({ on: builtIn });
      expect(transport.getAssociatedCar(EASEE_ID)).toMatchObject({ carId: 'car-1', socPct: 80 });
      expect(parsed.stateOfCharge?.level).toMatchObject({ kind: 'known', percent: 80 });
      expect(parsed.stateOfCharge?.sessionStartedAtMs).toBe(sessionStart);
      expect(parsed.stateOfCharge?.invalidatedAtMs).toBeUndefined();

      vi.setSystemTime(startMs + 60_000 + EV_CAR_LINK_SELF_STOP_MIN_MS + 1);
      transport.tickEvCarLink(Date.now());
      expect(transport.getTaskDeliveryConstraint(EASEE_ID)).toEqual({
        kind: 'self_stopped', cause: 'device_not_accepting',
      });
      expect(history.cars['car-1']?.stopSocPct).toEqual([80]);

      // A full fetch that still carries an older Standby must not manufacture
      // a battery-session invalidation before the fresher Completed wins merge.
      const staleStandby: HomeyDeviceLike = {
        ...device,
        capabilitiesObj: {
          ...device.capabilitiesObj,
          charger_status: { value: 'Standby', lastUpdated: READ_AT },
        },
      };
      await seedTransportDevices(transport, [staleStandby, car]);
      const afterStaleRead = transport.getSnapshotByDeviceId(EASEE_ID);
      expect(transport.getAssociatedCar(EASEE_ID)).toMatchObject({ carId: 'car-1', socPct: 80 });
      expect(afterStaleRead?.evChargingState).toBe('plugged_in_finished');
      expect(afterStaleRead?.stateOfCharge?.level).toMatchObject({ kind: 'known', percent: 80 });
      expect(afterStaleRead?.stateOfCharge?.sessionStartedAtMs).toBe(sessionStart);
      expect(afterStaleRead?.stateOfCharge?.invalidatedAtMs).toBeUndefined();
      parsed = afterStaleRead!;

      await emitCapability(EASEE_ID, 'charger_status', 'Charging');
      await emitCapability(EASEE_ID, 'evcharger_charging', true);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_charging');
      await emitCapability(EASEE_ID, 'measure_power', 3_600);
      await emitCapability('car-1', 'ev_charging_state', 'plugged_in_charging');
      expect(transport.getAssociatedCar(EASEE_ID)).toMatchObject({ carId: 'car-1' });
      expect(history.sessions[EASEE_ID]?.sinceMs).toBe(startMs - 60_000);
      expect(parsed.stateOfCharge?.sessionStartedAtMs).toBe(sessionStart);

      // A real charger unplug ends the pair even when the car's cloud still
      // reports connected, so a guest car cannot inherit its battery level.
      await emitCapability(EASEE_ID, 'charger_status', 'Standby');
      await emitCapability(EASEE_ID, 'evcharger_charging', false);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_out');
      expect(parsed.evChargingState).toBe('plugged_out');
      expect(transport.getAssociatedCar(EASEE_ID)).toBeUndefined();
      expect(history.sessions).toEqual({});
      expect(parsed.stateOfCharge?.level.kind).not.toBe('known');
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });

  it('writes a step as its whole-amp charger current, and the off step as 0 A', () => {
    const capabilityObj = buildEaseeCapabilityObj();

    expect(resolveNativeSteppedLoadCommand(presetProfile, '10a', EASEE_CAPABILITIES, capabilityObj)).toEqual({ capabilityId: 'target_charger_current', value: 10 });
    expect(resolveNativeSteppedLoadCommand(presetProfile, 'off', EASEE_CAPABILITIES, capabilityObj)).toEqual({ capabilityId: 'target_charger_current', value: 0 });
  });

  it('reads the step from the charger current, not from whether it is charging', () => {
    // The 32 A an Easee resets to on every start is reported as the 32 A rung.
    expect(resolveNativeSteppedLoadReportedStepId(
      presetProfile,
      EASEE_CAPABILITIES,
      buildEaseeCapabilityObj({ target_charger_current: { value: 32, setable: true } }),
    )).toBe('32a');
    expect(resolveNativeSteppedLoadReportedStepId(
      presetProfile,
      EASEE_CAPABILITIES,
      buildEaseeCapabilityObj({ target_charger_current: { value: 0, setable: true } }),
    )).toBe('off');
    // 1-5 A is too little to charge at: the charger pauses, so it is the off step.
    for (const pausedA of [3, 5]) {
      expect(resolveNativeSteppedLoadReportedStepId(
        presetProfile,
        EASEE_CAPABILITIES,
        buildEaseeCapabilityObj({ target_charger_current: { value: pausedA, setable: true } }),
      )).toBe('off');
    }
    expect(resolveNativeSteppedLoadReportedStepId(
      presetProfile,
      EASEE_CAPABILITIES,
      buildEaseeCapabilityObj({ target_charger_current: { value: 6, setable: true } }),
    )).toBe('6a');
    // Paused (`onoff` false) while holding 16 A stays on the 16 A rung.
    expect(resolveNativeSteppedLoadReportedStepId(
      presetProfile,
      EASEE_CAPABILITIES,
      buildEaseeCapabilityObj({ onoff: { value: false, setable: true } }),
    )).toBe('16a');
  });

  it('offers built-in control on an EV preset and reads the step back when it is on', async () => {
    const [parsed] = await seedTransportDevices(createEaseeTransport(true), [buildEaseeCharger()]);

    expect(parsed).toEqual(expect.objectContaining({
      id: EASEE_ID,
      controlModel: 'stepped_load',
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: true,
      },
      reportedStepId: '16a',
      nativeWriteCapabilities: ['target_charger_current', 'setDynamicChargerCurrent'],
    }));
  });

  it('leaves the charger on the Flow while built-in control is off, still visible to the conflict gate', async () => {
    const [parsed] = await seedTransportDevices(createEaseeTransport(false), [buildEaseeCharger()]);

    expect(parsed.controlAdapter).toEqual({
      activationAvailable: true,
      activationEnabled: false,
    });
    // Nothing reads `target_charger_current` as the step here: the owner's Flow
    // writes it and reports it.
    expect(parsed.reportedStepId).toBeUndefined();
    expect(parsed.nativeWriteCapabilities).toEqual(['target_charger_current', 'setDynamicChargerCurrent']);
  });

  it('declares its native writes on a shared circuit only once the Flow list is verified', async () => {
    const transport = createEaseeTransport(false);
    const onCircuit = (id: string): HomeyDeviceLike => ({
      ...buildEaseeCharger(), id, settings: { siteId: 'site-1', circuitId: 'circuit-1' },
    });
    const devices = [onCircuit(EASEE_ID), onCircuit('easee-2')];
    const [held] = await seedTransportDevices(transport, devices);
    expect(held.nativeWriteCapabilities).toBeUndefined();

    expect(transport.chargingCurrentControl.acceptFlowFacts(normalizeUserFlowFacts({}, {})))
      .toEqual(new Set([EASEE_ID, 'easee-2']));
    const [verified] = await seedTransportDevices(transport, devices);
    expect(verified.nativeWriteCapabilities).toEqual(['target_charger_current', 'setDynamicChargerCurrent']);
  });

  it('keeps a continuous power model on Flow control even when built-in control is saved on', async () => {
    mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed = [];
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceTargetPowerConfig: () => continuousPowerConfig },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
        undefined,
        { getFlowTriggerCard: (cardId) => mockHomeyInstance.flow.getTriggerCard(cardId) },
      );
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);
      const put = vi.fn().mockResolvedValue(undefined);
      setRestClient({ get: vi.fn(), put });

      expect(parsed).toEqual(expect.objectContaining({
        controlModel: 'stepped_load',
        controlAdapter: undefined,
        nativeWriteCapabilities: undefined,
      }));
      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: EASEE_ID,
        profile: parsed!.steppedLoadProfile!,
        desiredStepId: '1000w',
        planningPowerW: 1_000,
        planningCurrentA: 0,
      })).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'flow' });
      expect(put).not.toHaveBeenCalled();
    } finally {
      restoreMockRestClient();
    }
  });

  it('reports the control mode the charger app implies, for managed and unmanaged chargers alike', async () => {
    const reportingCharger = {
      ...buildEaseeCharger(),
      settings: { phaseMode: 'Locked to single phase', detectedPowerGridType: 'IT_1_PHASE' },
    };
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { [EASEE_ID]: reportingCharger };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    setRestClient({ get, put: vi.fn() });
    try {
      const deviceManager = createEaseeTransport(false);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      expect(deviceManager.readChargerPhasePresets()).toEqual({
        state: 'resolved',
        presets: { [EASEE_ID]: 'ev_charger_1_phase' },
      });
    } finally {
      restoreMockRestClient();
    }
  });

  it('is not a built-in control candidate without a setable charger current', async () => {
    const [parsed] = await seedTransportDevices(createEaseeTransport(true), [
      buildEaseeCharger({ target_charger_current: { value: 16, setable: false, lastUpdated: READ_AT } }),
    ]);

    expect(parsed.controlAdapter).toBeUndefined();
    expect(parsed.nativeWriteCapabilities).toBeUndefined();
  });

  it('reports the charger current a live update carries, with its exact watts', async () => {
    // As on production: the charger has already shown it reaches 32 A, so the
    // confirmed ladder carries the rung the start-of-session reset lands on.
    const config = {
      ...evPreset,
      reachability: buildTargetPowerReachabilityState(evPreset, 7_360),
    };
    const onSnapshotMutated = vi.fn();
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: { getDeviceTargetPowerConfig: () => config },
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
      undefined,
      { onSnapshotMutated },
    );
    await initWithLiveFeed(deviceManager);
    await seedTransportDevices(deviceManager, [buildEaseeCharger()]);
    // The seeding refresh notifies too, with the same snapshot object the
    // update below mutates: only a notification from the update may count.
    onSnapshotMutated.mockClear();

    await emitCapability(EASEE_ID, 'target_charger_current', 32);

    expect(onSnapshotMutated).toHaveBeenCalledWith(expect.objectContaining({
      reportedStepId: '32a',
      reportedStepPowerW: 7_360,
    }), expect.any(Number));
  });

  it('writes the step to target_charger_current instead of triggering the Flow', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { [EASEE_ID]: buildEaseeCharger() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    try {
      const deviceManager = createEaseeTransport(true);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: EASEE_ID,
        profile: presetProfile,
        desiredStepId: '6a',
        planningPowerW: 1_380,
        planningCurrentA: 6,
      })).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        `manager/devices/device/${EASEE_ID}/capability/target_charger_current`,
        pelsCapabilityWrite(6),
      );
    } finally {
      restoreMockRestClient();
    }
  });

  // The charger's echo of PELS's own write is a step change like any other: the
  // observer owns the reported step, so the write result carries acceptance only
  // and every change, echo or not, is the same info line.
  it('logs each reported current change at info, the echo of its own write included', async () => {
    const transport = createEaseeTransport(true);
    await initWithLiveFeed(transport);
    setRestClient({
      get: async () => ({ [EASEE_ID]: buildEaseeCharger() }),
      put: async () => { await emitCapability(EASEE_ID, 'target_charger_current', 6); },
    });
    try {
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      logCapture.restore();
      logCapture = captureLogger('info', []);
      await expect(transport.requestSteppedLoadStep({
        deviceId: EASEE_ID, profile: presetProfile, desiredStepId: '6a', planningPowerW: 1380, planningCurrentA: 6,
      })).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });
      expect(transport.getSnapshotByDeviceId(EASEE_ID)?.reportedStepId).toBe('6a');

      await emitCapability(EASEE_ID, 'target_charger_current', 8);
      expect(logCapture.findEvents('native_stepped_load_report_changed')).toEqual([
        expect.objectContaining({ deviceId: EASEE_ID, previousReportedStepId: '16a', reportedStepId: '6a' }),
        expect.objectContaining({ deviceId: EASEE_ID, previousReportedStepId: '6a', reportedStepId: '8a' }),
      ]);
    } finally {
      restoreMockRestClient();
    }
  });

  it('keeps a report that lands before the write rejects in the observed step', async () => {
    const transport = createEaseeTransport(true);
    await initWithLiveFeed(transport);
    setRestClient({
      get: async () => ({ [EASEE_ID]: buildEaseeCharger() }),
      put: async () => {
        await emitCapability(EASEE_ID, 'target_charger_current', 6);
        throw new HomeyRequestTimeoutError('PUT', '/api/manager/devices/device/easee-1/capability/target_charger_current');
      },
    });
    try {
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      logCapture.restore();
      logCapture = captureLogger('info', []);
      await expect(transport.requestSteppedLoadStep({
        deviceId: EASEE_ID, profile: presetProfile, desiredStepId: '6a', planningPowerW: 1380, planningCurrentA: 6,
      })).rejects.toThrow(HomeyRequestTimeoutError);
      expect(transport.getSnapshotByDeviceId(EASEE_ID)?.reportedStepId).toBe('6a');
      expect(logCapture.findEvent('native_stepped_load_report_changed')).toMatchObject({
        deviceId: EASEE_ID, previousReportedStepId: '16a', reportedStepId: '6a',
      });
    } finally {
      restoreMockRestClient();
    }
  });

  describe('charging switch observation', () => {
    // Production, 2026-09-25: Homey held the `evcharger_charging = true` PELS had
    // written for a charger that never started charging; the owner then set 0 A
    // in the Easee app.
    const zeroedInTheApp: DeviceCapabilityMap = {
      target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      evcharger_charging: { value: true, setable: true, lastUpdated: '2026-09-15T04:40:00.000Z' },
      evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: READ_AT },
      measure_power: { value: 0, lastUpdated: READ_AT },
    };

    it('reads a paused charger at 0 A as off, whatever Homey holds for the switch', async () => {
      const [parsed] = await seedTransportDevices(createEaseeTransport(true), [buildEaseeCharger(zeroedInTheApp)]);

      expect(parsed.binaryControl).toEqual({ on: false });
      expect(parsed.reportedStepId).toBe('off');
    });

    it('reads the switch from the plug state, whatever switch Homey holds', async () => {
      const withPlugState = (state: string, switchOn: boolean): DeviceCapabilityMap => ({
        target_charger_current: { value: 16, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
        evcharger_charging: { value: switchOn, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: state, lastUpdated: READ_AT },
      });
      const transport = createEaseeTransport(true);
      const read = async (state: string, switchOn: boolean) => (
        await seedTransportDevices(transport, [buildEaseeCharger(withPlugState(state, switchOn))])
      )[0].binaryControl;

      expect(await read('plugged_in_charging', false)).toEqual({ on: true });
      // A stopped session holds a PELS start on the switch until the app publishes again.
      expect(await read('plugged_in', true)).toEqual({ on: false });
    });

    it('reads a charger paused at a charging current as on: Easee holds a resumed charger before it charges', async () => {
      // Production, 2026-09-25 09:56:08: PELS resumed at 6 A, and the charger stayed
      // `Paused` until 10:01:16 before it offered the car current.
      const [parsed] = await seedTransportDevices(createEaseeTransport(true), [buildEaseeCharger({
        ...zeroedInTheApp,
        target_charger_current: { value: 6, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
      })]);

      expect(parsed.binaryControl).toEqual({ on: true });
      expect(parsed.reportedStepId).toBe('6a');
    });

    it('reads a paused charger as on once it holds a charging current, whatever the app switch reports', async () => {
      const deviceManager = createEaseeTransport(true);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger({
        ...zeroedInTheApp,
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
      })]);

      // Homey's echo of a switch write says nothing about the charger.
      await emitCapability(EASEE_ID, 'evcharger_charging', true);
      expect(parsed.binaryControl).toEqual({ on: false });

      await emitCapability(EASEE_ID, 'target_charger_current', 6);
      expect(parsed.binaryControl).toEqual({ on: true });

      // Easee offers the car current: the app sends its switch, then the plug state.
      await emitCapability(EASEE_ID, 'evcharger_charging', true);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_charging');
      expect(parsed.binaryControl).toEqual({ on: true });
    });

    it('reads the switch as off when a charging session is stopped', async () => {
      const deviceManager = createEaseeTransport(true);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);

      await emitCapability(EASEE_ID, 'evcharger_charging', false);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in');

      expect(parsed.binaryControl).toEqual({ on: false });
    });

    it.each([
      ['evcharger_charging_state', 'unplugged'],
      ['evcharger_charging_state', null],
      ['target_charger_current', Number.NaN],
      ['target_charger_current', '0'],
      ['evcharger_charging', 'off'],
    ])('reads no switch change from a malformed %s report: %s', async (capabilityId, value) => {
      const deviceManager = createEaseeTransport(true);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);
      const controlChanged = vi.fn();
      onObservedControlState(deviceManager, controlChanged);

      await emitCapability(EASEE_ID, capabilityId, value);

      expect(parsed.binaryControl).toEqual({ on: true });
      expect(controlChanged).not.toHaveBeenCalled();
    });

    it('reads the switch as the charger reports it while built-in control is off', async () => {
      const [parsed] = await seedTransportDevices(createEaseeTransport(false), [buildEaseeCharger(zeroedInTheApp)]);

      expect(parsed.binaryControl).toEqual({ on: true });
    });

    it.each([0, 3])('turns the switch off when %d A is set outside PELS and the charger pauses', async (currentA) => {
      const deviceManager = createEaseeTransport(true);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);
      const controlChanged = vi.fn();
      onObservedControlState(deviceManager, controlChanged);

      // The current lands first; 0-5 A reads as the off level at once.
      await emitCapability(EASEE_ID, 'target_charger_current', currentA);
      expect(parsed.reportedStepId).toBe('off');

      // Seconds later the app reports the pause (4 s in production). Its switch
      // event may still say on, as Homey held it; the paused plug state wins.
      await emitCapability(EASEE_ID, 'evcharger_charging', true);
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_paused');

      expect(parsed.binaryControl).toEqual({ on: false });
      expect(controlChanged).toHaveBeenCalledWith(expect.objectContaining({
        deviceId: EASEE_ID,
        changes: expect.arrayContaining([expect.objectContaining({
          capabilityId: 'evcharger_charging',
          previousValue: 'on',
          nextValue: 'off',
        })]),
      }));
    });

    it('leaves the switch alone when 0 A is set on a charger under Flow control', async () => {
      const deviceManager = createEaseeTransport(false);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);

      await emitCapability(EASEE_ID, 'target_charger_current', 0);

      expect(parsed.binaryControl).toEqual({ on: true });
    });
  });

  describe('charging switch writes', () => {
    const CHARGER_CURRENT_PATH = `manager/devices/device/${EASEE_ID}/capability/target_charger_current`;
    const CHARGING_SWITCH_PATH = `manager/devices/device/${EASEE_ID}/capability/evcharger_charging`;
    const triggerFlow = vi.fn();

    // The charger as the Easee app publishes it after PELS set 0 A: paused, the
    // session still open, and `evcharger_charging` false because it is not charging.
    const pausedAtZeroCurrent: DeviceCapabilityMap = {
      target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
      evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: READ_AT },
      measure_power: { value: 0, lastUpdated: READ_AT },
    };

    const writeSwitch = async (
      nativeWiringEnabled: boolean,
      capabilityOverrides: DeviceCapabilityMap,
      desired: boolean,
    ): Promise<ReturnType<typeof vi.fn>> => {
      const get = vi.fn(async (path: string) => {
        if (path === 'manager/devices/device') return { [EASEE_ID]: buildEaseeCharger(capabilityOverrides) };
        throw new Error(`unexpected device fetch: ${path}`);
      });
      const put = vi.fn().mockResolvedValue(undefined);
      setRestClient({ get, put });
      try {
        const deviceManager = createEaseeTransport(nativeWiringEnabled);
        await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        await deviceManager.requestBinaryControl(EASEE_ID, desired, triggerFlow);
      } finally {
        restoreMockRestClient();
      }
      return put;
    };

    it('pauses a charging charger at 0 A instead of stopping its session', async () => {
      const put = await writeSwitch(true, {}, false);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(0)]]);
    });

    it('resumes its own 0 A pause at the lowest charging current, without starting a session', async () => {
      const put = await writeSwitch(true, pausedAtZeroCurrent, true);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('resumes a charger paused at a current too low to charge at by current, without starting a session', async () => {
      const put = await writeSwitch(true, {
        ...pausedAtZeroCurrent,
        target_charger_current: { value: 3, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      }, true);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('resumes at the lowest charging current while the plug state still trails the 0 A report', async () => {
      const put = await writeSwitch(true, {
        ...pausedAtZeroCurrent,
        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: READ_AT },
      }, true);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('starts a session that was stopped outside PELS', async () => {
      // Stopped in the Easee app: the session is gone and the charger is
      // waiting, not paused, with its current left where it was.
      const put = await writeSwitch(true, {
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: 'plugged_in', lastUpdated: READ_AT },
        measure_power: { value: 0, lastUpdated: READ_AT },
      }, true);

      expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(true)]]);
    });

    it('retries a resume during the Easee hold by current, without starting a session', async () => {
      // Production, 2026-09-25 08:05:30: 6 A already set, the charger still paused
      // in Easee's ~5-minute hold, and the retry went out as a start (32 A reset).
      const put = await writeSwitch(true, {
        ...pausedAtZeroCurrent,
        target_charger_current: { value: 6, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      }, true);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    // Homey applies a write and dates it just before the PUT returns; the app
    // publishes nothing until the charger mode changes.
    const readBackAfterWrite = async (
      capabilityOverrides: DeviceCapabilityMap,
      desired: boolean,
    ): Promise<{ on: boolean } | undefined> => {
      let capabilityObj = buildEaseeCapabilityObj(capabilityOverrides);
      const get = vi.fn(async (path: string) => {
        if (path === 'manager/devices/device') return { [EASEE_ID]: { ...buildEaseeCharger(), capabilitiesObj: capabilityObj } };
        throw new Error(`unexpected device fetch: ${path}`);
      });
      const put = vi.fn(async (path: string, body: unknown) => {
        const capabilityId = path.split('/').pop() ?? '';
        const { value } = body as { value: unknown };
        const lastUpdated = new Date(Date.now() - 50).toISOString();
        capabilityObj = { ...capabilityObj, [capabilityId]: { ...capabilityObj[capabilityId], value, lastUpdated } };
      });
      setRestClient({ get, put });
      try {
        const deviceManager = createEaseeTransport(true);
        const refresh = () => deviceManager.refreshSnapshot({
          includeLivePower: false,
          meterDeviceIds: [],
        });
        await refresh();
        await deviceManager.requestBinaryControl(EASEE_ID, desired, triggerFlow);
        await refresh();
        return deviceManager.getSnapshot()[0]?.binaryControl;
      } finally {
        restoreMockRestClient();
      }
    };

    it('reads a started session as off until it charges, though Homey holds the true PELS wrote', async () => {
      const binaryControl = await readBackAfterWrite({
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: 'plugged_in', lastUpdated: READ_AT },
        measure_power: { value: 0, lastUpdated: READ_AT },
      }, true);

      expect(binaryControl).toEqual({ on: false });
    });

    it('reads a paused charger as on until Easee reports the pause', async () => {
      const binaryControl = await readBackAfterWrite({}, false);

      expect(binaryControl).toEqual({ on: true });
    });

    it('leaves the switch to the charger while built-in control is off', async () => {
      const put = await writeSwitch(false, {}, false);

      expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(false)]]);
    });

    it('resumes a charger paused at 0 A by current after built-in control was turned off', async () => {
      // A start cannot resume a session paused below 6 A, and without built-in
      // control nothing else would raise the current PELS left at 0 A.
      const put = await writeSwitch(false, pausedAtZeroCurrent, true);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('leaves a paused charger holding a charging current to the switch while built-in control is off', async () => {
      const put = await writeSwitch(false, {
        ...pausedAtZeroCurrent,
        target_charger_current: { value: 16, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      }, true);

      expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(true)]]);
    });
  });

  describe('charging switch in the order Easee reports it', () => {
    const triggerFlow = vi.fn();

    // A charger PELS reads over REST and then hears about in realtime. `put` holds
    // what PELS writes, as Homey does, so a later refresh reads it back.
    const createLiveEasee = async (
      capabilityOverrides: DeviceCapabilityMap = {},
      capabilities: string[] = EASEE_CAPABILITIES,
      builtInControl = true,
    ) => {
      let capabilityObj = buildEaseeCapabilityObj(capabilityOverrides);
      const get = vi.fn(async (path: string) => {
        if (path === 'manager/devices/device') {
          return { [EASEE_ID]: { ...buildEaseeCharger(), capabilities, capabilitiesObj: capabilityObj } };
        }
        throw new Error(`unexpected device fetch: ${path}`);
      });
      const put = vi.fn(async (path: string, body: unknown) => {
        const capabilityId = path.split('/').pop() ?? '';
        const { value } = body as { value: unknown };
        capabilityObj = { ...capabilityObj, [capabilityId]: { ...capabilityObj[capabilityId], value, lastUpdated: new Date().toISOString() } };
      });
      setRestClient({ get, put });
      const deviceManager = createEaseeTransport(builtInControl);
      await initWithLiveFeed(deviceManager);
      const refresh = () => deviceManager.refreshSnapshot({
        includeLivePower: false,
        meterDeviceIds: [],
      });
      // Easee publishes a mode change: Homey dates it, then PELS hears the event.
      const report = async (capabilityId: string, value: unknown): Promise<void> => {
        capabilityObj = { ...capabilityObj, [capabilityId]: { ...capabilityObj[capabilityId], value, lastUpdated: new Date(Date.now() - 50).toISOString() } };
        await emitCapability(EASEE_ID, capabilityId, value);
      };
      const switchOn = () => deviceManager.getSnapshot()[0]?.binaryControl;
      return { deviceManager, put, refresh, report, switchOn };
    };

    afterEach(() => { restoreMockRestClient(); });

    it('reads its own 0 A pause as off when Easee reports it before any refresh', async () => {
      // Production, 2026-09-25 10:29:13: PELS wrote 0 A to a charger charging at
      // 16 A. Homey echoed the current at once, and Easee reported the pause 6 s
      // later, before the refresh that follows every command.
      const { deviceManager, refresh, report, switchOn } = await createLiveEasee();
      await refresh();

      await deviceManager.requestBinaryControl(EASEE_ID, false, triggerFlow);
      await emitCapability(EASEE_ID, 'target_charger_current', 0);
      await report('evcharger_charging_state', 'plugged_in_paused');
      expect(switchOn()).toEqual({ on: false });

      await refresh();
      expect(switchOn()).toEqual({ on: false });
    });

    it('reads its own resumed charger as on when Easee pauses it again holding the current', async () => {
      // Easee pauses a charger for its own reasons (its load balancer) while it
      // holds 6 A: on, and drawing nothing, not turned off outside PELS.
      const { deviceManager, refresh, report, switchOn } = await createLiveEasee({
        target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: READ_AT },
      });
      await refresh();

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);
      await emitCapability(EASEE_ID, 'target_charger_current', 6);
      await report('evcharger_charging_state', 'plugged_in_charging');
      await report('evcharger_charging_state', 'plugged_in_paused');

      expect(switchOn()).toEqual({ on: true });
    });

    it('reads its own resumed charger as on when a step write repeats the current before its echo lands', async () => {
      // The executor writes the planned step in the same pass as the switch-on
      // (`post_activation_step`), so PELS's 6 A step write can precede Homey's echo
      // of the 6 A resume. The echo is still the current the charger holds.
      const { deviceManager, refresh, report, switchOn } = await createLiveEasee({
        target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: READ_AT },
      });
      await refresh();

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);
      await deviceManager.requestSteppedLoadStep({
        deviceId: EASEE_ID,
        profile: presetProfile,
        desiredStepId: '6a',
        planningPowerW: 1_380,
        planningCurrentA: 6,
      });
      await emitCapability(EASEE_ID, 'target_charger_current', 6);
      await report('evcharger_charging_state', 'plugged_in_charging');
      await report('evcharger_charging_state', 'plugged_in_paused');
      expect(switchOn()).toEqual({ on: true });
    });

    const CHARGER_CURRENT_PATH = `manager/devices/device/${EASEE_ID}/capability/target_charger_current`;
    const CHARGING_SWITCH_PATH = `manager/devices/device/${EASEE_ID}/capability/evcharger_charging`;
    const WITH_STATUS = [...EASEE_CAPABILITIES, 'charger_status'];
    // A connected charger that is not charging, as the Easee app publishes it for
    // `status`: its own plug state is `plugged_out` for `Completed`, `plugged_in` otherwise.
    const notCharging = (status: string): DeviceCapabilityMap => ({
      charger_status: { value: status, lastUpdated: READ_AT },
      evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
      evcharger_charging_state: {
        value: status === 'Completed' ? 'plugged_out' : 'plugged_in', lastUpdated: READ_AT,
      },
      measure_power: { value: 0, lastUpdated: READ_AT },
    });

    it('resumes a session the car completed by current, never by starting a new one', async () => {
      // A start would open a new session at 32 A for a car that is full and
      // still plugged in; the completed session is still open.
      const { deviceManager, put, refresh } = await createLiveEasee(notCharging('Completed'), WITH_STATUS);
      await refresh();
      expect(deviceManager.getSnapshotByDeviceId(EASEE_ID)?.evChargingState).toBe('plugged_in_finished');

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('resumes by current once Easee reports completion in realtime', async () => {
      const { deviceManager, put, refresh, report } = await createLiveEasee({
        charger_status: { value: 'Charging', lastUpdated: READ_AT },
      }, WITH_STATUS);
      await refresh();
      await report('charger_status', 'Completed');
      await report('evcharger_charging', false);
      await report('evcharger_charging_state', 'plugged_out');
      expect(deviceManager.getSnapshotByDeviceId(EASEE_ID)?.evChargingState).toBe('plugged_in_finished');

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);

      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
    });

    it('confirms the current it offers a completed session as on', async () => {
      // The car takes no current, so the charger stays `Completed`. The 6 A on
      // offer is what PELS asked for; read as off, the write never confirmed and
      // the unconfirmed restore held every other device's restore behind it.
      const { deviceManager, put, refresh, switchOn } = await createLiveEasee({
        ...notCharging('Completed'),
        target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
      }, WITH_STATUS);
      await refresh();
      expect(switchOn()).toEqual({ on: false });

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);
      expect(put.mock.calls).toEqual([[CHARGER_CURRENT_PATH, pelsCapabilityWrite(6)]]);
      await emitCapability(EASEE_ID, 'target_charger_current', 6);
      expect(switchOn()).toEqual({ on: true });

      await refresh();
      expect(switchOn()).toEqual({ on: true });
    });

    it('keeps a charger on when the car completes the session it was charging', async () => {
      // The current PELS set stays on offer, so the car ending its session is no
      // turn-off from outside PELS.
      const { refresh, report, switchOn } = await createLiveEasee({
        charger_status: { value: 'Charging', lastUpdated: READ_AT },
      }, WITH_STATUS);
      await refresh();
      expect(switchOn()).toEqual({ on: true });

      await report('charger_status', 'Completed');
      await report('evcharger_charging', false);
      await report('evcharger_charging_state', 'plugged_out');
      expect(switchOn()).toEqual({ on: true });

      await refresh();
      expect(switchOn()).toEqual({ on: true });
    });

    it('reads a completed session PELS paused at 0 A as off', async () => {
      const { deviceManager, refresh, report, switchOn } = await createLiveEasee({
        charger_status: { value: 'Charging', lastUpdated: READ_AT },
      }, WITH_STATUS);
      await refresh();

      await deviceManager.requestBinaryControl(EASEE_ID, false, triggerFlow);
      await emitCapability(EASEE_ID, 'target_charger_current', 0);
      await report('charger_status', 'Completed');
      expect(switchOn()).toEqual({ on: false });

      await refresh();
      expect(switchOn()).toEqual({ on: false });
    });

    it.each(['Car connected', 'Awaiting Authentication'])(
      'starts a session stopped in %s, which no current reopens',
      async (status) => {
        const { deviceManager, put, refresh } = await createLiveEasee(notCharging(status), WITH_STATUS);
        await refresh();

        await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);

        expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(true)]]);
      },
    );

    it('starts a stopped session again after a completed one ends in a stop', async () => {
      // The completion evidence belongs to the mode Easee last reported, not to
      // the session for good.
      const { deviceManager, put, refresh, report } = await createLiveEasee(notCharging('Completed'), WITH_STATUS);
      await refresh();
      await report('charger_status', 'Car connected');
      await report('evcharger_charging_state', 'plugged_in');

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);

      expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(true)]]);
    });

    it('sends nothing to a session the car completed while built-in control is off', async () => {
      // The session is open and the car is done: a start would open a new one,
      // and PELS does not set the current of a charger it does not control.
      const { deviceManager, put, refresh } = await createLiveEasee(notCharging('Completed'), WITH_STATUS, false);
      await refresh();

      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);
      expect(put).not.toHaveBeenCalled();

      await deviceManager.requestBinaryControl(EASEE_ID, false, triggerFlow);
      expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(false)]]);
    });

    it.each(['Car connected', 'Awaiting Authentication'])(
      'starts a session stopped in %s while built-in control is off',
      async (status) => {
        const { deviceManager, put, refresh } = await createLiveEasee(notCharging(status), WITH_STATUS, false);
        await refresh();

        await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);

        expect(put.mock.calls).toEqual([[CHARGING_SWITCH_PATH, pelsCapabilityWrite(true)]]);
      },
    );

    it('waits for a known plug state before resuming by current', async () => {
      // A positive current is a start too. Neither command axis may resume an
      // unknown session; a real connected observation restores permission.
      const { deviceManager, put, refresh } = await createLiveEasee({
        target_charger_current: { value: 0, setable: true, min: 0, max: 40, lastUpdated: READ_AT },
        evcharger_charging: { value: false, setable: true, lastUpdated: READ_AT },
        evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: READ_AT },
      });
      await refresh();
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'unplugged');

      expect(deviceManager.getSnapshotByDeviceId(EASEE_ID)).toBeDefined();
      await expect(deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow)).rejects.toThrow('not ready');
      expect(put).not.toHaveBeenCalled();

      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_paused');
      await deviceManager.requestBinaryControl(EASEE_ID, true, triggerFlow);
      expect(put.mock.calls).toEqual([[
        `manager/devices/device/${EASEE_ID}/capability/target_charger_current`,
        pelsCapabilityWrite(6),
      ]]);
    });
  });

  it.each([null, undefined, '16', Number.NaN, Infinity, -Infinity, -1])(
    'keeps the last-good current observation on an invalid report: %s',
    async (invalidCurrent) => {
      const deviceManager = createEaseeTransport(true);
      await initWithLiveFeed(deviceManager);
      const [parsed] = await seedTransportDevices(deviceManager, [buildEaseeCharger()]);
      const observed = vi.fn();
      const controlChanged = vi.fn();
      onObservedState(deviceManager, observed);
      onObservedControlState(deviceManager, controlChanged);
      await emitCapability(EASEE_ID, 'target_charger_current', 16);
      const lastGood = structuredClone(parsed);
      observed.mockClear();
      controlChanged.mockClear();

      await emitCapability(EASEE_ID, 'target_charger_current', invalidCurrent);

      expect(parsed).toEqual(lastGood);
      expect(observed).not.toHaveBeenCalled();
      expect(controlChanged).not.toHaveBeenCalled();
      // A binary observation re-reads the adapter's retained current. Invalid
      // current reports must not poison it even if the snapshot is unchanged.
      await emitCapability(EASEE_ID, 'evcharger_charging_state', 'plugged_in_paused');
      expect(parsed.reportedStepId).toBe('16a');

      await emitCapability(EASEE_ID, 'target_charger_current', 8);
      expect(parsed.reportedStepId).toBe('8a');
      expect(parsed.reportedStepPowerW).toBe(1_840);
    },
  );
});

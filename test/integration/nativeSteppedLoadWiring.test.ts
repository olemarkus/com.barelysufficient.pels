import { saveChargingCurrent } from '../helpers/saveChargingCurrent';
import { ChargingCurrentControl } from '../../lib/device/chargingCurrentControl';
import { HomeyActionAccess } from '../../lib/device/transport/homeyActionAccess';
import { createChargingFlowWritesStore } from '../../lib/flowApi/acceptedFlowConflictStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import Homey from 'homey';
import {
  createTestDeviceTransport,
  initWithLiveFeed,
  onObservedControlState,
  onObservedState,
  seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { isSteppedLoadDevice } from '../../lib/plan/planSteppedLoad';
import { isMeteredPlanDevice } from '../../lib/plan/planMeteredDevice';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import {
  CONNECTED_200_STEPPED_LOAD_PROFILE,
  CONNECTED_300_STEPPED_LOAD_PROFILE,
  resolveNativeSteppedLoadCommand,
  resolveNativeSteppedLoadProfileSuggestion,
  resolveNativeSteppedLoadReportedStepId,
} from '../../lib/device/nativeSteppedLoadWiring';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import { applySteppedLoadCommand } from '../../lib/executor/steppedLoadExecutor';
import type { ExecutorCommandContext } from '../../lib/executor/executorCommandContext';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import type { ActuatorTransport } from '../../lib/actuator/deviceCommand';
import { createTestExecutorCommandContext, PRIOR_STEP_COMMAND_SESSION } from '../helpers/executorCommandContext';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { steppedStoresForTest } from '../helpers/steppedStores';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import { HomeyRequestInFlightError } from '../../lib/utils/homeyRequestInFlightError';
import { SteppedLoadTransportError } from '../../lib/ports/steppedLoadWrite';
import { buildExecutableObservedDeviceState } from '../../lib/executor/executablePlanProjection';
import {
  buildExecutableSteppedLoadIntent, commandSessionForFixture, resolveSteppedLoadCurrentFallback,
} from '../utils/executionDecisionFixture';
import { buildExecutableSteppedLoadDevice } from '../../lib/executor/executableSteppedLoadProjection';
import type {
  DevicePlanDevice,
  BinaryControlDiscriminantProbe,
  TemperatureDiscriminantProbe,
  SteppedDiscriminantProbe,
} from '../../lib/plan/planTypes';
import {
  withBinaryDiscriminant,
  withTemperatureDiscriminant,
  withSteppedDiscriminant,
} from '../../lib/plan/planTypes';
import { resolvePlannedShedTargetKind } from '../../lib/plan/planActionMaterialization';
import { isBinaryPlanDevice } from '../../lib/plan/planBinaryDevice';
import type { DeviceCapabilityMap } from '../../lib/device/managerControl';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { mockHomeyInstance } from '../mocks/homey';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import {
  PELS_MEASURE_STEP_CAPABILITY_ID,
  PELS_TARGET_STEP_CAPABILITY_ID,
} from '../../packages/shared-domain/src/steppedLoadSyntheticCapabilities';
import { withFixtureResidualKw } from '../utils/planTestUtils';
import { ownWriteTransactionId, pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { deviceControlSettingsFixture } from '../helpers/deviceControlSettingsFixture';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { FlowActionCardInventory } from '../../lib/device/flowActionCardInventory';
import { newWriteAnswerTimes } from '../helpers/confirmationWindows';
import { stubHttpRequest } from '../helpers/httpRequestStub';

const steppedProfile: SteppedLoadProfile = {
  steps: [
    { id: 'off', planningPowerW: 0 },
    { id: 'low', planningPowerW: 1250 },
    { id: 'medium', planningPowerW: 1750 },
    { id: 'max', planningPowerW: 3000 },
  ],
};

type SteppedActionInput = Partial<DevicePlanDevice>
  & BinaryControlDiscriminantProbe
  & TemperatureDiscriminantProbe
  & SteppedDiscriminantProbe
  & { id: string; name: string; controlModel?: string };

const buildSteppedAction = (loose: SteppedActionInput, liveReportedStepId?: string) => {
  const { controlModel: _controlModel, ...rest } = loose;
  const device = withTemperatureDiscriminant(
    withSteppedDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      ...rest,
      // Mirrors production's ONE stamp site (`finalizePlanDevices`): the plan's
      // shed END STATE, which is what the executor projection reads. Read off
      // `loose` (the declared shape), not the rest object.
      plannedShedTargetKind: loose.plannedShedTargetKind
        ?? resolvePlannedShedTargetKind({
          plannedState: loose.plannedState ?? 'keep',
          shedAction: loose.shedAction,
          steppedLoadProfile: loose.steppedLoadProfile,
          plannedShedStepId: loose.plannedShedStepId,
        }),
    }))),
  ) as DevicePlanDevice;
  const observationLadder = liveReportedStepId === undefined ? undefined : loose.steppedLoadProfile;
  return buildExecutableSteppedLoadDevice(
    buildExecutableSteppedLoadIntent(device),
    buildExecutableObservedDeviceState({
      available: true,
      id: device.id,
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: device.name,
      // Rebuild the observed snapshot's binaryControl from the plan device's
      // resolved on/off truth (`currentOn`); the plan kinds no longer carry the
      // raw `binaryControl`.
      binaryControl: isBinaryPlanDevice(device) ? { on: device.currentOn } : undefined,
      // The identity `readExecutorDevice` joins from device configuration.
      isEvCharger: device.isEvCharger,
      targets: [],
      controlModel: 'stepped_load',
      selectedStepId: isSteppedLoadDevice(device) ? device.selectedStepId : undefined,
      reportedStepId: liveReportedStepId ?? device.reportedStepId,
      measuredPowerKw: isMeteredPlanDevice(device) ? device.currentDrawKw : undefined,
    } as Parameters<typeof buildExecutableObservedDeviceState>[0], observationLadder),
    // The plan's step baseline, as dispatch passes it (`PlannedDeviceExecution.stepBaseline`).
    resolveSteppedLoadCurrentFallback(device),
    // The fixture's own step command, in an on-session with a prior command.
    { ...PRIOR_STEP_COMMAND_SESSION, command: commandSessionForFixture(device).command },
  );
};

/** A command context whose actuator hands step writes to `requestSteppedLoadStep`. */
const steppedCommandContext = (
  requestSteppedLoadStep: ActuatorTransport['requestSteppedLoadStep'],
  overrides: Partial<ExecutorCommandContext> = {},
  isExternalOffHeld: (deviceId: string) => boolean = () => false,
): ExecutorCommandContext => createTestExecutorCommandContext(
  createPlanEngineState(Date.now(), isExternalOffHeld),
  {
    actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
      requestBinaryControl: async () => undefined,
      requestTemperatureTarget: async (_deviceId, desired) => desired,
      requestSteppedLoadStep,
      ...noStorageTransport,
    }),
    ...overrides,
  },
);

const nativeRetryContext = (request: ActuatorTransport['requestSteppedLoadStep']) => {
  const { store } = steppedStoresForTest();
  const ctx = steppedCommandContext(request, {
    steppedCommandStore: store,
    getSteppedLoadCommandSession: (id) => ({
      ...PRIOR_STEP_COMMAND_SESSION, rejectedStepCommands: store.getRejectedStepCommands(id),
    }),
  });
  return { ctx, store };
};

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

// Homey dates every value it holds; a Høiax read is taken when it is built.
const buildHoiaxDevice = () => {
  const readAt = new Date().toISOString();
  return {
    ...HOMEY_DEVICE_FIELDS,
    id: 'hoiax-1',
    name: 'Connected 300',
    class: 'heater',
    driverId: 'homey:app:no.hoiax:connected300',
    ownerUri: 'homey:app:no.hoiax',
    capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', 'max_power_3000'],
    capabilitiesObj: {
      measure_power: { value: 1750, lastUpdated: readAt },
      target_temperature: { value: 65, lastUpdated: readAt },
      measure_temperature: { value: 60, lastUpdated: readAt },
      onoff: { value: true, setable: true, lastUpdated: readAt },
      max_power_3000: { value: 'medium_power', setable: true, lastUpdated: readAt },
    },
    available: true,
    ready: true,
  };
};

// When a hand-built target_power read was taken, overrides included.
const TARGET_POWER_READ_AT = '2026-05-04T06:00:00.000Z';

const buildTargetPowerDevice = (overrides: Partial<HomeyDeviceLike> = {}): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'target-power-1',
  name: 'Target power charger',
  class: 'evcharger',
  driverId: 'homey:app:com.example:charger',
  ownerUri: 'homey:app:com.example',
  // `target_power` is the amp/step axis; a charger still reports the plug-state
  // axis, which PELS requires of every EV charger.
  capabilities: ['measure_power', 'target_power', 'evcharger_charging_state'],
  available: true,
  ready: true,
  ...overrides,
  // Merged, not replaced: a `capabilitiesObj` override that drops the plug-state
  // entry would make the device claim `evcharger_charging_state` without
  // reporting one, which the parse boundary treats as a capability-contract
  // violation and drops — and these tests are about the amp/step axis.
  capabilitiesObj: {
    measure_power: { value: 1380, lastUpdated: TARGET_POWER_READ_AT },
    evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: TARGET_POWER_READ_AT },
    target_power: {
      value: 1380,
      min: 0,
      max: 3680,
      step: 460,
      excludeMin: 1,
      excludeMax: 1380,
      setable: true,
      lastUpdated: TARGET_POWER_READ_AT,
    },
    ...(overrides.capabilitiesObj ?? {}),
  },
});

// A load on a smart plug that the owner steps through Flow: PELS has no native
// write for it, so its saved ladder is commanded through the
// `desired_stepped_load_changed` trigger.
const buildFlowSteppedLoad = (): HomeyDeviceLike => {
  const readAt = new Date().toISOString();
  return { ...HOMEY_DEVICE_FIELDS,
    id: 'flow-step-1',
    name: 'Flow backed charger',
    class: 'socket',
    capabilities: ['onoff', 'measure_power'],
    capabilitiesObj: {
      onoff: { id: 'onoff', value: true, lastUpdated: readAt },
      measure_power: { id: 'measure_power', value: 1840, lastUpdated: readAt },
    },
  };
};

const restoreMockRestClient = () => {
  setRestClient({
    get: (path) => mockHomeyInstance.api.get(path),
    post: (path, body) => mockHomeyInstance.api.post(path, body),
    put: (path, body) => mockHomeyInstance.api.put(path, body),
  });
};

let logCapture: LoggerCapture;
beforeEach(() => { logCapture = captureLogger(); });
afterEach(() => { logCapture.restore(); });

// A myUplink Høiax as the app publishes it: power level as `'1' | '2' | '3'`,
// element wattages as read-only labels (point 504 and 503).
const buildMyUplinkHoiax = (
  capabilityId: string,
  settings: Record<string, unknown>,
): HomeyDeviceLike => {
  const readAt = new Date().toISOString();
  return { ...HOMEY_DEVICE_FIELDS,
    id: 'myuplink-hoiax',
    name: 'Water heater',
    class: 'heater',
    driverId: 'homey:app:com.myuplink:hoiax',
    ownerUri: 'homey:app:com.myuplink',
    available: true,
    capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', capabilityId],
    capabilitiesObj: {
      measure_power: { value: 900, lastUpdated: readAt },
      target_temperature: { value: 70, lastUpdated: readAt },
      measure_temperature: { value: 60, lastUpdated: readAt },
      onoff: { value: true, setable: true, lastUpdated: readAt },
      [capabilityId]: { value: '1', setable: true, lastUpdated: readAt },
    },
    settings,
  };
};

const suggestFor = (device: HomeyDeviceLike) => resolveNativeSteppedLoadProfileSuggestion({
  device,
  capabilities: device.capabilities,
  capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
});

describe('Høiax ladder from the heater element wattages', () => {
  it('sizes a myUplink Connected 300 from the wattages it reports', () => {
    // The owner's Connected 300 reports these two labels.
    expect(suggestFor(buildMyUplinkHoiax('max_power_3000', {
      status_503: '1750W',
      status_504: '1250W',
    }))).toEqual({
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'low', planningPowerW: 1250 },
        { id: 'medium', planningPowerW: 1750 },
        { id: 'max', planningPowerW: 3000 },
      ],
    });
  });

  it('steps a two-element heater and writes its numeric power level', () => {
    const device = buildMyUplinkHoiax('max_power_2elem', { status_503: '1000 W', status_504: '500W' });
    const profile = suggestFor(device);

    expect(profile).toEqual({
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'low', planningPowerW: 500 },
        { id: 'medium', planningPowerW: 1000 },
        { id: 'max', planningPowerW: 1500 },
      ],
    });
    expect(resolveNativeSteppedLoadCommand({
      profile: profile!,
      desiredStepId: 'low',
      capabilities: device.capabilities,
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    })).toEqual({ capabilityId: 'max_power_2elem', value: '1' });
    expect(resolveNativeSteppedLoadCommand({
      profile: profile!,
      desiredStepId: 'max',
      capabilities: device.capabilities,
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    })).toEqual({ capabilityId: 'max_power_2elem', value: '3' });
  });

  it('leaves a two-element heater without readable wattages on on/off control', () => {
    expect(suggestFor(buildMyUplinkHoiax('max_power_2elem', { status_503: 'N/A', status_504: 'N/A' })))
      .toBeUndefined();
    expect(suggestFor(buildMyUplinkHoiax('max_power_2elem', { status_503: '1000W' }))).toBeUndefined();
  });

  it('keeps the model ladder when a fixed-size heater reports no wattages', () => {
    expect(suggestFor(buildMyUplinkHoiax('max_power_3000', { status_503: 'N/A', status_504: '-5W' })))
      .toEqual(CONNECTED_300_STEPPED_LOAD_PROFILE);
  });

  it('reads the no.hoiax element settings', () => {
    expect(suggestFor({
      ...buildHoiaxDevice(),
      settings: { HeaterNomPower: '700', HeaterNomPower2: 1300 },
    } as HomeyDeviceLike)).toEqual(CONNECTED_200_STEPPED_LOAD_PROFILE);
  });

  it('gives equal elements one single-element rung', () => {
    expect(suggestFor(buildMyUplinkHoiax('max_power_2elem', { status_503: '1000W', status_504: '1000W' })))
      .toEqual({
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: 'low', planningPowerW: 1000 },
          { id: 'max', planningPowerW: 2000 },
        ],
      });
  });

  it('offers built-in control for a two-element heater and hides its power level capability', async () => {
    const manager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      { nativeWiring: { resolveNativeWiringEnabled: () => true } },
    );
    const [parsed] = await seedTransportDevices(manager, [
      buildMyUplinkHoiax('max_power_2elem', { status_503: '1000W', status_504: '500W' }),
    ]);

    expect(parsed.controlAdapter).toEqual(expect.objectContaining({ activationEnabled: true }));
    expect(parsed.capabilities).not.toContain('max_power_2elem');
    expect(parsed.reportedStepId).toBe('low');
  });
});

describe('native stepped-load wiring', () => {
  it('maps Høiax max_power values to the configured stepped-load profile', () => {
    expect(resolveNativeSteppedLoadReportedStepId({
      profile: steppedProfile,
      capabilities: ['max_power_3000'],
      capabilityObj: { max_power_3000: { value: 'low_power' }, onoff: { value: true } },
    })).toBe('low');
    expect(resolveNativeSteppedLoadReportedStepId({
      profile: steppedProfile,
      capabilities: ['max_power_3000'],
      capabilityObj: { max_power_3000: { value: '2' }, onoff: { value: true } },
    })).toBe('medium');
    expect(resolveNativeSteppedLoadReportedStepId({
      profile: steppedProfile,
      capabilities: ['max_power_3000'],
      capabilityObj: { max_power_3000: { value: '3' }, onoff: { value: true } },
    })).toBe('max');
    expect(resolveNativeSteppedLoadReportedStepId({
      profile: steppedProfile,
      capabilities: ['max_power_3000'],
      capabilityObj: { max_power_3000: { value: 'high_power' }, onoff: { value: false } },
    })).toBe('max');
    expect(resolveNativeSteppedLoadReportedStepId({
      profile: steppedProfile,
      capabilities: ['max_power_3000'],
      capabilityObj: { max_power_3000: { value: undefined }, onoff: { value: false } },
    })).toBe('off');
  });

  it('writes the enum ids the Høiax capability declares', () => {
    // no.hoiax rejects '1' with HTTP 400: "Expected: low_power,medium_power,high_power".
    const named = {
      value: undefined,
      values: [{ id: 'low_power', title: 'Low' }, { id: 'medium_power', title: 'Medium' }, { id: 'high_power', title: 'High' }],
    };
    const numeric = { value: 'high_power', values: [{ id: '1' }, { id: '2' }, { id: '3' }] };
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'low',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: named },
    })).toEqual({ capabilityId: 'max_power_3000', value: 'low_power' });
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'max',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: numeric },
    })).toEqual({ capabilityId: 'max_power_3000', value: '3' });
  });

  it('maps desired stepped-load steps to native Høiax writes', () => {
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'medium',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: { value: 'high_power' } },
    })).toEqual({ capabilityId: 'max_power_3000', value: 'medium_power' });
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'medium',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: { value: '3' } },
    })).toEqual({ capabilityId: 'max_power_3000', value: '2' });
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'medium',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: { value: undefined } },
    })).toEqual({ capabilityId: 'max_power_3000', value: '2' });
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'medium',
      capabilities: ['onoff', 'max_power'],
      capabilityObj: { max_power: { value: undefined } },
    })).toEqual({ capabilityId: 'max_power', value: '2' });
    expect(resolveNativeSteppedLoadCommand({
      profile: steppedProfile,
      desiredStepId: 'off',
      capabilities: ['onoff', 'max_power_3000'],
    })).toEqual({ capabilityId: 'onoff', value: false });
    expect(resolveNativeSteppedLoadCommand({
      profile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: 'max', planningPowerW: 3000 },
        ],
      },
      desiredStepId: 'max',
      capabilities: ['onoff', 'max_power_3000'],
      capabilityObj: { max_power_3000: { value: 'medium_power' } },
    })).toEqual({ capabilityId: 'max_power_3000', value: 'high_power' });
  });

  it('builds a stepped-load profile from setable target_power capability options', () => {
    const device = buildTargetPowerDevice();

    expect(resolveNativeSteppedLoadProfileSuggestion({
      device,
      capabilities: device.capabilities ?? [],
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    })).toEqual({
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: '1380w', planningPowerW: 1380 },
        { id: '1840w', planningPowerW: 1840 },
        { id: '2300w', planningPowerW: 2300 },
        { id: '2760w', planningPowerW: 2760 },
        { id: '3220w', planningPowerW: 3220 },
        { id: '3680w', planningPowerW: 3680 },
      ],
    });
  });

  it('uses the published watt ladder ahead of an EV phase hint', () => {
    const device = buildTargetPowerDevice({
      settings: { pelsTargetPowerPreset: 'ev_charger_3_phase' },
    });

    expect(resolveNativeSteppedLoadProfileSuggestion({
      device,
      capabilities: device.capabilities ?? [],
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    })).toEqual({
      steps: expect.arrayContaining([
        { id: 'off', planningPowerW: 0 },
        { id: '1380w', planningPowerW: 1380 },
        { id: '3680w', planningPowerW: 3680 },
      ]),
    });
  });

  it('uses the published watt ladder ahead of a snake-case EV phase hint', () => {
    const device = buildTargetPowerDevice({
      settings: { pels_target_power_preset: 'ev_charger_1_phase' },
    });

    expect(resolveNativeSteppedLoadProfileSuggestion({
      device,
      capabilities: device.capabilities ?? [],
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    })).toEqual({
      steps: expect.arrayContaining([
        { id: 'off', planningPowerW: 0 },
        { id: '1380w', planningPowerW: 1380 },
        { id: '3680w', planningPowerW: 3680 },
      ]),
    });
  });

  // Legacy compatibility hints still describe amps when no native watt range
  // exists; they cannot override a published watt ladder.
  it.each([
    { preset: 'ev_charger_1_phase' as const, phaseCount: 1 },
    { preset: 'ev_charger_3_phase' as const, phaseCount: 3 },
  ])('retains the $preset compatibility hint when no watt range is published', ({ preset, phaseCount }) => {
    const device = buildTargetPowerDevice({
      settings: { pelsTargetPowerPreset: preset },
      capabilitiesObj: { target_power: { value: 1380, setable: true, lastUpdated: TARGET_POWER_READ_AT } },
    });

    const profile = resolveNativeSteppedLoadProfileSuggestion({
      device,
      capabilities: device.capabilities ?? [],
      capabilityObj: device.capabilitiesObj as unknown as DeviceCapabilityMap,
    });

    expect(profile).not.toBeUndefined();
    for (const step of profile!.steps) {
      // Inverse of the old executor `resolveTargetPowerWattsPerAmp` derivation.
      expect(step.planningCurrentA).toBe(step.planningPowerW / (230 * phaseCount));
    }
  });

  it('maps target_power observations and commands through the stepped-load profile', () => {
    const profile: SteppedLoadProfile = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: '6a', planningPowerW: 1380 },
        { id: '8a', planningPowerW: 1840 },
      ],
    };

    expect(resolveNativeSteppedLoadReportedStepId({
      profile,
      capabilities: ['target_power'],
      capabilityObj: { target_power: { value: 1840, setable: true } },
    })).toBe('8a');
    expect(resolveNativeSteppedLoadCommand({
      profile,
      desiredStepId: 'off',
      capabilities: ['target_power'],
      capabilityObj: { target_power: { value: 1840, setable: true } },
    })).toEqual({ capabilityId: 'target_power', value: 0 });
    expect(resolveNativeSteppedLoadCommand({
      profile,
      desiredStepId: '6a',
      capabilities: ['target_power'],
      capabilityObj: { target_power: { value: 1840, setable: true } },
    })).toEqual({ capabilityId: 'target_power', value: 1380 });
  });

  it('exposes native stepped-load wiring from the device-supported profile', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildHoiaxDevice()]);
    expect(parsed).toEqual(expect.objectContaining({
      id: 'hoiax-1',
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: true,
      },
      reportedStepId: 'medium',
      suggestedSteppedLoadProfile: steppedProfile,
    }));
    expect(parsed.capabilities).not.toContain('max_power_3000');
  });

  it('surfaces nativeWriteCapabilities from pre-strip caps for a native-enabled Hoiax', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildHoiaxDevice()]);

    // The control caps are stripped from the public capability list, but the
    // conflict-detection field still reports what PELS natively writes.
    expect(parsed.capabilities).not.toContain('max_power_3000');
    expect(parsed.nativeWriteCapabilities).toEqual(['max_power_3000']);
  });

  it('surfaces nativeWriteCapabilities even when native wiring is OFF (PR4 gate population)', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {},
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildHoiaxDevice()]);

    // Native wiring disabled → not actively controlled (no stepped controlModel),
    // but it is still a candidate the conflict gate must see.
    expect(parsed.controlModel).toBeUndefined();
    expect(parsed.nativeWriteCapabilities).toEqual(['max_power_3000']);
  });

  it('projects target_power controls as stepped-load wiring at the observation boundary', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {},
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice()]);
    expect(parsed).toEqual(expect.objectContaining({
      id: 'target-power-1',
      controlAdapter: {
        activationAvailable: false,
        activationEnabled: true,
      },
      controlModel: 'stepped_load',
      reportedStepId: '1380w',
      suggestedSteppedLoadProfile: expect.objectContaining({
      }),
      steppedLoadProfile: expect.objectContaining({
      }),
    }));
    expect(parsed.capabilities).not.toContain('target_power');
  });

  it('keeps the published target_power range ahead of saved EV configs', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: {
          getDevicePowerControlMode: () => 'automatic',
          getDeviceTargetPowerConfig: (deviceId) => (
            deviceId === 'target-power-1'
              ? { enabled: true, preset: 'ev_charger_3_phase' }
              : undefined
          ),
        },
      },
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice({
      capabilitiesObj: {
        measure_power: { value: 4140, lastUpdated: TARGET_POWER_READ_AT },
        target_power: {
          value: 4140,
          setable: true,
          min: 0,
          max: 3680,
          step: 460,
          excludeMax: 1380,
          lastUpdated: TARGET_POWER_READ_AT,
        },
      },
    })]);

    expect(parsed).toEqual(expect.objectContaining({
      id: 'target-power-1',
      controlModel: 'stepped_load',
      targetPowerConfig: undefined,
      reportedStepId: '3680w',
      reportedStepPowerW: undefined,
      steppedLoadProfile: expect.objectContaining({
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: '1380w', planningPowerW: 1380 },
          { id: '1840w', planningPowerW: 1840 },
          { id: '2300w', planningPowerW: 2300 },
          { id: '2760w', planningPowerW: 2760 },
          { id: '3220w', planningPowerW: 3220 },
          { id: '3680w', planningPowerW: 3680 },
        ],
      }),
    }));
    expect(parsed.capabilities).not.toContain('target_power');
  });

  it('publishes native watt identity and freshness without extending an obsolete EV ladder', async () => {
    const baseConfig = {
      enabled: true,
      preset: 'ev_charger_1_phase' as const,
      max: 7_360,
    };
    const config = {
      ...baseConfig,
      reachability: buildTargetPowerReachabilityState({
        config: baseConfig,
        maxReachedPowerW: 5_520,
      }),
    };
    const onSnapshotMutated = vi.fn();
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: { getDeviceTargetPowerConfig: () => config, getDevicePowerControlMode: () => 'automatic' },
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
      undefined,
      { onSnapshotMutated },
    );
    await initWithLiveFeed(deviceManager);
    const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice({
      capabilitiesObj: {
        measure_power: { value: 5_520, lastUpdated: TARGET_POWER_READ_AT },
        target_power: {
          value: 5_520,
          setable: true,
          min: 0,
          max: 7_360,
          step: 460,
          excludeMax: 1_380,
          lastUpdated: TARGET_POWER_READ_AT,
        },
      },
    })]);
    expect(parsed.targetPowerConfig).toBeUndefined();
    // The seeding refresh notifies too, with the same snapshot object the
    // update below mutates: only a notification from the update may count.
    onSnapshotMutated.mockClear();

    const firstObservedAtMs = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(firstObservedAtMs);
    await emitCapability('target-power-1', 'target_power', 5_750);

    expect(onSnapshotMutated).toHaveBeenCalledWith(expect.objectContaining({
      reportedStepId: '5520w',
      reportedStepPowerW: undefined,
    }), expect.any(Number));
    now.mockReturnValue(firstObservedAtMs + 1_000);
    onSnapshotMutated.mockClear();

    await emitCapability('target-power-1', 'target_power', 5_750);

    expect(onSnapshotMutated).toHaveBeenCalledWith(expect.objectContaining({
      reportedStepId: '5520w', reportedStepPowerW: undefined,
      reportedStepObservedAtMs: firstObservedAtMs + 1_000,
    }), firstObservedAtMs + 1_000);
    now.mockRestore();
  });

  it('projects configured target_power details as stepped-load without a native command adapter', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: {
          getDeviceTargetPowerConfig: (deviceId) => (
            deviceId === 'synthetic-target-power-1'
              ? { enabled: true, preset: 'ev_charger_1_phase' }
              : undefined
          ),
        },
      },
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice({
      id: 'synthetic-target-power-1',
      capabilities: ['measure_power', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_power: { value: 920, lastUpdated: TARGET_POWER_READ_AT },
      },
    })]);

    expect(parsed).toEqual(expect.objectContaining({
      id: 'synthetic-target-power-1',
      // No native COMMAND adapter — the charger's plug-state capability builds an
      // adapter record, but it cannot activate, so it is not a native-EV candidate
      // and the stepped-load projection below comes purely from the saved config.
      controlAdapter: expect.objectContaining({ activationAvailable: false }),
      controlModel: 'stepped_load',
      targetPowerConfig: { enabled: true, preset: 'ev_charger_1_phase' },
      steppedLoadProfile: expect.objectContaining({
        steps: [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
        ],
      }),
    }));
  });

  it('parses test-device target_power compatibility metadata from JSON string settings', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {},
    );

    const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice({
      id: 'test-device-target-power-1',
      ownerUri: 'homey:app:com.example.fixturedevices',
      driverId: 'homey:app:com.example.fixturedevices:mock',
      capabilities: ['measure_power', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_power: { value: 460, lastUpdated: TARGET_POWER_READ_AT },
      },
      settings: {
        pelsCompatibilityOwnerUri: 'homey:app:com.example',
        pelsCompatibilityDriverId: 'homey:app:com.example:charger',
        pelsCompatibilityTargetPower: JSON.stringify({
          preset: 'ev_charger_1_phase',
          min: 0,
          max: 7360,
          step: 460,
          excludeMin: 1,
          excludeMax: 1380,
        }),
      },
    })]);

    expect(parsed).toEqual(expect.objectContaining({
      id: 'test-device-target-power-1',
      // As above: a plug-state capability builds a non-activating adapter record;
      // the projection under test comes from the compatibility metadata.
      controlAdapter: expect.objectContaining({ activationAvailable: false }),
      controlModel: 'stepped_load',
      targetPowerConfig: {
        preset: 'ev_charger_1_phase',
        min: 0,
        max: 7360,
        step: 460,
        excludeMin: 1,
        excludeMax: 1380,
      },
      steppedLoadProfile: expect.objectContaining({
      }),
    }));
  });

  it('uses target_power capability writes for target_power stepped-load commands', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'target-power-1': buildTargetPowerDevice() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, post: vi.fn().mockResolvedValue({ ok: true }), put });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'target-power-1',
        profile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: '8a', planningPowerW: 1840 },
          ],
        },
        desiredStepId: '8a',
        planningPowerW: 1840,
        planningCurrentA: 8,
      })).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/target-power-1/capability/target_power',
        pelsCapabilityWrite(1840),
      );
    } finally {
      restoreMockRestClient();
    }
  });

  it('builds and writes aligned target-power watt steps from device metadata without current inputs', async () => {
    const device = buildTargetPowerDevice({
      capabilitiesObj: {
        target_power: {
          value: 0, min: 0, max: 12747, step: 230, excludeMin: 0, excludeMax: 2391,
          setable: true, lastUpdated: TARGET_POWER_READ_AT,
        },
      },
    });
    const put = vi.fn().mockResolvedValue(undefined);
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App, createLogger(), {},
      );
      const [parsed] = await seedTransportDevices(deviceManager, [device]);
      setRestClient({ get: vi.fn(), post: vi.fn(), put });
      const profile = parsed.steppedLoadProfile;
      if (!profile) throw new Error('Expected target-power stepped control');

      expect(profile.steps.slice(1, 3)).toEqual([
        { id: '2530w', planningPowerW: 2530 },
        { id: '2760w', planningPowerW: 2760 },
      ]);
      for (const planningPowerW of [2530, 2760, 0]) {
        await expect(deviceManager.requestSteppedLoadStep({
          deviceId: device.id, profile,
          desiredStepId: planningPowerW === 0 ? 'off' : `${planningPowerW}w`,
          planningPowerW,
          planningCurrentA: 0,
        })).resolves.toEqual({ requested: true, acknowledged: true, transport: 'native_capability' });
        expect(put).toHaveBeenLastCalledWith(
          'manager/devices/device/target-power-1/capability/target_power',
          pelsCapabilityWrite(planningPowerW),
        );
      }
    } finally {
      restoreMockRestClient();
    }
  });

  it('does not treat unrelated max_power capabilities as native stepped-load wiring', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: { getDeviceControlProfile: () => steppedProfile },
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
    );
    const [parsed] = await seedTransportDevices(deviceManager, [{ ...HOMEY_DEVICE_FIELDS,
      ...buildHoiaxDevice(),
      id: 'other-1',
      ownerUri: 'homey:app:com.example',
      driverId: 'homey:app:com.example:heater',
    }]);

    expect(parsed.controlAdapter).toBeUndefined();
    expect(parsed.suggestedSteppedLoadProfile).toBeUndefined();
    expect(parsed.capabilities).toContain('max_power_3000');
  });

  it('detects native stepped-load wiring from real Høiax driver shapes', async () => {
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {},
    );

    const [compactDriverId, nestedDriverOwner, myuplinkHoiax, myuplinkOther] = await seedTransportDevices(deviceManager, [
      { ...HOMEY_DEVICE_FIELDS,
        ...buildHoiaxDevice(),
        id: 'compact-driver-id',
        driverId: 'no.hoiax:hiax-connected-200',
        ownerUri: 'homey:app:other',
        capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', 'max_power'],
        capabilitiesObj: {
          ...buildHoiaxDevice().capabilitiesObj,
          max_power: { value: 'medium_power', setable: true },
        },
      },
      { ...HOMEY_DEVICE_FIELDS,
        ...buildHoiaxDevice(),
        id: 'nested-driver-owner',
        driverId: 'hiax-connected-300',
        ownerUri: 'homey:app:no.hoiax',
      },
      { ...HOMEY_DEVICE_FIELDS,
        ...buildHoiaxDevice(),
        id: 'myuplink-hoiax',
        driverId: 'homey:app:com.myuplink:hoiax',
        ownerUri: 'homey:app:com.myuplink',
      },
      { ...HOMEY_DEVICE_FIELDS,
        ...buildHoiaxDevice(),
        id: 'myuplink-other',
        driverId: 'homey:app:com.myuplink:ctc',
        ownerUri: 'homey:app:com.myuplink',
        capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', 'max_power_2000'],
        capabilitiesObj: {
          ...buildHoiaxDevice().capabilitiesObj,
          max_power_2000: { value: 'medium_power', setable: true },
        },
      },
    ]);

    expect(compactDriverId.controlAdapter).toEqual(expect.objectContaining({
      activationAvailable: true,
      activationEnabled: false,
    }));
    expect(nestedDriverOwner.controlAdapter).toEqual(expect.objectContaining({
      activationAvailable: true,
      activationEnabled: false,
    }));
    expect(myuplinkHoiax.controlAdapter).toEqual(expect.objectContaining({
      activationAvailable: true,
      activationEnabled: false,
    }));
    expect(myuplinkOther.controlAdapter).toBeUndefined();
  });

  it('detects native stepped-load wiring from MyUplink Høiax Connected 300 shape', async () => {
    // The rest of the read predates the step report, so the step is its freshest value.
    const readAt = '2026-04-01T12:00:00.000Z';
    const nativeStepObservedAt = '2026-04-01T12:03:00.000Z';
    const device = { ...HOMEY_DEVICE_FIELDS,
      id: 'myuplink-hoiax-connected-300',
      name: 'Connected 300',
      class: 'heater',
      driverId: 'homey:app:com.myuplink:hoiax',
      available: true,
      capabilities: [
        'measure_power',
        'target_temperature',
        'measure_temperature',
        'onoff',
        'max_power_3000',
      ],
      capabilitiesObj: {
        measure_power: { value: 1193, lastUpdated: readAt },
        target_temperature: { value: 80, lastUpdated: readAt },
        measure_temperature: { value: 54.8, lastUpdated: readAt },
        onoff: { value: true, lastUpdated: readAt },
        max_power_3000: { value: '1', setable: true, lastUpdated: nativeStepObservedAt },
      },
    } satisfies HomeyDeviceLike;

    const disabledManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {},
    );
    const [disabledParsed] = await seedTransportDevices(disabledManager, [device]);

    expect(disabledParsed.controlAdapter).toEqual(expect.objectContaining({
      activationAvailable: true,
      activationEnabled: false,
    }));
    expect(disabledParsed.capabilities).not.toContain('max_power_3000');

    const enabledManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
    );
    const [enabledParsed] = await seedTransportDevices(enabledManager, [device]);

    expect(enabledParsed.controlAdapter).toEqual(expect.objectContaining({
      activationEnabled: true,
    }));
    expect(enabledParsed.reportedStepId).toBe('low');
    expect(enabledParsed.lastFreshDataMs).toBe(new Date(nativeStepObservedAt).getTime());
    expect(enabledParsed.lastUpdated).toBe(new Date(nativeStepObservedAt).getTime());
  });

  it('writes native capability instead of triggering the stepped-load flow when enabled', async () => {
    const requestSteppedLoadStep = vi.fn(async () => ({ requested: true, acknowledged: true, transport: 'native_capability' } as const));
    const trigger = vi.fn(async () => undefined);
    const ctx = steppedCommandContext(requestSteppedLoadStep);

    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      // The planner decided this shed parks the device at `medium`, so the end
      // state is a step and the device keeps running there. Without the decision
      // the fixture would fall back to the `turn_off` floor and the executor
      // would drive the two-phase descent to off instead.
      plannedShedStepId: 'medium',
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: true,
      },
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    const wrote = await applySteppedLoadCommand(ctx, action!);

    expect(wrote).toBe(true);
    expect(requestSteppedLoadStep).toHaveBeenCalledWith({
      kind: 'step',
      deviceId: 'hoiax-1',
      profile: steppedProfile,
      desiredStepId: 'medium',
      planningPowerW: 1750,
      planningCurrentA: 0,
      previousStepId: 'max',
    });
    expect(trigger).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      deviceId: 'hoiax-1',
      targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
      desiredStepId: 'medium',
      commandTransport: 'native_capability',
    }));
  });

  it('does not record an issued step or cooldown when charging action metadata times out', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'charger', name: 'Futurehome', class: 'evcharger', driverId: 'homey:app:no.futurehome:ev_charger',
      settings: { currentLimit: 16 },
      capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
    };
    const values = new Map<string, unknown>();
    const settings = {
      get: (key: string) => values.get(key), getKeys: () => [...values.keys()],
      set: (key: string, value: unknown) => { values.set(key, value); },
      unset: (key: string) => { values.delete(key); },
    };
    const get = vi.fn(async (): Promise<unknown> => ({}));
    setRestClient({ get, put: vi.fn() });
    const logger = createLogger();
    const control = new ChargingCurrentControl(settings, new HomeyActionAccess({ settings,
      api: { getLocalUrl: async () => 'http://homey.local' }, cloud: { getHomeyId: async () => 'test' },
    }, logger, newWriteAnswerTimes()), new FlowActionCardInventory(logger), logger, () => [device], () => ({ connected: true, revision: 0 }),
    createChargingFlowWritesStore(openUserdataDatabase(IN_MEMORY_DATABASE)), deviceControlSettingsFixture());
    stubHttpRequest(vi.fn().mockResolvedValue({ ok: true, status: 200,
      headers: { get: () => 'test' }, json: async () => ({ intersectedScopes: ['homey.flow'] }),
    }));
    try {
      await control.access.save({ key: 'private-key' });
      await saveChargingCurrent(control, 'charger', { method: 'built_in', confirmation: 'none' });
      const timeout = new HomeyRequestTimeoutError('GET', '/api/manager/flow/flowcardaction');
      get.mockRejectedValue(timeout);
      const actionWrite = vi.spyOn(control.access, 'runAction');
      const capabilityWrite = vi.fn();
      let metadataFailure: unknown;
      const ctx = steppedCommandContext(async () => {
        const transport = await control.writeCurrent(device, 10, capabilityWrite).catch((error: unknown) => {
          metadataFailure = error;
          throw error;
        });
        return { requested: true, acknowledged: true, transport };
      });
      const action = buildSteppedAction({
        id: 'charger', name: 'Futurehome', binaryControl: { on: true }, currentState: 'on', plannedState: 'shed',
        controlModel: 'stepped_load', steppedLoadProfile: steppedProfile, selectedStepId: 'max',
        desiredStepId: 'medium', plannedShedStepId: 'medium', reason: { code: 'capacity' },
      });
      expect(action).not.toBeNull();
      await expect(applySteppedLoadCommand(ctx, action!)).resolves.toBe(false);
      expect(get).toHaveBeenCalledWith('manager/flow/flowcardaction');
      expect(actionWrite).not.toHaveBeenCalled();
      expect(capabilityWrite).not.toHaveBeenCalled();
      expect(ctx.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
      expect(ctx.recordShedActuation).not.toHaveBeenCalled();
      expect(ctx.recordRestoreActuation).not.toHaveBeenCalled();
      expect(logCapture.events).not.toContainEqual(expect.objectContaining({ event: 'stepped_load_command_outcome_unknown' }));
      expect(metadataFailure).toBeInstanceOf(Error);
      expect(metadataFailure).toMatchObject({ cause: timeout });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['native_capability', 'homey_action'] as const)(
    'treats a timed-out %s stepped write as issued-awaiting-confirmation with the actual route', async (transport) => {
    const timeout = new HomeyRequestTimeoutError('PUT', '/api/manager/devices/device/hoiax-1/capability/max_power_3000');
    const requestSteppedLoadStep = vi.fn(async () => {
      throw transport === 'homey_action' ? new SteppedLoadTransportError(transport, timeout) : timeout;
    });
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const recordShedActuation = vi.fn();
    const recordRestoreActuation = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      markSteppedLoadDesiredStepIssued,
      recordShedActuation,
      recordRestoreActuation,
    });
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    // Resolved like a slow success: the abandoned socket says nothing about
    // whether the hub applied the step.
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(true);
    // Arms no reachability probe — an abandoned socket must not be allowed to
    // conclude the device cannot reach the rung.
    expect(markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({
      unacknowledged: true,
    }));
    // Never stamps the home-wide restore clock on an unconfirmed write.
    expect(recordRestoreActuation).not.toHaveBeenCalled();
    // The shed direction DOES stamp: assuming an unconfirmed step-down happened
    // only ever delays the next resume, which errs toward the cap.
    expect(recordShedActuation).toHaveBeenCalledWith('hoiax-1', 'Connected 300', expect.any(Number));
    // Still pending — confirmation stays REQUIRED, so the device is not settled
    // and observed truth has to arrive through telemetry.
    expect(markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'hoiax-1',
      desiredStepId: 'medium',
      previousStepId: 'max',
    }));
    expect(markSteppedLoadDesiredStepIssued).not.toHaveBeenCalledWith(expect.objectContaining({
      confirmationPolicy: 'assume_applied',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_outcome_unknown',
      reasonCode: 'command_request_timed_out',
      commandTransport: transport,
      deviceId: 'hoiax-1',
      desiredStepId: 'medium',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_failed',
    }));
  });

  // A slow cloud card (Tesla charge_current) can outlive the caller's timeout;
  // the next command for that device is refused unsent while it is outstanding.
  // Nothing went out: no failure, no pending record, no cooldown, no contest.
  it('skips a step refused while the previous Flow action is outstanding, recording nothing', async () => {
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const recordShedActuation = vi.fn();
    const recordRestoreActuation = vi.fn();
    const ctx = steppedCommandContext(vi.fn(async () => {
      throw new SteppedLoadTransportError('homey_action', new HomeyRequestInFlightError());
    }), { markSteppedLoadDesiredStepIssued, recordShedActuation, recordRestoreActuation });
    const commandSent = vi.spyOn(ctx.execution.controlContests, 'commandSent');
    const action = buildSteppedAction({
      id: 'tesla', name: 'Car', binaryControl: { on: true }, currentState: 'on', plannedState: 'shed',
      controlModel: 'stepped_load', steppedLoadProfile: steppedProfile, selectedStepId: 'max',
      desiredStepId: 'medium', plannedShedStepId: 'medium', reason: { code: 'capacity' },
    });
    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    expect(markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    expect(recordShedActuation).not.toHaveBeenCalled();
    expect(recordRestoreActuation).not.toHaveBeenCalled();
    expect(commandSent).not.toHaveBeenCalled();
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({ event: 'stepped_load_command_failed' }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({ event: 'executor_stepped_error' }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({ event: 'stepped_load_command_outcome_unknown' }));
  });

  it('refuses a busy charger before reading its action metadata', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'charger', name: 'Futurehome', class: 'evcharger', driverId: 'homey:app:no.futurehome:ev_charger',
      settings: { currentLimit: 16 },
      capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
    };
    const values = new Map<string, unknown>();
    const settings = {
      get: (key: string) => values.get(key), getKeys: () => [...values.keys()],
      set: (key: string, value: unknown) => { values.set(key, value); },
      unset: (key: string) => { values.delete(key); },
    };
    const get = vi.fn(async (): Promise<unknown> => ({}));
    setRestClient({ get, put: vi.fn() });
    const logger = createLogger();
    const control = new ChargingCurrentControl(settings, new HomeyActionAccess({ settings,
      api: { getLocalUrl: async () => 'http://homey.local' }, cloud: { getHomeyId: async () => 'test' },
    }, logger, newWriteAnswerTimes()), new FlowActionCardInventory(logger), logger, () => [device], () => ({ connected: true, revision: 0 }),
    createChargingFlowWritesStore(openUserdataDatabase(IN_MEMORY_DATABASE)), deviceControlSettingsFixture());
    stubHttpRequest(vi.fn().mockResolvedValue({ ok: true, status: 200,
      headers: { get: () => 'test' }, json: async () => ({ intersectedScopes: ['homey.flow'] }),
    }));
    try {
      await control.access.save({ key: 'private-key' });
      await saveChargingCurrent(control, 'charger', { method: 'built_in', confirmation: 'none' });
      vi.spyOn(control.access, 'isActionInFlight').mockReturnValue(true);
      const failure = await control.writeCurrent(device, 10, vi.fn()).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SteppedLoadTransportError);
      expect((failure as SteppedLoadTransportError).cause).toBeInstanceOf(HomeyRequestInFlightError);
      expect(get).not.toHaveBeenCalledWith('manager/flow/flowcardaction');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('treats an unacknowledged flow trigger as the same unknown outcome as a native timeout', async () => {
    const requestSteppedLoadStep = vi.fn(async () => ({
      requested: true as const, acknowledged: false as const, transport: 'flow' as const, reasonCode: 'flow_trigger_timeout' as const,
    }));
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      markSteppedLoadDesiredStepIssued,
    });
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(true);
    expect(markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'hoiax-1',
      desiredStepId: 'medium',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_outcome_unknown',
      reasonCode: 'flow_trigger_timeout',
      commandTransport: 'flow',
      deviceId: 'hoiax-1',
    }));
    // Not the "there is no transport" skip — a trigger did go out.
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      reasonCode: 'command_unavailable',
    }));
  });

  it('backs off repeated native refusals until the next retry can raise the level', async () => {
    const request = vi.fn<ActuatorTransport['requestSteppedLoadStep']>()
      .mockRejectedValue(new HomeyHttpStatusError(500, 'Device rejected level change'));
    const { ctx } = nativeRetryContext(request);
    const raise = buildSteppedAction({
      id: 'heater', name: 'Heater', binaryControl: { on: true }, currentState: 'on', plannedState: 'keep',
      steppedLoadProfile: steppedProfile, selectedStepId: 'low', desiredStepId: 'medium',
      reason: { code: 'keep', detail: null },
    }, 'low');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let issuedAtMs = Date.now();
      for (const delay of [30_000, 120_000, 300_000, 900_000, 900_000]) {
        expect(await applySteppedLoadCommand(ctx, raise!)).toBe(false);
        expect(request).toHaveBeenCalledTimes(1);
        request.mockClear();
        issuedAtMs += delay;
        vi.setSystemTime(issuedAtMs - 1);
        expect(await applySteppedLoadCommand(ctx, raise!)).toBe(false);
        expect(request).not.toHaveBeenCalled();
        vi.setSystemTime(issuedAtMs);
      }
      expect(ctx.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
      expect(ctx.recordRestoreActuation).not.toHaveBeenCalled();
      request.mockResolvedValue({ requested: true, acknowledged: true, transport: 'native_capability' });
      expect(await applySteppedLoadCommand(ctx, raise!)).toBe(true);
      expect(ctx.markSteppedLoadDesiredStepIssued).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('only holds the refused increase, leaving a reduction to that same level available', async () => {
    const request = vi.fn<ActuatorTransport['requestSteppedLoadStep']>()
      .mockResolvedValue({ requested: true, acknowledged: true, transport: 'native_capability' });
    const { ctx, store } = nativeRetryContext(request);
    const plan = {
      id: 'heater', name: 'Heater', binaryControl: { on: true }, currentState: 'on', plannedState: 'shed',
      steppedLoadProfile: steppedProfile, selectedStepId: 'max', desiredStepId: 'medium',
      plannedShedStepId: 'medium', reason: { code: 'capacity' },
    } satisfies SteppedActionInput;
    const raise = buildSteppedAction(plan, 'low');
    const lower = buildSteppedAction(plan, 'max');
    const now = Date.now();
    store.recordNativeStepRejection('main', 'heater', { id: 'medium', planningPowerW: 1750 }, now);
    store.noteReportedStep('heater', 'medium', now - 1);
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(await applySteppedLoadCommand(ctx, lower!)).toBe(true);
    store.noteReportedStep('heater', 'medium', now);
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(true);
    store.recordNativeStepRejection('main', 'heater', { id: 'max', planningPowerW: 3000 }, now);
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(true);
    store.recordNativeStepRejection('main', 'heater', { id: 'medium', planningPowerW: 1500 }, now);
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(true);
    store.recordNativeStepRejection('another-home', 'heater', { id: 'medium', planningPowerW: 1750 }, now);
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(true);
  });

  it.each([
    ['10a', 'steady', '6a'],
    ['6a', 'step_up_while_on', '7a'],
  ])('immediately lowers a live 10 A report when the plan saw %s (%s) and %s was refused', async (selectedStepId, transition, target) => {
    const request = vi.fn<ActuatorTransport['requestSteppedLoadStep']>()
      .mockResolvedValue({ requested: true, acknowledged: true, transport: 'native_capability' });
    const { ctx, store } = nativeRetryContext(request);
    const low = { id: '6a', planningPowerW: 1380, planningCurrentA: 6 };
    const high = { id: '7a', planningPowerW: 1610, planningCurrentA: 7 };
    const desired = target === '6a' ? low : high;
    const charger = { id: 'charger', name: 'Charger', binaryControl: { on: true }, isEvCharger: true };
    const action = buildSteppedAction({
      ...charger, currentState: 'on', plannedState: 'keep', selectedStepId, desiredStepId: desired.id,
      steppedLoadProfile: { steps: [low, high] },
      reason: { code: 'keep', detail: null },
    }, selectedStepId);
    expect(action?.intent.transition?.effectiveTransition).toBe(transition);
    store.recordNativeStepRejection('main', charger.id, desired, Date.now());
    ctx.readDevice = () => ({
      ...charger, available: true, targets: [], reportedStepId: '10a', reportedStepPowerW: 2300,
    });
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(true);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ desiredStepId: desired.id }));
  });

  it('retries a rejected Flow reduction while a raise to the same step stays backed off', async () => {
    const requestSteppedLoadStep = vi.fn<ActuatorTransport['requestSteppedLoadStep']>()
      .mockResolvedValueOnce({ requested: false, reason: 'flow_trigger_rejected' })
      .mockResolvedValue({ requested: true, acknowledged: true, transport: 'flow' });
    const recordFlowAttempt = vi.fn();
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const recordShedActuation = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      trackFlowStepAttempt: () => recordFlowAttempt,
      markSteppedLoadDesiredStepIssued,
      recordShedActuation,
    });
    const plannedShed = {
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    } satisfies SteppedActionInput;
    const action = buildSteppedAction(plannedShed);

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    expect(recordFlowAttempt).toHaveBeenCalledExactlyOnceWith('rejected');
    expect(markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    expect(recordShedActuation).not.toHaveBeenCalled();

    const original = ctx.getSteppedLoadCommandSession;
    vi.spyOn(ctx, 'getSteppedLoadCommandSession').mockImplementation((deviceId) => ({
      ...original(deviceId),
      rejectedFlowStepRetry: { stepId: 'medium', retryAtMs: Date.now() + 30_000 },
    }));
    // A newer observation can put the device below the planned rung. Asking
    // for the same rung then raises it, so the rejection still paces the write.
    const raise = buildSteppedAction(plannedShed, 'low');
    expect(raise).toMatchObject({ current: { stepId: 'low' }, intent: { desired: { stepId: 'medium' } } });
    expect(await applySteppedLoadCommand(ctx, raise!)).toBe(false);
    const unmapped = buildSteppedAction(plannedShed, 'above-ladder');
    expect(unmapped).toMatchObject({ current: { stepId: 'above-ladder', stepForShed: undefined } });
    expect(await applySteppedLoadCommand(ctx, unmapped!)).toBe(false);
    expect(requestSteppedLoadStep).toHaveBeenCalledTimes(1);

    expect(await applySteppedLoadCommand(ctx, action!)).toBe(true);
    expect(requestSteppedLoadStep).toHaveBeenCalledTimes(2);
    expect(recordFlowAttempt).toHaveBeenLastCalledWith('requested');
    expect(markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({ desiredStepId: 'medium' }));
    expect(recordShedActuation).toHaveBeenCalledWith('hoiax-1', 'Connected 300', expect.any(Number));
  });

  it('does not log a superseded unacknowledged stepped write as a definite failure', async () => {
    const requestSteppedLoadStep = vi.fn(async () => {
      throw new HomeyRequestTimeoutError('PUT', '/api/manager/devices/device/hoiax-1/capability/max_power_3000');
    });
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      markSteppedLoadDesiredStepIssued,
      // The write lost its claim while in flight; the successor owns the
      // bookkeeping now.
      isAuthorityCurrent: () => false,
    });
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    // Superseded: it stamps nothing the successor owns...
    expect(markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    // ...and it is still an UNKNOWN outcome, so it is not logged as a failure.
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_failed',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'executor_stepped_error',
    }));
  });

  it('keeps an unacknowledged post-activation reassertion retryable, not settled', async () => {
    // The reassertion after a binary activation exists because the device may
    // have reset its own step limit to a HIGHER rung, so the pre-activation
    // observation cannot be trusted. If that write goes unacknowledged and
    // nothing is recorded, the stale evidence reads as settled and no cycle
    // retries — leaving the device above the planned limit.
    const requestSteppedLoadStep = vi.fn(async () => {
      throw new HomeyRequestTimeoutError('PUT', '/api/manager/devices/device/hoiax-1/capability/max_power_3000');
    });
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      markSteppedLoadDesiredStepIssued,
    });
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!, undefined, {
      force: true,
      recordPlanActuation: false,
      preserveMaterializedConfirmation: true,
      commandPurpose: 'post_activation_step',
    })).toBe(true);

    // Records the pending state despite `preserveMaterializedConfirmation`:
    // that guard is for writes that succeeded, not for ones nobody answered.
    expect(markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({
      desiredStepId: 'medium',
      unacknowledged: true,
    }));
  });

  it.each([
    new Error('Step not allowed'),
    new HomeyHttpStatusError(500, 'Device rejected level change'),
  ])('logs stepped write failure and records only a device refusal (%s)', async (failure) => {
    const requestSteppedLoadStep = vi.fn(async () => { throw failure; });
    const markSteppedLoadDesiredStepIssued = vi.fn();
    const recordNativeStepRejection = vi.fn();
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      markSteppedLoadDesiredStepIssued,
      steppedCommandStore: { recordNativeStepRejection },
    });
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'max',
      desiredStepId: 'medium',
      plannedShedStepId: 'medium',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    expect(markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    if (failure instanceof HomeyHttpStatusError) {
      expect(recordNativeStepRejection).toHaveBeenCalledExactlyOnceWith(
        'main', 'hoiax-1', { id: 'medium', planningPowerW: 1750 }, expect.any(Number),
      );
    } else {
      expect(recordNativeStepRejection).not.toHaveBeenCalled();
    }
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_failed',
      reasonCode: 'command_failed',
      deviceId: 'hoiax-1',
    }));
  });

  it.each([
    ['report', true], ['echo', true], ['report', false], ['echo', false],
  ] as const)('records a late refusal only without fresh matching %s (fresh: %s)', async (feedback, fresh) => {
    const recordNativeStepRejection = vi.fn();
    let observed: ReturnType<ExecutorCommandContext['getObservedState']>;
    const requestSteppedLoadStep = vi.fn(async () => {
      // Feedback arrives before Homey's write response completes.
      const observedAtMs = Date.now() - (fresh ? 0 : 1_000);
      observed = {
        id: 'water-heater', name: 'Water heater', targets: [], available: true,
        ...(feedback === 'report'
          ? { reportedStepId: 'medium', reportedStepObservedAtMs: observedAtMs }
          : { acknowledgedStep: { stepId: 'medium', observedAtMs } }),
      };
      throw new HomeyHttpStatusError(500, 'Device rejected level change');
    });
    const ctx = steppedCommandContext(requestSteppedLoadStep, {
      getObservedState: () => observed,
      steppedCommandStore: { recordNativeStepRejection },
    });
    const action = buildSteppedAction({
      id: 'water-heater', name: 'Water heater', binaryControl: { on: true },
      currentState: 'on', plannedState: 'shed', controlModel: 'stepped_load',
      steppedLoadProfile: steppedProfile, selectedStepId: 'max', desiredStepId: 'medium',
      plannedShedStepId: 'medium', reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    if (fresh) expect(recordNativeStepRejection).not.toHaveBeenCalled();
    else expect(recordNativeStepRejection).toHaveBeenCalledExactlyOnceWith(
      'main', 'water-heater', { id: 'medium', planningPowerW: 1750 }, expect.any(Number),
    );
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_failed', deviceId: 'water-heater',
    }));
  });

  it('does not apply a stale stepped command while an outside-off hold is active', async () => {
    const requestSteppedLoadStep = vi.fn(async () => ({
      requested: true,
      acknowledged: true, transport: 'native_capability',
    } as const));
    const ctx = steppedCommandContext(requestSteppedLoadStep, {}, (deviceId: string) => deviceId === 'hoiax-1');
    const action = buildSteppedAction({
      id: 'hoiax-1',
      name: 'Connected 300',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'keep',
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'low',
      desiredStepId: 'max',
      reason: { code: 'keep', detail: null },
    });

    expect(action).not.toBeNull();
    expect(await applySteppedLoadCommand(ctx, action!)).toBe(false);
    expect(requestSteppedLoadStep).not.toHaveBeenCalled();
  });

  it('triggers the stepped-load flow for configured target_power models without native capability support', async () => {
    const trigger = vi.fn(async (..._args: unknown[]) => undefined);
    const requestSteppedLoadStep = vi.fn(async (params: {
      deviceId: string;
      desiredStepId: string;
      planningPowerW: number;
      planningCurrentA: number;
      previousStepId?: string;
    }) => {
      await trigger({
        step_id: params.desiredStepId,
        planning_power_w: params.planningPowerW,
        planning_current_a: params.planningCurrentA,
        previous_step_id: params.previousStepId ?? '',
      }, {
        deviceId: params.deviceId,
      });
      return { requested: true, acknowledged: true, transport: 'flow' } as const;
    });
    const ctx = steppedCommandContext(requestSteppedLoadStep);

    const action = buildSteppedAction({
      id: 'synthetic-target-power-1',
      name: 'Configured charger',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: '6a', planningPowerW: 1380 },
          { id: '8a', planningPowerW: 1840 },
        ],
      },
      selectedStepId: '8a',
      desiredStepId: '6a',
      shedAction: 'set_step',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    const wrote = await applySteppedLoadCommand(ctx, action!);

    expect(wrote).toBe(true);
    expect(requestSteppedLoadStep).toHaveBeenCalledWith({
      kind: 'step',
      deviceId: 'synthetic-target-power-1',
      profile: action!.intent.steppedLoadProfile,
      desiredStepId: '6a',
      planningPowerW: 1380,
      planningCurrentA: 0,
      previousStepId: '8a',
    });
    expect(trigger).toHaveBeenCalledWith({
      step_id: '6a',
      planning_power_w: 1380,
      planning_current_a: 0,
      previous_step_id: '8a',
    }, {
      deviceId: 'synthetic-target-power-1',
    });
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      deviceId: 'synthetic-target-power-1',
      targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
      desiredStepId: '6a',
    }));
  });

  it('triggers the stepped-load flow for EV target-power presets with native EV wiring', async () => {
    const trigger = vi.fn(async (..._args: unknown[]) => undefined);
    const requestSteppedLoadStep = vi.fn(async (params: {
      deviceId: string;
      desiredStepId: string;
      planningPowerW: number;
      planningCurrentA: number;
      previousStepId?: string;
    }) => {
      await trigger({
        step_id: params.desiredStepId,
        planning_power_w: params.planningPowerW,
        planning_current_a: params.planningCurrentA,
        previous_step_id: params.previousStepId ?? '',
      }, {
        deviceId: params.deviceId,
      });
      return { requested: true, acknowledged: true, transport: 'flow' } as const;
    });
    const ctx = steppedCommandContext(requestSteppedLoadStep);

    const action = buildSteppedAction({
      id: 'zaptec-go-1',
      name: 'Zaptec Go',
      binaryControl: { on: true },
      currentState: 'on',
      plannedState: 'shed',
      controlModel: 'stepped_load',
      steppedLoadProfile: {
        // EV preset profiles now carry the producer-resolved per-step
        // installation current; the executor reads `planningCurrentA` off the
        // step (6a @ 3-phase = 4140 / (230*3) = 6 A).
        steps: [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: '6a', planningPowerW: 4140, planningCurrentA: 6 },
          { id: '16a', planningPowerW: 11040, planningCurrentA: 16 },
        ],
      },
      selectedStepId: '16a',
      desiredStepId: '6a',
      controlAdapter: {
        activationEnabled: true,
      },
      shedAction: 'set_step',
      reason: { code: 'capacity' },
    });

    expect(action).not.toBeNull();
    const wrote = await applySteppedLoadCommand(ctx, action!);

    expect(wrote).toBe(true);
    expect(requestSteppedLoadStep).toHaveBeenCalledWith({
      kind: 'step',
      deviceId: 'zaptec-go-1',
      profile: action!.intent.steppedLoadProfile,
      desiredStepId: '6a',
      planningPowerW: 4140,
      planningCurrentA: 4140 / (230 * 3),
      previousStepId: '16a',
    });
    expect(trigger).toHaveBeenCalledWith({
      step_id: '6a',
      planning_power_w: 4140,
      planning_current_a: 4140 / (230 * 3),
      previous_step_id: '16a',
    }, {
      deviceId: 'zaptec-go-1',
    });
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      deviceId: 'zaptec-go-1',
      targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
      desiredStepId: '6a',
    }));
  });

  it('applies native stepped-load commands from the cached observed adapter', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': buildHoiaxDevice() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await initWithLiveFeed(deviceManager);
      // Init reads the hub location once; only the refresh cycle's GETs are budgeted below.
      const initGetCalls = get.mock.calls.length;
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      // The refresh cycle owns its GETs (device list + the piggybacked zone
      // tree); the invariant under test is that the COMMAND path below adds
      // none, so anchor on the post-refresh count. The exact-budget pin makes
      // a future third piggybacked per-refresh GET a conscious decision.
      const refreshGetCalls = get.mock.calls.length;
      expect(refreshGetCalls - initGetCalls).toBe(2);
      get.mockRejectedValue(new Error('command path must not fetch devices'));

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(get).toHaveBeenCalledTimes(refreshGetCalls);
      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-1/capability/max_power_3000',
        pelsCapabilityWrite('medium_power'),
      );
      expect(logCapture.findEvent('device_capability_write_requested')).toMatchObject({
        event: 'device_capability_write_requested',
        deviceId: 'hoiax-1',
        capabilityId: 'max_power_3000',
        writeCapabilityId: 'max_power_3000',
        value: 'medium_power',
        valueType: 'string',
        writeValue: 'medium_power',
      });
      expect(logCapture.findEvent('device_capability_write_accepted')).toMatchObject({
        event: 'device_capability_write_accepted',
        deviceId: 'hoiax-1',
        capabilityId: 'max_power_3000',
        writeCapabilityId: 'max_power_3000',
        value: 'medium_power',
        valueType: 'string',
        writeValue: 'medium_power',
      });

      put.mockClear();
      emitDeviceUpdate({
        ...buildHoiaxDevice(),
        capabilitiesObj: {
          ...buildHoiaxDevice().capabilitiesObj,
          max_power_3000: { value: 2, setable: true },
        },
      });

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-1/capability/max_power_3000',
        pelsCapabilityWrite('2'),
      );

      const liveStateObserved = vi.fn();
      const realtimeReconcile = vi.fn();
      onObservedState(deviceManager, liveStateObserved);
      onObservedControlState(deviceManager, realtimeReconcile);
      await emitCapability('hoiax-1', 'max_power_3000', '3');

      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        reportedStepId: 'max',
      }));
      const observedCursor = liveStateObserved.mock.calls[0]?.[0] as {
        observationSeq: number;
        observedAtMs: number;
      };
      expect(liveStateObserved).toHaveBeenCalledWith(expect.objectContaining({
        source: 'realtime_capability',
        deviceId: 'hoiax-1',
        observationSeq: expect.any(Number),
        observedAtMs: expect.any(Number),
        capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      }));
      expect(realtimeReconcile).toHaveBeenCalledWith(expect.objectContaining({
        deviceId: 'hoiax-1',
        observationSeq: observedCursor.observationSeq,
        observedAtMs: observedCursor.observedAtMs,
        name: 'Connected 300',
        changes: [{
          capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
          previousValue: 'medium',
          nextValue: 'max',
        }],
      }));

      put.mockClear();
      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-1/capability/max_power_3000',
        pelsCapabilityWrite('2'),
      );
    } finally {
      restoreMockRestClient();
    }
  });

  it('dispatches an observed-state delta for a native power-step that keeps the same reported step', async () => {
    // Regression for the stage-4b finding: a native power-step update that does
    // NOT change the reported step still advances lastFreshDataMs in place. Only
    // the reported-step-changed branch dispatches via
    // emitNativeSteppedLoadReportedStepChanged, so without an explicit push the
    // observer projection's freshness would lag the snapshot until the next full
    // refresh — and a projection-fed freshness reader would see the device stale.
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': buildHoiaxDevice() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    setRestClient({ get, put: vi.fn().mockResolvedValue(undefined) });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );
      await initWithLiveFeed(deviceManager);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      const observed = vi.fn();
      const reconcile = vi.fn();
      onObservedState(deviceManager, observed);
      onObservedControlState(deviceManager, reconcile);

      // First power-step changes the reported step (medium -> max): the
      // reported-step-changed branch dispatches both observed + reconcile.
      await emitCapability('hoiax-1', 'max_power_3000', '3');
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ reportedStepId: 'max' }));
      expect(observed).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledTimes(1);

      observed.mockClear();
      reconcile.mockClear();

      // Same power-step again (max -> max): no reported-step change, but the
      // freshness bump must still surface as an observed-state delta — and NOT a
      // control-state change (nothing control-relevant changed).
      await emitCapability('hoiax-1', 'max_power_3000', '3');
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ reportedStepId: 'max' }));
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({
        source: 'realtime_capability',
        deviceId: 'hoiax-1',
        capabilityId: 'max_power_3000',
      }));
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      restoreMockRestClient();
    }
  });

  it('uses DeviceTransport flow transport for non-native stepped-load commands', async () => {
    mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed = [];
    const ampereProfile: SteppedLoadProfile = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: '6a', planningPowerW: 1380 },
        { id: '8a', planningPowerW: 1840 },
      ],
    };
    const deviceManager = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      createLogger(),
      {
        settings: { getDeviceControlProfile: () => ampereProfile },
      },
      undefined,
      { getFlowTriggerCard: (cardId) => mockHomeyInstance.flow.getTriggerCard(cardId) },
    );
    const [seeded] = await seedTransportDevices(deviceManager, [buildFlowSteppedLoad()]);
    expect(seeded).toEqual(expect.objectContaining({ controlModel: 'stepped_load', steppedLoadProfile: ampereProfile }));

    await expect(deviceManager.requestSteppedLoadStep({
      deviceId: 'flow-step-1',
      profile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: '6a', planningPowerW: 1380 },
          { id: '8a', planningPowerW: 1840 },
        ],
      },
      desiredStepId: '6a',
      planningPowerW: 1380,
      planningCurrentA: 0,
      previousStepId: '8a',
    }))
      .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'flow' });

    expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed).toEqual([{
      tokens: {
        step_id: '6a',
        planning_power_w: 1380,
        planning_current_a: 0,
        previous_step_id: '8a',
      },
      state: { deviceId: 'flow-step-1' },
    }]);
  });

  it('does not use native stepped-load transport when native activation is disabled', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': buildHoiaxDevice() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed = [];
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
        },
        undefined,
        { getFlowTriggerCard: (cardId) => mockHomeyInstance.flow.getTriggerCard(cardId) },
      );

      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
        previousStepId: 'low',
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'flow' });

      expect(put).not.toHaveBeenCalled();
      expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed).toEqual([{
        tokens: {
          step_id: 'medium',
          planning_power_w: 1750,
          planning_current_a: 0,
          previous_step_id: 'low',
        },
        state: { deviceId: 'hoiax-1' },
      }]);
    } finally {
      restoreMockRestClient();
    }
  });

  it('rejects stepped-load flow requests whose trigger fails', async () => {
    const logger = createLogger();
    const failure = new Error('trigger failed');
    const homey = {
      flow: {
        getTriggerCard: () => ({
          trigger: () => Promise.reject(failure),
        }),
      },
    } as unknown as Homey.App;
    const deviceManager = createTestDeviceTransport(
      homey,
      logger,
      {
        settings: { getDeviceControlProfile: () => steppedProfile },
      },
      undefined,
      { getFlowTriggerCard: () => ({ trigger: () => Promise.reject(failure) }) },
    );
    await seedTransportDevices(deviceManager, [buildFlowSteppedLoad()]);

    await expect(deviceManager.requestSteppedLoadStep({
      deviceId: 'flow-step-1',
      profile: steppedProfile,
      desiredStepId: 'medium',
      planningPowerW: 1750,
      planningCurrentA: 0,
    }))
      .resolves.toEqual({ requested: false, reason: 'flow_trigger_rejected' });

    expect(logger.structuredLog.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_command_failed',
      reasonCode: 'flow_trigger_failed',
      deviceId: 'flow-step-1',
      deviceName: 'Flow backed charger',
      desiredStepId: 'medium',
      planningPowerW: 1750,
      commandTransport: 'flow',
      err: expect.objectContaining({
        message: 'trigger failed',
      }),
    }));
  });

  it('abandons a stepped-load flow request when trigger acceptance never settles', async () => {
    vi.useFakeTimers();
    try {
      const logger = createLogger();
      const trigger = vi.fn(() => new Promise<never>(() => {}));
      const homey = {
        flow: {
          getTriggerCard: () => ({ trigger }),
        },
      } as unknown as Homey.App;
      const deviceManager = createTestDeviceTransport(
        homey,
        logger,
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
        },
        undefined,
        { getFlowTriggerCard: () => ({ trigger }) },
      );
      await seedTransportDevices(deviceManager, [buildFlowSteppedLoad()]);

      const request = deviceManager.requestSteppedLoadStep({
        deviceId: 'flow-step-1',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(request).resolves.toEqual({
        requested: true, acknowledged: false, transport: 'flow', reasonCode: 'flow_trigger_timeout',
      });
      // Unacknowledged, not failed — the executor waits for telemetry rather
      // than treating this as a definite rejection.
      expect(logger.structuredLog.warn).toHaveBeenCalledWith(expect.objectContaining({
        event: 'stepped_load_flow_trigger_unacknowledged',
        reasonCode: 'flow_trigger_timeout',
        deviceId: 'flow-step-1',
        deviceName: 'Flow backed charger',
        desiredStepId: 'medium',
        planningPowerW: 1750,
        commandTransport: 'flow',
        timeoutMs: 10_000,
      }));
      expect(logger.structuredLog.error).not.toHaveBeenCalledWith(expect.objectContaining({
        event: 'stepped_load_command_failed',
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores native stepped-load local write echoes as reported step feedback', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': buildHoiaxDevice() };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await initWithLiveFeed(deviceManager);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      const liveStateObserved = vi.fn();
      const realtimeReconcile = vi.fn();
      onObservedState(deviceManager, liveStateObserved);
      onObservedControlState(deviceManager, realtimeReconcile);

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'max',
        planningPowerW: 1750,
        planningCurrentA: 0,
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-1/capability/max_power_3000',
        pelsCapabilityWrite('high_power'),
      );

      await emitCapability('hoiax-1', 'max_power_3000', 'high_power', ownWriteTransactionId(put, 'hoiax-1', 'max_power_3000'));

      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        reportedStepId: 'medium',
      }));
      expect(liveStateObserved).not.toHaveBeenCalled();
      expect(realtimeReconcile).not.toHaveBeenCalled();
    } finally {
      restoreMockRestClient();
    }
  });

  it('keeps the native stepped-load command adapter across a transient empty SDK read', async () => {
    // Regression: a transient empty SDK read is held back by the abandon-grace
    // guard (the snapshot is preserved), but the native stepped-load adapter must
    // be preserved too. Previously the adapter was torn down before the guard ran,
    // so a default-on Høiax step command would silently no-op until the next good
    // read re-registered it.
    let devicePayload: Record<string, unknown> = { 'hoiax-1': buildHoiaxDevice() };
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return devicePayload;
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      expect(deviceManager.getSnapshot().map((d) => d.id)).toEqual(['hoiax-1']);

      // Transient empty read: the SDK returns no devices for one refresh.
      devicePayload = {};
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      // The abandon-grace guard preserves the snapshot...
      expect(deviceManager.getSnapshot().map((d) => d.id)).toEqual(['hoiax-1']);

      // ...and the native stepped-load adapter for the preserved device survives,
      // so a step command still routes (it would resolve false with no adapter).
      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-1',
        profile: steppedProfile,
        desiredStepId: 'max',
        planningPowerW: 1750,
        planningCurrentA: 0,
      })).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });
      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-1/capability/max_power_3000',
        pelsCapabilityWrite('high_power'),
      );
    } finally {
      restoreMockRestClient();
    }
  });

  it('dates the reported step when a native on/off report moves it', async () => {
    // The step and its time travel together: a reader asking when the device
    // was seen at its step must not get the time of an earlier report.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 3, 12, 0, 0));
    // Running, with no power level reported: switching off reports the off step.
    const runningDevice = {
      ...buildHoiaxDevice(),
      capabilitiesObj: {
        ...buildHoiaxDevice().capabilitiesObj,
        max_power_3000: { value: undefined, setable: true },
      },
    };
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': runningDevice };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    setRestClient({ get, put: vi.fn().mockResolvedValue(undefined) });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );
      await initWithLiveFeed(deviceManager);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ reportedStepId: undefined }));

      const turnedOffAtMs = Date.UTC(2026, 10, 3, 12, 20, 0);
      vi.setSystemTime(turnedOffAtMs);
      await emitCapability('hoiax-1', 'onoff', false);
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        reportedStepId: 'off', reportedStepObservedAtMs: turnedOffAtMs,
      }));

      // A repeat of the same step is no new observation of it, and keeps its time.
      vi.setSystemTime(Date.UTC(2026, 10, 3, 12, 40, 0));
      await emitCapability('hoiax-1', 'onoff', false);
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        reportedStepId: 'off', reportedStepObservedAtMs: turnedOffAtMs,
      }));
    } finally {
      restoreMockRestClient();
      vi.useRealTimers();
    }
  });

  it('clears fallback off-step reporting when native onoff turns back on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const offDevice = {
      ...buildHoiaxDevice(),
      capabilitiesObj: {
        ...buildHoiaxDevice().capabilitiesObj,
        onoff: { value: false, setable: true, lastUpdated: new Date().toISOString() },
        max_power_3000: { value: undefined, setable: true },
      },
    };
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-1': offDevice };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    setRestClient({ get, put: vi.fn().mockResolvedValue(undefined) });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: { getDeviceControlProfile: () => steppedProfile },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await initWithLiveFeed(deviceManager);
      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        binaryControl: { on: false },
        reportedStepId: 'off',
      }));

      const realtimeReconcile = vi.fn();
      onObservedControlState(deviceManager, realtimeReconcile);
      vi.setSystemTime(Date.now() + 1);
      await emitCapability('hoiax-1', 'onoff', true);

      expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
        binaryControl: { on: true },
      }));
      expect(deviceManager.getSnapshot()[0]).not.toHaveProperty('reportedStepId');
      expect(realtimeReconcile).toHaveBeenCalledWith(expect.objectContaining({
        deviceId: 'hoiax-1',
        name: 'Connected 300',
        changes: [{
          capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
          previousValue: 'off',
          nextValue: 'unknown',
        }],
      }));
    } finally {
      restoreMockRestClient();
      vi.useRealTimers();
    }
  });

  it('uses driver overrides when caching native stepped-load command adapters', async () => {
    const rawMockDevice = { ...HOMEY_DEVICE_FIELDS,
      ...buildHoiaxDevice(),
      id: 'hoiax-mock',
      name: 'Connected 300 Mock',
      driverId: 'homey:app:com.example:heater',
      ownerUri: 'homey:app:com.example',
    } satisfies HomeyDeviceLike;
    const get = vi.fn(async (path: string) => {
      if (path === 'manager/devices/device') return { 'hoiax-mock': rawMockDevice };
      throw new Error(`unexpected device fetch: ${path}`);
    });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get, put });
    try {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: {
            getDeviceControlProfile: () => steppedProfile,
            getDeviceDriverIdOverride: (deviceId) => (
              deviceId === 'hoiax-mock' ? 'homey:app:no.hoiax:connected300' : undefined
            ),
          },
          nativeWiring: { resolveNativeWiringEnabled: () => true },
        },
      );

      await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

      await expect(deviceManager.requestSteppedLoadStep({
        deviceId: 'hoiax-mock',
        profile: steppedProfile,
        desiredStepId: 'medium',
        planningPowerW: 1750,
        planningCurrentA: 0,
      }))
        .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });

      expect(put).toHaveBeenCalledWith(
        'manager/devices/device/hoiax-mock/capability/max_power_3000',
        pelsCapabilityWrite('medium_power'),
      );
    } finally {
      setRestClient({
        get: (path) => mockHomeyInstance.api.get(path),
        put: (path, body) => mockHomeyInstance.api.put(path, body),
      });
    }
  });

  describe('target_power capability contract validation', () => {
    it('ignores configs whose min raises the range above zero', async () => {
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        createLogger(),
        {
          settings: {
            getDeviceTargetPowerConfig: () => ({ min: 1380, max: 3680, step: 460 }),
            getDevicePowerControlMode: () => 'automatic',
          },
        },
      );
      // Valid capability shape (range includes 0) so the device survives the
      // candidate filter; the malformed config should still not produce a
      // stepped-load profile.
      const [parsed] = await seedTransportDevices(deviceManager, [buildTargetPowerDevice({
        capabilitiesObj: {
          measure_power: { value: 0, lastUpdated: TARGET_POWER_READ_AT },
          target_power: {
            value: 0,
            min: 0,
            max: 3680,
            step: 460,
            excludeMax: 1380,
            setable: true,
            lastUpdated: TARGET_POWER_READ_AT,
          },
        },
      })]);
      // The valid capability falls back to the default capability-derived
      // profile. The malformed override config is ignored.
      expect(parsed.controlModel).toBe('stepped_load');
      expect(parsed.targetPowerConfig).toBeUndefined();
    });

    it('emits a deduplicated warning when target_power capability options violate the contract', async () => {
      const logger = createLogger();
      const deviceManager = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        logger,
        {},
      );
      const buildMalformedDevice = () => buildTargetPowerDevice({
        capabilities: ['measure_power', 'evcharger_charging', 'target_power'],
        capabilitiesObj: {
          measure_power: { value: 0, lastUpdated: TARGET_POWER_READ_AT },
          evcharger_charging: { value: false, setable: true, lastUpdated: TARGET_POWER_READ_AT },
          target_power: {
            value: 0,
            min: 1380,
            max: 3680,
            step: 460,
            setable: true,
            lastUpdated: TARGET_POWER_READ_AT,
          },
        },
      });
      await seedTransportDevices(deviceManager, [buildMalformedDevice()]);
      const warnings = (logger.structuredLog?.warn as ReturnType<typeof vi.fn>).mock.calls
        .filter(([payload]) => (payload as { event?: string }).event === 'target_power_contract_violation');
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toEqual(expect.objectContaining({
        event: 'target_power_contract_violation',
        issue: 'min_excludes_zero',
        deviceId: 'target-power-1',
        min: 1380,
        max: 3680,
        step: 460,
      }));

      // Re-parse the same device with identical options: the warning is deduplicated.
      await seedTransportDevices(deviceManager, [buildMalformedDevice()]);
      const repeatedWarnings = (logger.structuredLog?.warn as ReturnType<typeof vi.fn>).mock.calls
        .filter(([payload]) => (payload as { event?: string }).event === 'target_power_contract_violation');
      expect(repeatedWarnings).toHaveLength(1);
    });
  });

});

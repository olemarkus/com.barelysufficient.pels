import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { projectFlowInventoryDevice } from '../../lib/device/transport/flowReportedCapabilities';
import { captureDebugTopic } from '../utils/loggerCapture';
import { registerFlowCards, type FlowCardDeps } from '../../flowCards/registerFlowCards';
import { readAllObjectives } from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  createDeferredObjectiveEndedBus,
  createDeferredObjectiveHoursRemainingBus,
  createDeferredObjectiveHoursRemainingTracker,
  createDeferredObjectivePlanRevisionBus,
} from '../../lib/objectives/deferredObjectives';
import type { FlowBackedCapabilityReportOutcome } from '../../lib/device/flowBackedCapabilityReport';
import { PELS_MEASURE_STEP_CAPABILITY_ID } from '../../packages/shared-domain/src/steppedLoadSyntheticCapabilities';
import { createEvTargetPowerConfig } from '../../packages/shared-domain/src/evTargetPowerConfig';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import { DEVICE_TARGET_POWER_CONFIGS } from '../../lib/utils/settingsKeys';
import type {
  MeasuredPowerObservedProbe,
  ReportedStepObservedProbe,
  SteppedLoadDescriptorProbe,
  SteppedLoadProfile,
  TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { FlowCard } from '../../lib/utils/types';
import type { ReportSteppedLoadActualStepResult } from '../../lib/executor/steppedCommandState';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { transportSnapshotFixture } from '../utils/deviceSnapshotFixture';
import type { HeadroomForDeviceDecision } from '../../lib/plan/planHeadroomDevice';
import type { ObservedHeadroom } from '../../lib/power/lastTotalPower';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const steppedProfile: SteppedLoadProfile = {
  steps: [
    { id: 'off', planningPowerW: 0 },
    { id: 'low', planningPowerW: 1250 },
    { id: 'max', planningPowerW: 3000 },
  ],
};

const nativeSteppedSnapshot = (
  overrides: Partial<
    TransportDeviceSnapshot & MeasuredPowerObservedProbe
    & SteppedLoadDescriptorProbe & ReportedStepObservedProbe
  > = {},
): TransportDeviceSnapshot & MeasuredPowerObservedProbe
  & SteppedLoadDescriptorProbe & ReportedStepObservedProbe => transportSnapshotFixture({
  available: true,
  id: 'dev-1',
  expectedPowerKw: 1, expectedPowerSource: 'default',
  name: 'Connected 300',
  targets: [],
  binaryControl: { on: true },
  measuredPowerKw: 1.25,
  controlModel: 'stepped_load',
  steppedLoadProfile: steppedProfile,
  reportedStepId: 'low',
  controlAdapter: {
    kind: 'capability_adapter',
    activationAvailable: true,
    activationRequired: false,
    activationEnabled: true,
  },
  suggestedSteppedLoadProfile: steppedProfile,
  ...overrides,
});

const stateChangedOutcome = (
  overrides: Partial<FlowBackedCapabilityReportOutcome> = {},
): FlowBackedCapabilityReportOutcome => ({
  kind: 'state_changed',
  valueChanged: true,
  freshnessAdvanced: true,
  ...overrides,
});

const buildDeps = (overrides: Partial<FlowCardDeps> = {}) => {
  const actionListeners: Record<string, (args: unknown) => Promise<unknown>> = {};
  const structuredInfo = vi.fn();
  const structuredWarn = vi.fn();
  const structuredError = vi.fn();
  const actionAutocompleteListeners: Record<string, Record<string, (query: string, args?: Record<string, unknown>) => Promise<unknown>>> = {};
  const triggerListeners: Record<string, (args: unknown, state?: unknown) => Promise<unknown>> = {};
  const triggerAutocompleteListeners: Record<string, Record<string, (query: string, args?: Record<string, unknown>) => Promise<unknown>>> = {};
  const createCard = (cardId: string, kind: 'action' | 'condition' | 'trigger' = 'action'): FlowCard => ({
    registerRunListener: (listener: (args: unknown, state?: unknown) => Promise<unknown>) => {
      if (kind === 'trigger') {
        triggerListeners[cardId] = (args, state) => listener(args, state);
        return;
      }
      actionListeners[cardId] = (args) => listener(args);
    },
    registerArgumentAutocompleteListener: (arg: string, listener: (query: string, args?: Record<string, unknown>) => Promise<unknown>) => {
      const container = kind === 'trigger' ? triggerAutocompleteListeners : actionAutocompleteListeners;
      container[cardId] = {
        ...(container[cardId] ?? {}),
        [arg]: listener,
      };
    },
    trigger: vi.fn(),
  } as unknown as FlowCard);
  const deps: FlowCardDeps = {
    homey: {
      flow: {
        getActionCard: (cardId: string) => createCard(cardId, 'action'),
        getConditionCard: (cardId: string) => createCard(cardId, 'condition'),
        getTriggerCard: (cardId: string) => createCard(cardId, 'trigger'),
      },
      settings: { get: vi.fn(), set: vi.fn(), unset: vi.fn(), getKeys: vi.fn(() => []) },
    },
    // What production always wires; a case that needs another answer overrides it.
    areFlowBackedCardsAvailable: () => true,
    isDeviceInMainHome: () => true,
    hasMainHomeSmartTaskAuthority: () => true,
    getDeferredObjectiveActivePlans: () => null,
    getDeferredObjectiveSettings: () => readAllObjectives(deps.homey.settings),
    readObjective: (deviceId) => readObjectiveForDeviceState(deps.homey.settings, deviceId),
    structuredLog: { info: vi.fn() },
    resolveModeName: (mode) => mode,
    getAllModes: () => new Set(['Home']),
    getCurrentOperatingMode: () => 'Home',
    handleOperatingModeChange: vi.fn().mockResolvedValue(undefined),
    getCurrentPriceLevel: vi.fn() as never,
    getPriceLevelChangesWithin: vi.fn() as never,
    recordPowerSample: vi.fn().mockResolvedValue(undefined),
    getHeadroom: vi.fn((): ObservedHeadroom => ({ kind: 'unmeasured' })),
    getSnapshot: vi.fn().mockResolvedValue([]),
    getDeviceDescriptors: vi.fn().mockResolvedValue([]),
    onSteppedLoadFlowCardUpdate: vi.fn(),
    getControllableDevices: () => ({}),
    confirmCarAssociation: vi.fn(),
    isWaitingForCarAssociation: vi.fn(() => false),
    getCarAssociationCarIds: vi.fn(() => []),
    readCarAssociationCandidates: vi.fn(() => ({ state: 'unavailable' as const })),
    readBatteryControl: () => 'drivable',
    listDeviceTargetModes: vi.fn(() => null),
    setDeviceModeTarget: vi.fn(() => ({ state: 'unavailable' as const })),
    readSmartTaskInProgress: vi.fn(() => 'unavailable' as const),
    normalizeTemperatureTarget: vi.fn((_deviceId: string, temperatureC: number) => temperatureC),
    refreshSnapshot: vi.fn().mockResolvedValue(undefined),
    getHomeyDevicesForFlow: vi.fn().mockResolvedValue([]),
    getHomeyDeviceForFlow: vi.fn().mockResolvedValue(undefined),
    reportFlowBackedCapability: vi.fn(() => stateChangedOutcome()),
    reportEvCarChargeLimit: vi.fn(),
    reportSteppedLoadActualStep: vi.fn((): ReportSteppedLoadActualStepResult => 'changed'),
    setExpectedOverride: vi.fn(() => false),
    storeFlowPriceData: vi.fn(),
    evaluateHeadroomForDevice: vi.fn<() => HeadroomForDeviceDecision>(),
    getCombinedHourlyPrices: vi.fn(() => []),
    getTimeZone: vi.fn(() => 'Europe/Oslo'),
    getNow: vi.fn(() => new Date('2026-03-11T10:00:00Z')),
    getStructuredLogger: vi.fn(
      (): ReturnType<FlowCardDeps['getStructuredLogger']> =>
        ({ info: structuredInfo, warn: structuredWarn, error: structuredError }) as unknown as ReturnType<FlowCardDeps['getStructuredLogger']>,
    ),
    upsertDeferredObjectiveForDevice: vi.fn(() => ({ persisted: true }) as const),
    clearDeferredObjectiveForDevice: vi.fn(),
    deferredObjectivePlanRevisionBus: createDeferredObjectivePlanRevisionBus(),
    deferredObjectiveEndedBus: createDeferredObjectiveEndedBus(),
    deferredObjectiveHoursRemainingBus: createDeferredObjectiveHoursRemainingBus(),
    deferredObjectiveHoursRemainingTracker: createDeferredObjectiveHoursRemainingTracker(),
    ...overrides,
  };
  return {
    deps,
    actionListeners,
    actionAutocompleteListeners,
    triggerListeners,
    triggerAutocompleteListeners,
    structuredInfo,
    structuredWarn,
    structuredError,
  };
};

describe('registerFlowCards', () => {
  it('sets EV charging phase by writing the target-power preset setting', async () => {
    const existing = {
      'ev-1': createEvTargetPowerConfig('ev_charger_3_phase'),
      'ev-2': createEvTargetPowerConfig('ev_charger_1_phase'),
    };
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: existing['ev-1'],
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: existing['ev-1'],
        },
      ]),
    });
    const settingsGet = vi.fn((key: string) => (key === DEVICE_TARGET_POWER_CONFIGS ? existing : undefined));
    const settingsSet = vi.fn();
    deps.homey.settings.get = settingsGet;
    deps.homey.settings.set = settingsSet;

    registerFlowCards(deps);

    await expect(actionListeners.set_ev_charging_phase({
      charger: { id: 'ev-1', name: 'Garage Charger' },
      phase: { id: 'ev_charger_1_phase', name: 'EV 1-phase' },
    })).resolves.toBe(true);

    expect(settingsSet).toHaveBeenCalledWith(DEVICE_TARGET_POWER_CONFIGS, {
      ...existing,
      'ev-1': createEvTargetPowerConfig('ev_charger_1_phase'),
    });
    expect(deps.structuredLog?.info).toHaveBeenCalledWith({
      event: 'ev_charging_phase_set_from_flow',
      sourceCardId: 'set_ev_charging_phase',
      deviceId: 'ev-1',
      deviceName: 'Garage Charger',
      preset: 'ev_charger_1_phase',
      phase: 'EV 1-phase',
    });
  });

  it('keeps runtime reachability out of the user config when Flow selects a phase', async () => {
    const base = createEvTargetPowerConfig('ev_charger_1_phase');
    const reachability = buildTargetPowerReachabilityState({
      config: base,
      maxReachedPowerW: 5_750,
      probeFailureCount: 1,
      nextProbeAtMs: 900_000,
    });
    const existing = { 'ev-1': { ...base, reachability } };
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([{
        id: 'ev-1',
        name: 'Garage Charger',
        targetPowerConfig: existing['ev-1'],
      }]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([{
        id: 'ev-1',
        name: 'Garage Charger',
        targetPowerConfig: existing['ev-1'],
      }]),
    });
    deps.homey.settings.get = vi.fn(() => existing);
    deps.homey.settings.set = vi.fn();

    registerFlowCards(deps);
    await actionListeners.set_ev_charging_phase({
      charger: { id: 'ev-1', name: 'Garage Charger' },
      phase: { id: 'ev_charger_1_phase', name: 'EV 1-phase' },
    });

    expect(deps.homey.settings.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_CONFIGS, {
      'ev-1': base,
    });
  });

  it('only autocompletes chargers that already use an EV phase preset', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: createEvTargetPowerConfig('ev_charger_3_phase'),
        },
        {
          id: 'ev-2',
          name: 'Disabled Charger',
          targetPowerConfig: { enabled: false, preset: 'ev_charger_1_phase' },
        },
        {
          id: 'ev-3',
          name: 'Continuous Charger',
          targetPowerConfig: { enabled: true, min: 0, max: 7000, step: 100 },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: createEvTargetPowerConfig('ev_charger_3_phase'),
        },
        {
          id: 'ev-2',
          name: 'Disabled Charger',
          targetPowerConfig: { enabled: false, preset: 'ev_charger_1_phase' },
        },
        {
          id: 'ev-3',
          name: 'Continuous Charger',
          targetPowerConfig: { enabled: true, min: 0, max: 7000, step: 100 },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionAutocompleteListeners.set_ev_charging_phase.charger('charger')).resolves.toEqual([
      { id: 'ev-1', name: 'Garage Charger' },
    ]);
  });

  it('rejects EV charging phase changes for devices not configured in settings first', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: { enabled: true, min: 0, max: 7000, step: 100 },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          targetPowerConfig: { enabled: true, min: 0, max: 7000, step: 100 },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.set_ev_charging_phase({
      charger: 'ev-1',
      phase: 'ev_charger_3_phase',
    })).rejects.toThrow('Configure EV phase control for this charger in settings first.');
  });

  it('normalizes non-Error failures from external price flow cards', async () => {
    const { deps, actionListeners, structuredError } = buildDeps({
      storeFlowPriceData: vi.fn(() => {
        throw 'boom';
      }),
    });

    registerFlowCards(deps);

    await expect(actionListeners.set_external_prices_today({ prices_json: '{}' })).rejects.toThrow('boom');
    expect(structuredError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'flow_prices_store_failed',
      priceKind: 'today',
      error: 'boom',
    }));
  });

  it('refuses to save a budget exemption over a stored map it cannot read', async () => {
    // A listed key that reads back as something other than a boolean map is a
    // failed read, not an empty map: saving `{ 'dev-1': true }` over it would
    // erase every other device's exemption.
    const settingsGet = vi.fn((key: string) => {
      if (key === 'budget_exempt_devices') return [true];
      return undefined;
    });
    const settingsSet = vi.fn();
    const { deps, actionListeners, structuredInfo, structuredWarn } = buildDeps({
      homey: {
        flow: {
          getActionCard: (cardId: string) => ({
            registerRunListener: (listener: (args: unknown, state?: unknown) => Promise<unknown>) => {
              actionListeners[cardId] = (args) => listener(args);
            },
            registerArgumentAutocompleteListener: vi.fn(),
            trigger: vi.fn(),
          }),
          getConditionCard: (_cardId: string) => ({
            registerRunListener: vi.fn(),
            registerArgumentAutocompleteListener: vi.fn(),
            trigger: vi.fn(),
          }),
          getTriggerCard: (_cardId: string) => ({
            registerRunListener: vi.fn(),
            registerArgumentAutocompleteListener: vi.fn(),
            trigger: vi.fn(),
          }),
        },
        settings: { get: settingsGet, set: settingsSet },
      } as unknown as FlowCardDeps['homey'],
      getSnapshot: vi.fn().mockResolvedValue([{ id: 'dev-1', name: 'Heater' }]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([{ id: 'dev-1', name: 'Heater' }]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.add_budget_exemption({ device: 'dev-1' }))
      .rejects.toThrow('PELS could not save the budget exemption. Try again shortly.');

    expect(settingsSet).not.toHaveBeenCalled();
    expect(structuredWarn).toHaveBeenCalledWith({
      event: 'device_setting_toggle_failed',
      setting: 'budget_exemption',
      reasonCode: 'setting_unreadable',
      enabled: true,
      deviceId: 'dev-1',
      deviceName: 'Heater',
    });
    expect(structuredInfo).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'device_setting_toggled' }));
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
  });

  // `powerCapable: false` means this read has no positive support evidence, so
  // the enable card refuses while the status is unresolved. The planner also
  // requires a real reading before granting command authority. The card refuses a
  // device PELS does not track at all, whose eligibility cannot be resolved.
  // The disable card does neither, because taking control away must never
  // depend on a successful lookup.
  //
  // Built on the shared `buildDeps` double, whose action listeners and
  // `settings` spies are the ones every other case here asserts on.
  //
  // The store lists other keys but not `controllable_devices`: a map never
  // written, which the write starts from empty.
  const buildCapacityControlDeps = (descriptors: ReadonlyArray<Record<string, unknown>>) => {
    const built = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue(descriptors),
      getDeviceDescriptors: vi.fn().mockResolvedValue(descriptors),
    });
    vi.mocked(built.deps.homey.settings.getKeys).mockReturnValue(['capacity_limit_kw']);
    return built;
  };
  const unlimitableThermostat = { id: 'dev-1', name: 'Bad termostat', powerCapable: false };

  it('refuses to enable capacity control for a device PELS cannot limit', async () => {
    const { deps, actionListeners, structuredInfo } = buildCapacityControlDeps([unlimitableThermostat]);

    registerFlowCards(deps);

    await expect(actionListeners.enable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);

    expect(deps.homey.settings.set).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'device_setting_toggle_skipped',
      setting: 'capacity_control',
      reasonCode: 'device_not_eligible',
      deviceId: 'dev-1',
      deviceName: 'Bad termostat',
    }));
  });

  it('refuses to enable capacity control for a device PELS does not track', async () => {
    // The Flow list is the runtime snapshot, so a device outside the managed
    // filter is absent. A grant written blind would bring an unsupported device
    // back already controllable.
    const { deps, actionListeners, structuredInfo } = buildCapacityControlDeps([]);

    registerFlowCards(deps);

    await expect(actionListeners.enable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);

    expect(deps.homey.settings.set).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'device_setting_toggle_skipped',
      setting: 'capacity_control',
      reasonCode: 'device_not_tracked',
      deviceId: 'dev-1',
      deviceName: null,
    }));
  });

  it('still lets a Flow disable capacity control for a device PELS cannot limit', async () => {
    const { deps, actionListeners } = buildCapacityControlDeps([unlimitableThermostat]);

    registerFlowCards(deps);

    await expect(actionListeners.disable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);

    expect(deps.homey.settings.set).toHaveBeenCalledWith('controllable_devices', { 'dev-1': false });
  });

  it('still lets a Flow disable capacity control for a device PELS does not track', async () => {
    // A booking Flow hands a device back by disabling control. If that write
    // waited on a successful lookup, PELS would keep controlling the device.
    const { deps, actionListeners } = buildCapacityControlDeps([]);

    registerFlowCards(deps);

    await expect(actionListeners.disable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);

    expect(deps.homey.settings.set).toHaveBeenCalledWith('controllable_devices', { 'dev-1': false });
  });

  it('enables capacity control when the descriptor carries no verdict', async () => {
    // An absent flag is not a verdict: a descriptor without the field must not
    // be refused.
    const { deps, actionListeners } = buildCapacityControlDeps([{ id: 'dev-1', name: 'Heater' }]);

    registerFlowCards(deps);

    await expect(actionListeners.enable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);

    expect(deps.homey.settings.set).toHaveBeenCalledWith('controllable_devices', { 'dev-1': true });
  });

  it('does not save capacity control again when the device already has that value', async () => {
    // A Flow that turns control on every 20 minutes must not save the whole
    // map, and rerun its settings handler, each time.
    const { deps, actionListeners, structuredInfo } = buildCapacityControlDeps([{ id: 'dev-1', name: 'Heater' }]);
    vi.mocked(deps.homey.settings.getKeys).mockReturnValue(['controllable_devices']);
    vi.mocked(deps.homey.settings.get).mockImplementation((key: string) => (
      key === 'controllable_devices' ? { 'dev-1': true, 'dev-2': false } : null
    ));

    registerFlowCards(deps);

    await expect(actionListeners.enable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);
    expect(deps.homey.settings.set).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'device_setting_toggled', setting: 'capacity_control', outcome: 'unchanged', enabled: true,
    }));

    await expect(actionListeners.disable_device_capacity_control({ device: 'dev-1' })).resolves.toBe(true);
    expect(deps.homey.settings.set).toHaveBeenCalledExactlyOnceWith(
      'controllable_devices', { 'dev-1': false, 'dev-2': false },
    );
  });

  describe('headroom conditions', () => {
    const decision: HeadroomForDeviceDecision = {
      allowed: true,
      cooldownSource: null,
      cooldownRemainingSec: null,
      observedKw: 1.25,
      calculatedHeadroomForDeviceKw: null,
      penaltyLevel: 0,
      requiredKwWithPenalty: 1,
      clearRemainingSec: null,
      dropFromKw: null,
      dropToKw: null,
    };

    it.each<[ObservedHeadroom, boolean]>([
      [{ kind: 'unmeasured' }, false],
      [{ kind: 'unlimited', totalKw: 3 }, true],
      [{ kind: 'measured', totalKw: 3.5, limitKw: 5, headroomKw: 1.5 }, true],
      [{ kind: 'measured', totalKw: 3.6, limitKw: 5, headroomKw: 1.4 }, false],
    ])('has_capacity_for answers %o with %s for 1.5 kW', async (headroom, expected) => {
      const { deps, actionListeners } = buildDeps({ getHeadroom: () => headroom });

      registerFlowCards(deps);

      await expect(actionListeners.has_capacity_for({ required_kw: 1.5 })).resolves.toBe(expected);
    });

    it('has_headroom_for_device refuses an unmeasured meter without asking the planner', async () => {
      const evaluateHeadroomForDevice = vi.fn(() => decision);
      const { deps, actionListeners } = buildDeps({
        getHeadroom: () => ({ kind: 'unmeasured' }),
        getSnapshot: vi.fn().mockResolvedValue([nativeSteppedSnapshot()]),
        evaluateHeadroomForDevice,
      });

      registerFlowCards(deps);

      await expect(actionListeners.has_headroom_for_device({ device: { id: 'dev-1' }, required_kw: 1 }))
        .resolves.toBe(false);
      expect(evaluateHeadroomForDevice).not.toHaveBeenCalled();
    });

    it.each<[ObservedHeadroom]>([
      [{ kind: 'unlimited', totalKw: 3 }],
      [{ kind: 'measured', totalKw: 4.6, limitKw: 5, headroomKw: 0.4 }],
    ])('has_headroom_for_device hands %o to the planner unchanged', async (headroom) => {
      const evaluateHeadroomForDevice = vi.fn(() => decision);
      const { deps, actionListeners } = buildDeps({
        getHeadroom: () => headroom,
        getSnapshot: vi.fn().mockResolvedValue([nativeSteppedSnapshot()]),
        evaluateHeadroomForDevice,
      });

      registerFlowCards(deps);

      await expect(actionListeners.has_headroom_for_device({ device: { id: 'dev-1' }, required_kw: 1 }))
        .resolves.toBe(true);
      expect(evaluateHeadroomForDevice).toHaveBeenCalledWith(expect.objectContaining({ headroom, requiredKw: 1 }));
    });

    it.each<[ObservedHeadroom, number | null, number]>([
      [{ kind: 'unlimited', totalKw: 3 }, null, 3],
      [{ kind: 'measured', totalKw: 4.6, limitKw: 5, headroomKw: 0.4 }, 5, 4.6],
    ])('has_headroom_for_device logs the reading it decided on (%o)', async (headroom, powerLimitKw, currentPowerKw) => {
      // The limit and the total come off the one headroom read, so the line
      // cannot pair the decision with a later reading.
      const flowDebug = captureDebugTopic('settings');
      const getHeadroom = vi.fn(() => headroom);
      const { deps, actionListeners } = buildDeps({
        getHeadroom,
        getSnapshot: vi.fn().mockResolvedValue([nativeSteppedSnapshot()]),
        evaluateHeadroomForDevice: vi.fn(() => decision),
      });

      registerFlowCards(deps);

      await actionListeners.has_headroom_for_device({ device: { id: 'dev-1' }, required_kw: 1 });
      expect(getHeadroom).toHaveBeenCalledTimes(1);
      expect(flowDebug.events()).toContainEqual(expect.objectContaining({
        event: 'headroom_for_device_checked',
        powerLimitKw,
        currentPowerKw,
      }));
    });
  });

  it('keeps EV SoC card registration when generic flow-backed cards are unavailable', () => {
    const { deps, actionListeners, triggerListeners } = buildDeps({
      areFlowBackedCardsAvailable: () => false,
    });

    registerFlowCards(deps);

    expect(actionListeners.report_flow_backed_device_onoff).toBeUndefined();
    expect(actionListeners.report_flow_backed_device_evcharger_charging).toBeUndefined();
    expect(actionListeners.report_evcharger_battery_level).toEqual(expect.any(Function));
    expect(actionListeners.report_evcharger_car_charge_limit).toEqual(expect.any(Function));
    expect(triggerListeners.flow_backed_device_turn_on_requested).toBeUndefined();
    expect(triggerListeners.flow_backed_device_refresh_requested).toBeUndefined();
    expect(actionListeners.report_stepped_load_actual_step).toEqual(expect.any(Function));
  });

  it('lists EV target-power devices in desired stepped-load autocomplete', async () => {
    const { deps, triggerAutocompleteListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        nativeSteppedSnapshot({
          id: 'ev-1',
          expectedPowerKw: 1,
          name: 'My Easee Charger',
          deviceClass: 'evcharger',
          isEvCharger: true,
          deviceType: 'onoff',
          binaryCapabilityId: 'evcharger_charging',
          capabilities: ['measure_power', 'evcharger_charging', 'target_power'],
          controlAdapter: undefined,
          suggestedSteppedLoadProfile: undefined,
          targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '6a', planningPowerW: 4140 },
              { id: '16a', planningPowerW: 11040 },
            ],
          },
        }),
        {
          id: 'binary-1',
          expectedPowerKw: 1,
          name: 'Binary Charger',
          targets: [],
          binaryControl: { on: false },
          controlModel: 'binary_power',
        },
      ] as TargetDeviceSnapshot[]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        nativeSteppedSnapshot({
          id: 'ev-1',
          expectedPowerKw: 1,
          name: 'My Easee Charger',
          deviceClass: 'evcharger',
          isEvCharger: true,
          deviceType: 'onoff',
          binaryCapabilityId: 'evcharger_charging',
          capabilities: ['measure_power', 'evcharger_charging', 'target_power'],
          controlAdapter: undefined,
          suggestedSteppedLoadProfile: undefined,
          targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '6a', planningPowerW: 4140 },
              { id: '16a', planningPowerW: 11040 },
            ],
          },
        }),
        {
          id: 'binary-1',
          expectedPowerKw: 1,
          name: 'Binary Charger',
          targets: [],
          binaryControl: { on: false },
          controlModel: 'binary_power',
        },
      ] as TargetDeviceSnapshot[]),
    });

    registerFlowCards(deps);

    await expect(
      triggerAutocompleteListeners.desired_stepped_load_changed.device('easee'),
    ).resolves.toEqual([
      { id: 'ev-1', name: 'My Easee Charger' },
    ]);
  });

  it('offers a pending ladder in the Flow pickers without accepting level feedback', async () => {
    const { deps, actionListeners, triggerAutocompleteListeners, actionAutocompleteListeners } = buildDeps({
      getDeviceDescriptors: vi.fn().mockResolvedValue([{
        id: 'heater',
        name: 'Heater',
        pendingSteppedLoad: {
          reason: 'missing_trigger',
          profile: { steps: [{ id: 'low', planningPowerW: 200 }] },
        },
      }]),
    });
    registerFlowCards(deps);

    await expect(triggerAutocompleteListeners.desired_stepped_load_changed.device(''))
      .resolves.toEqual([{ id: 'heater', name: 'Heater' }]);
    await expect(actionAutocompleteListeners.report_stepped_load_actual_step.step('', { device: 'heater' }))
      .resolves.toEqual([{ id: 'low', name: 'low (200 W)' }]);
    await expect(actionListeners.report_stepped_load_actual_step({ device: 'heater', step: 'low' })).resolves.toBe(true);
    await expect(actionListeners.report_stepped_load_power({ device: 'heater', power_w: 200 })).resolves.toBe(true);
    expect(deps.reportSteppedLoadActualStep).not.toHaveBeenCalled();
  });

  it('reports stepped-load actual step and requests a snapshot refresh', async () => {
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('dev-1', 'max');
    expect(deps.refreshSnapshot).toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_received',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      reportedStepId: 'max',
    }));
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      deviceName: 'Tank',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      resolvedStepId: 'max',
      outcome: 'accepted',
    }));
  });

  it('emits a clamp-deviation warn when a stepped load reports below its commanded step', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'low',
    })).resolves.toBe(true);

    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_clamp_detected',
      deviceId: 'dev-1',
      deviceName: 'Wallbox',
      commandedStepId: 'max',
      reportedStepId: 'low',
      expectedW: 3000,
      reportedW: 1250,
      deltaW: 1750,
      reasonCode: 'stepped_load_clamp',
    }));
  });

  it('does not emit a clamp warn for a within-margin shortfall', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'near-max', planningPowerW: 2950 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'near-max', planningPowerW: 2950 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    // 2950 W is 50 W below the commanded 3000 W step — within the ceiling margin.
    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'near-max',
    })).resolves.toBe(true);

    const clampWarns = structuredWarn.mock.calls.filter(([payload]) => (
      (payload as { event?: string })?.event === 'stepped_load_report_clamp_detected'
    ));
    expect(clampWarns).toHaveLength(0);
  });

  it('does not emit a clamp warn while a step command is still pending', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          stepCommandPending: true,
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          stepCommandPending: true,
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'low',
    })).resolves.toBe(true);

    const clampWarns = structuredWarn.mock.calls.filter(([payload]) => (
      (payload as { event?: string })?.event === 'stepped_load_report_clamp_detected'
    ));
    expect(clampWarns).toHaveLength(0);
  });

  it('does not emit a clamp warn when the report matches the commanded step', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Wallbox',
          controlModel: 'stepped_load',
          desiredStepId: 'max',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).resolves.toBe(true);

    const clampWarns = structuredWarn.mock.calls.filter(([payload]) => (
      (payload as { event?: string })?.event === 'stepped_load_report_clamp_detected'
    ));
    expect(clampWarns).toHaveLength(0);
  });

  it('reports EV charger battery level', async () => {
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn()
        .mockResolvedValueOnce([
          { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
        ])
        .mockResolvedValueOnce([
          {
            id: 'ev-1',
            expectedPowerKw: 1,
            name: 'Zaptec Go',
            deviceClass: 'evcharger',
            isEvCharger: true,
            binaryControl: { on: false },
            targets: [],
            stateOfCharge: stateOfChargeFixture({ percent: 42, observedAtMs: Date.parse('2026-03-11T10:00:00Z') }),
          },
        ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 42,
    })).resolves.toBe(true);

    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('ev-1', 'measure_battery', 42);
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'ev_soc_reported',
      chargerDeviceId: 'ev-1',
      chargerName: 'Zaptec Go',
      percent: 42,
      batteryLevel: { kind: 'known', percent: 42, observedAtMs: Date.parse('2026-03-11T10:00:00Z'), carId: null },
    }));
  });

  it('keeps EV SoC reports available when generic flow-backed cards are unavailable', async () => {
    const { deps, actionListeners } = buildDeps({
      areFlowBackedCardsAvailable: () => false,
      getSnapshot: vi.fn()
        .mockResolvedValueOnce([
          { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
        ])
        .mockResolvedValueOnce([
          {
            id: 'ev-1',
            expectedPowerKw: 1,
            name: 'Zaptec Go',
            deviceClass: 'evcharger',
            isEvCharger: true,
            binaryControl: { on: false },
            targets: [],
            stateOfCharge: stateOfChargeFixture({ percent: 42, observedAtMs: Date.parse('2026-03-11T10:00:00Z') }),
          },
        ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 42,
    })).resolves.toBe(true);

    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('ev-1', 'measure_battery', 42);
  });

  it('records an EV charger battery report without refreshing the snapshot', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn()
        .mockResolvedValueOnce([
          { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
        ])
        .mockResolvedValueOnce([
          {
            id: 'ev-1',
            expectedPowerKw: 1,
            name: 'Zaptec Go',
            deviceClass: 'evcharger',
            isEvCharger: true,
            binaryControl: { on: false },
            targets: [],
            stateOfCharge: stateOfChargeFixture({ percent: 39, observedAtMs: Date.parse('2026-03-11T10:00:00Z') }),
          },
        ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 39,
    })).resolves.toBe(true);

    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('ev-1', 'measure_battery', 39);
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
  });

  it('reports a car charge limit for an EV charger without refreshing the snapshot', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        { id: 'ev-1', name: 'EV charger', isEvCharger: true },
        { id: 'heater', name: 'Heater', isEvCharger: false },
      ]),
    });
    registerFlowCards(deps);
    const report = actionListeners.report_evcharger_car_charge_limit;

    await expect(report({ device: { id: 'ev-1' }, charge_limit_percent: '80.5' })).resolves.toBe(true);
    await expect(report({ device: { id: 'heater' }, charge_limit_percent: 80 })).rejects.toThrow('not an EV charger');
    expect(deps.reportEvCarChargeLimit).toHaveBeenCalledExactlyOnceWith('ev-1', 80.5);
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
  });

  it.each([null, false, '', 'invalid', Infinity, -1, 101])('rejects car charge limit %s', async (percent) => {
    const { deps, actionListeners } = buildDeps({});
    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_car_charge_limit({
      device: 'ev-1', charge_limit_percent: percent,
    })).rejects.toThrow('Car charge limit must be a number between 0 and 100.');
    expect(deps.reportEvCarChargeLimit).not.toHaveBeenCalled();
  });

  it('rejects EV charger battery reports outside 0-100 or non-numeric input', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: -1,
    })).rejects.toThrow('Battery level must be between 0 and 100.');
    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 101,
    })).rejects.toThrow('Battery level must be between 0 and 100.');
    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 'abc',
    })).rejects.toThrow('Battery level must be a number between 0 and 100.');
  });

  it('accepts EV charger battery reports when the post-report snapshot lookup fails', async () => {
    const flowDebug = captureDebugTopic('settings');
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn()
        .mockResolvedValueOnce([
          { id: 'ev-1', name: 'Zaptec Go', deviceClass: 'evcharger', isEvCharger: true, binaryControl: { on: false }, targets: [], expectedPowerKw: 1 },
        ])
        .mockRejectedValueOnce(new Error('snapshot unavailable')),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_evcharger_battery_level({
      device: 'ev-1',
      battery_percent: 42,
    })).resolves.toBe(true);

    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'ev_soc_reported',
      chargerDeviceId: 'ev-1',
      chargerName: 'Zaptec Go',
      percent: 42,
      // The post-report lookup failed, so there is no snapshot to resolve a level
      // from. The event carries `null` rather than claiming the charger has no
      // level — the report itself may have succeeded.
      batteryLevel: null,
    }));
    expect(flowDebug.events()).toContainEqual(expect.objectContaining({
      event: 'ev_charger_snapshot_reload_failed',
      deviceId: 'ev-1',
    }));
  });

  it('accepts a stepped-load actual step report when snapshot lookup fails', async () => {
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockRejectedValue(new Error('snapshot unavailable')),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('dev-1', 'max');
    expect(deps.refreshSnapshot).toHaveBeenCalledExactlyOnceWith({ targeted: true, reportedDeviceIds: ['dev-1'] });
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      deviceName: 'dev-1',
      resolvedStepId: 'max',
      outcome: 'accepted',
    }));
  });

  it('does not log accepted when the post-report snapshot refresh fails', async () => {
    const { deps, actionListeners, structuredInfo, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      refreshSnapshot: vi.fn().mockRejectedValue(new Error('refresh failed')),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).rejects.toThrow('refresh failed');

    const acceptedEvents = structuredInfo.mock.calls.filter(([payload]) => (
      payload
      && typeof payload === 'object'
      && (payload as { event?: string; outcome?: string }).event === 'stepped_load_report_resolved'
      && (payload as { outcome?: string }).outcome === 'accepted'
    ));
    expect(acceptedEvents).toHaveLength(0);
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      reportedStepId: 'max',
      reasonCode: 'unexpected_error',
      errorMessage: 'refresh failed',
    }));
  });

  it('treats an echoed stepped-load step report as a successful no-op', async () => {
    const { deps, actionListeners } = buildDeps({
      reportSteppedLoadActualStep: vi.fn((): ReportSteppedLoadActualStepResult => 'unchanged'),
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('dev-1', 'max');
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
  });

  it('does not let actual-step flow reports interfere with native stepped-load wiring', async () => {
    const nativeSnapshot = nativeSteppedSnapshot();
    const reportSteppedLoadActualStep = vi.fn();
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([nativeSnapshot]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([nativeSnapshot]),
      reportSteppedLoadActualStep,
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).resolves.toBe(true);

    expect(reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      deviceName: 'Connected 300',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      resolvedStepId: 'max',
      outcome: 'unchanged',
      reasonCode: 'native_wiring_enabled',
    }));
  });

  it('accepts missing actual-step flow reports as native stepped-load no-ops', async () => {
    const nativeSnapshot = nativeSteppedSnapshot();
    const reportSteppedLoadActualStep = vi.fn();
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([nativeSnapshot]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([nativeSnapshot]),
      reportSteppedLoadActualStep,
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
    })).resolves.toBe(true);

    expect(reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      deviceName: 'Connected 300',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      resolvedStepId: null,
      outcome: 'unchanged',
      reasonCode: 'native_wiring_enabled',
    }));
  });

  it('logs one terminal rejection event when the service rejects the reported step', async () => {
    const { deps, actionListeners, structuredInfo, structuredWarn } = buildDeps({
      reportSteppedLoadActualStep: vi.fn((): ReportSteppedLoadActualStepResult => 'invalid'),
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_actual_step({
      device: 'dev-1',
      step: 'max',
    })).rejects.toThrow('Device is not configured as a stepped load, or the reported step is invalid.');

    const resolvedEvents = structuredInfo.mock.calls.filter(([payload]) => (
      payload && typeof payload === 'object' && (payload as { event?: string }).event === 'stepped_load_report_resolved'
    ));
    expect(resolvedEvents).toHaveLength(0);
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_actual_step',
      deviceId: 'dev-1',
      reportedStepId: 'max',
      reasonCode: 'invalid_step',
      errorMessage: 'Device is not configured as a stepped load, or the reported step is invalid.',
    }));
  });

  it('does not let power flow reports interfere with native stepped-load wiring', async () => {
    const nativeSnapshot = nativeSteppedSnapshot();
    const reportSteppedLoadActualStep = vi.fn();
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([nativeSnapshot]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([nativeSnapshot]),
      reportSteppedLoadActualStep,
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '3000 W',
    })).resolves.toBe(true);

    expect(reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_received',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '3000 W',
    }));
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      deviceName: 'Connected 300',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      resolvedStepId: null,
      parsedPowerW: null,
      outcome: 'unchanged',
      reasonCode: 'native_wiring_enabled',
    }));
  });

  it('accepts unmapped power flow reports as native stepped-load no-ops', async () => {
    const nativeSnapshot = nativeSteppedSnapshot();
    const reportSteppedLoadActualStep = vi.fn();
    const { deps, actionListeners, structuredInfo, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([nativeSnapshot]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([nativeSnapshot]),
      reportSteppedLoadActualStep,
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '2500 W',
    })).resolves.toBe(true);

    expect(reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredWarn).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      deviceName: 'Connected 300',
      capabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
      resolvedStepId: null,
      parsedPowerW: null,
      outcome: 'unchanged',
      reasonCode: 'native_wiring_enabled',
    }));
  });

  it('maps stepped-load power text to a configured step and strips a trailing W', async () => {
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '1750 W',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('dev-1', 'low', 1750);
    expect(deps.refreshSnapshot).toHaveBeenCalledExactlyOnceWith({ targeted: true, reportedDeviceIds: ['dev-1'] });
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_received',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '1750 W',
    }));
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      deviceName: 'Tank',
      resolvedStepId: 'low',
      parsedPowerW: 1750,
      outcome: 'accepted',
    }));
  });

  it('maps EV charger amp reports to matching stepped-load power for 3-phase target-power presets', async () => {
    const { deps, actionListeners, structuredInfo } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '6a', planningPowerW: 4140 },
              { id: '10a', planningPowerW: 6900 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '6a', planningPowerW: 4140 },
              { id: '10a', planningPowerW: 6900 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'ev-1',
      power_w: '6 A',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('ev-1', '6a', 4140);
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_resolved',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'ev-1',
      deviceName: 'Garage Charger',
      resolvedStepId: '6a',
      parsedPowerW: 4140,
      outcome: 'accepted',
    }));
  });

  it('maps compact EV charger amp reports for 1-phase target-power presets', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: { enabled: true, preset: 'ev_charger_1_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '10a', planningPowerW: 2300 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: { enabled: true, preset: 'ev_charger_1_phase' },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '10a', planningPowerW: 2300 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'ev-1',
      power_w: '10a',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('ev-1', '10a', 2300);
  });

  it('accepts an exact EV ceiling between configured candidate rungs', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: {
            enabled: true,
            preset: 'ev_charger_1_phase',
            max: 7360,
          },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '24a', planningPowerW: 5520 },
              { id: '28a', planningPowerW: 6440 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'ev-1',
          name: 'Garage Charger',
          controlModel: 'stepped_load',
          targetPowerConfig: {
            enabled: true,
            preset: 'ev_charger_1_phase',
            max: 7360,
          },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: '24a', planningPowerW: 5520 },
              { id: '28a', planningPowerW: 6440 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'ev-1',
      power_w: '25 A',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenCalledWith('ev-1', '25a', 5750);
  });

  it('rejects amp reports for stepped-load devices without an EV target-power preset', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '6 A',
    })).rejects.toThrow('Amp reports are only supported for EV charger target-power presets.');

    expect(deps.reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '6 A',
      reasonCode: 'invalid_power_input',
      errorMessage: 'Amp reports are only supported for EV charger target-power presets.',
    }));
  });

  it('maps nearby lower power reports to the nearest configured upward step within margin', async () => {
    const { deps, actionListeners } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'medium', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'medium', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '1193 W',
    })).resolves.toBe(true);
    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '1671 W',
    })).resolves.toBe(true);
    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '2865 W',
    })).resolves.toBe(true);

    expect(deps.reportSteppedLoadActualStep).toHaveBeenNthCalledWith(1, 'dev-1', 'low', 1193);
    expect(deps.reportSteppedLoadActualStep).toHaveBeenNthCalledWith(2, 'dev-1', 'medium', 1671);
    expect(deps.reportSteppedLoadActualStep).toHaveBeenNthCalledWith(3, 'dev-1', 'max', 2865);
  });

  it('logs an explicit rejection when no configured step matches the reported power', async () => {
    const { deps, actionListeners, structuredInfo, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1750 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '3000 W',
    })).rejects.toThrow(
      "No configured stepped-load step matches 3000 W. No upward step exists; highest configured step is 'low' at 1750 W.",
    );

    expect(deps.reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(structuredInfo).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_received',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '3000 W',
    }));
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '3000 W',
      reasonCode: 'no_matching_step',
      errorMessage: "No configured stepped-load step matches 3000 W. No upward step exists; highest configured step is 'low' at 1750 W.",
    }));
  });

  it('rejects 0 W power reports when no configured off step exists', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'low', planningPowerW: 1250 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '0 W',
    })).rejects.toThrow(
      "No configured stepped-load step matches 0 W. Closest upward step is 'low' at 1250 W, "
      + 'with an allowed margin of 62.5 W below the step; this report is 1250 W below.',
    );

    expect(deps.reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '0 W',
      reasonCode: 'no_matching_step',
    }));
  });

  it('rejects upward step matches outside the allowed margin and includes the closest upward step', async () => {
    const { deps, actionListeners, structuredWarn } = buildDeps({
      getSnapshot: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'medium', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
      getDeviceDescriptors: vi.fn().mockResolvedValue([
        {
          id: 'dev-1',
          name: 'Tank',
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 1250 },
              { id: 'medium', planningPowerW: 1750 },
              { id: 'max', planningPowerW: 3000 },
            ],
          },
        },
      ]),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_stepped_load_power({
      device: 'dev-1',
      power_w: '1662 W',
    })).rejects.toThrow(
      "No configured stepped-load step matches 1662 W. Closest upward step is 'medium' at 1750 W, "
      + 'with an allowed margin of 87.5 W below the step; this report is 88 W below.',
    );

    expect(deps.reportSteppedLoadActualStep).not.toHaveBeenCalled();
    expect(structuredWarn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'stepped_load_report_rejected',
      sourceCardId: 'report_stepped_load_power',
      deviceId: 'dev-1',
      rawPowerInput: '1662 W',
      reasonCode: 'no_matching_step',
      errorMessage: "No configured stepped-load step matches 1662 W. Closest upward step is 'medium' at 1750 W, "
        + 'with an allowed margin of 87.5 W below the step; this report is 88 W below.',
    }));
  });

  it('does not refresh snapshot when a flow-backed report is unchanged', async () => {
    const { deps, actionListeners } = buildDeps({
      reportFlowBackedCapability: vi.fn(() => stateChangedOutcome({
        kind: 'noop',
        valueChanged: false,
        freshnessAdvanced: false,
      })),
      getHomeyDeviceForFlow: vi.fn().mockResolvedValue(projectFlowInventoryDevice(
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Relay', class: 'socket', capabilities: ['onoff'] },
      )),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_flow_backed_device_onoff({
      device: 'dev-1',
      state: 'on',
    })).resolves.toBe(true);

    expect(deps.getHomeyDevicesForFlow).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(deps.structuredLog?.info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'flow_backed_capability_report_native_overlap',
      sourceCardId: 'report_flow_backed_device_onoff',
      deviceId: 'dev-1',
      deviceName: 'Relay',
      capabilityId: 'onoff',
      value: true,
      reportKind: 'noop',
      valueChanged: false,
      freshnessAdvanced: false,
      nativeCapabilityPresent: true,
    }));
  });

  it('parses EV car connection autocomplete values as boolean flow reports', async () => {
    const { deps, actionListeners } = buildDeps({
      getHomeyDeviceForFlow: vi.fn().mockResolvedValue(projectFlowInventoryDevice(
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Wallbox', class: 'evcharger', capabilities: ['evcharger_charging', 'alarm_generic.car_connected'] },
      )),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_flow_backed_device_evcharger_car_connected({
      device: 'dev-1',
      state: { id: 'connected', name: 'Connected' },
    })).resolves.toBe(true);

    expect(deps.getHomeyDevicesForFlow).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('dev-1', 'alarm_generic.car_connected', true);
    expect(deps.structuredLog?.info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'flow_backed_capability_reported',
      sourceCardId: 'report_flow_backed_device_evcharger_car_connected',
      deviceId: 'dev-1',
      deviceName: 'Wallbox',
      capabilityId: 'alarm_generic.car_connected',
      value: true,
      nativeCapabilityPresent: false,
    }));
  });

  it('parses EV resumable autocomplete values as boolean flow reports', async () => {
    const { deps, actionListeners } = buildDeps({
      getHomeyDeviceForFlow: vi.fn().mockResolvedValue(projectFlowInventoryDevice(
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Wallbox', class: 'evcharger', capabilities: ['evcharger_charging'] },
      )),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_flow_backed_device_evcharger_resumable({
      device: 'dev-1',
      state: { id: 'yes', name: 'Yes' },
    })).resolves.toBe(true);

    expect(deps.getHomeyDevicesForFlow).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(deps.reportFlowBackedCapability).toHaveBeenCalledWith('dev-1', 'pels_evcharger_resumable', true);
    expect(deps.structuredLog?.info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'flow_backed_capability_reported',
      sourceCardId: 'report_flow_backed_device_evcharger_resumable',
      deviceId: 'dev-1',
      deviceName: 'Wallbox',
      capabilityId: 'pels_evcharger_resumable',
      value: true,
      nativeCapabilityPresent: false,
    }));
  });

  it('uses the Homey inventory for flow-backed device autocomplete', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Garage Charger', zoneName: 'Garage', class: 'evcharger', capabilities: ['evcharger_charging'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Attic Relay', class: 'socket', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_evcharger_charging.device('garage');
    expect(options).toEqual([{ id: 'dev-2', name: 'Garage Charger' }]);
  });

  it('disambiguates duplicate flow-backed device names with zone labels', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Wallbox', zone: 'Garage', class: 'socket', capabilities: ['onoff'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Wallbox', zone: 'Driveway', class: 'socket', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_onoff.device('wallbox');
    expect(options).toEqual([
      { id: 'dev-2', name: 'Wallbox (Driveway)' },
      { id: 'dev-1', name: 'Wallbox (Garage)' },
    ]);
  });

  it('uses human-friendly EV car connection autocomplete labels', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps();

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_evcharger_car_connected.state('dis');
    expect(options).toEqual([
      { id: 'disconnected', name: 'Disconnected' },
    ]);
  });

  it('uses yes/no EV resumable autocomplete labels', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps();

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_evcharger_resumable.state('n');
    expect(options).toEqual([
      { id: 'no', name: 'No' },
    ]);
  });

  it('limits EV flow-backed device autocomplete to evcharger devices only', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'ev-1', name: 'Wallbox', class: 'evcharger', capabilities: ['evcharger_charging'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'socket-1', name: 'Wallbox', class: 'socket', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_evcharger_car_connected.device('wallbox');
    expect(options).toEqual([{ id: 'ev-1', name: 'Wallbox' }]);
  });

  it('limits EV resumable autocomplete to evcharger devices only', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'ev-1', name: 'Wallbox', class: 'evcharger', capabilities: ['evcharger_charging'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'socket-1', name: 'Wallbox', class: 'socket', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_evcharger_resumable.device('wallbox');
    expect(options).toEqual([{ id: 'ev-1', name: 'Wallbox' }]);
  });

  it('limits flow-backed on/off request autocomplete to devices still missing native onoff', async () => {
    const { deps, triggerAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Relay', class: 'socket', capabilities: [] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Native Relay', class: 'socket', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await triggerAutocompleteListeners.flow_backed_device_turn_on_requested.device('relay');
    expect(options).toEqual([{ id: 'dev-1', name: 'Relay' }]);
  });

  it('limits EV charging request autocomplete to EV chargers still missing native evcharger_charging', async () => {
    const { deps, triggerAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'ev-1', name: 'Wallbox', class: 'evcharger', capabilities: [] },
        { ...HOMEY_DEVICE_FIELDS, id: 'ev-2', name: 'Native Wallbox', class: 'evcharger', capabilities: ['evcharger_charging'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'socket-1', name: 'Socket', class: 'socket', capabilities: [] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await triggerAutocompleteListeners.flow_backed_device_start_charging_requested.device('wallbox');
    expect(options).toEqual([{ id: 'ev-1', name: 'Wallbox' }]);
  });

  it('matches flow-backed request triggers by device id only', async () => {
    const { deps, triggerListeners } = buildDeps();

    registerFlowCards(deps);

    await expect(triggerListeners.flow_backed_device_turn_on_requested(
      { device: 'dev-1' },
      { deviceId: 'dev-1' },
    )).resolves.toBe(true);
    await expect(triggerListeners.flow_backed_device_turn_off_requested(
      { device: 'dev-1' },
      { deviceId: 'dev-2' },
    )).resolves.toBe(false);
    await expect(triggerListeners.flow_backed_device_start_charging_requested(
      { device: 'ev-1' },
      { deviceId: 'ev-1' },
    )).resolves.toBe(true);
    await expect(triggerListeners.flow_backed_device_stop_charging_requested(
      { device: 'ev-1' },
      { deviceId: 'ev-1' },
    )).resolves.toBe(true);
  });

  it('excludes temperature and unknown-class devices from binary flow-backed autocomplete', async () => {
    const { deps, actionAutocompleteListeners } = buildDeps({
      getHomeyDevicesForFlow: vi.fn().mockResolvedValue([
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Relay', class: 'socket', capabilities: ['onoff'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Thermostat', class: 'heater', capabilities: ['target_temperature', 'measure_temperature'] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-3', name: 'Mystery', class: 'light', capabilities: ['onoff'] },
      ].map(projectFlowInventoryDevice)),
    });

    registerFlowCards(deps);

    const options = await actionAutocompleteListeners.report_flow_backed_device_onoff.device('');
    expect(options).toEqual([{ id: 'dev-1', name: 'Relay' }]);
  });

  it('rejects unsupported devices even if a crafted id is passed to a flow-backed action card', async () => {
    const { deps, actionListeners } = buildDeps({
      getHomeyDeviceForFlow: vi.fn().mockResolvedValue(projectFlowInventoryDevice(
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Thermostat', class: 'heater', capabilities: ['target_temperature', 'measure_temperature'] },
      )),
    });

    registerFlowCards(deps);

    await expect(actionListeners.report_flow_backed_device_onoff({
      device: 'dev-1',
      state: 'on',
    })).rejects.toThrow('Selected device is not supported for this card.');
    expect(deps.reportFlowBackedCapability).not.toHaveBeenCalled();
  });

  describe('EV car association cards', () => {
    it('matches only the selected charger and first crossing of each timeout', async () => {
      const { deps, triggerListeners } = buildDeps();
      registerFlowCards(deps);
      const run = triggerListeners.ev_car_association_waiting;
      const args = { charger: { id: 'ev-1' }, minutes: 1 };
      await expect(run(args, { chargerId: 'ev-1', previousMinutes: 0.5, elapsedMinutes: 1 })).resolves.toBe(true);
      await expect(run(args, { chargerId: 'ev-1', previousMinutes: 1, elapsedMinutes: 1.5 })).resolves.toBe(false);
      await expect(run(args, { chargerId: 'ev-2', previousMinutes: 0, elapsedMinutes: 1 })).resolves.toBe(false);
      await expect(run({ ...args, minutes: 2 }, {
        chargerId: 'ev-1', previousMinutes: 0.5, elapsedMinutes: 3,
      })).resolves.toBe(true);
      for (const minutes of [0, 61, 1.5, NaN, 'soon']) {
        await expect(run({ ...args, minutes }, {
          chargerId: 'ev-1', previousMinutes: 0, elapsedMinutes: 100,
        })).resolves.toBe(false);
      }
      await expect(run(args, { chargerId: 'ev-1', elapsedMinutes: 1 })).resolves.toBe(false);
      await expect(run(args, { chargerId: 'ev-1', previousMinutes: -1, elapsedMinutes: 1 })).resolves.toBe(false);
      await expect(run(args, undefined)).resolves.toBe(false);
    });

    it('confirms the current connection and surfaces a domain rejection', async () => {
      const { deps, actionListeners } = buildDeps();
      registerFlowCards(deps);
      const run = actionListeners.confirm_ev_car_association;
      await expect(run({ charger: { id: 'ev-1' }, car: { id: 'polestar' } })).resolves.toBe(true);
      expect(deps.confirmCarAssociation).toHaveBeenCalledWith('ev-1', 'polestar');
      await expect(run({ charger: 'ev-1' })).rejects.toThrow('Select a charger and a car.');
      vi.mocked(deps.confirmCarAssociation).mockImplementation(() => { throw new Error('Charger is disconnected.'); });
      await expect(run({ charger: 'ev-1', car: 'polestar' })).rejects.toThrow('Charger is disconnected.');
    });

    it('reads waiting from the association owner', async () => {
      const { deps, actionListeners } = buildDeps({ isWaitingForCarAssociation: vi.fn(() => true) });
      registerFlowCards(deps);
      await expect(actionListeners.ev_car_association_waiting({ charger: 'ev-1' })).resolves.toBe(true);
      expect(deps.isWaitingForCarAssociation).toHaveBeenCalledWith('ev-1');
      await expect(actionListeners.ev_car_association_waiting({})).resolves.toBe(false);
    });

    it('offers only chargers with selected cars and only that charger’s cars', async () => {
      const { deps, actionAutocompleteListeners } = buildDeps({
        getDeviceDescriptors: vi.fn().mockResolvedValue([
          transportSnapshotFixture({
            id: 'ev-1', name: 'Garage', isEvCharger: true, available: true, targets: [],
            expectedPowerKw: 7, expectedPowerSource: 'default',
          }),
          transportSnapshotFixture({
            id: 'ev-2', name: 'Other', isEvCharger: true, available: true, targets: [],
            expectedPowerKw: 7, expectedPowerSource: 'default',
          }),
          transportSnapshotFixture({
            id: 'heater', name: 'Heater', isEvCharger: false, available: true, targets: [],
            expectedPowerKw: 1, expectedPowerSource: 'default',
          }),
        ]),
        getCarAssociationCarIds: vi.fn((id) => id === 'ev-1' ? ['polestar'] : []),
        readCarAssociationCandidates: vi.fn(() => ({ state: 'resolved' as const, cars: [
          { id: 'polestar', name: 'Polestar', available: true, matchHistory: { state: 'unavailable' as const } },
          { id: 'kia', name: 'Kia', available: true, matchHistory: { state: 'unavailable' as const } },
        ] })),
      });
      registerFlowCards(deps);
      const autocomplete = actionAutocompleteListeners.confirm_ev_car_association;
      await expect(autocomplete.charger('')).resolves.toEqual([{ id: 'ev-1', name: 'Garage' }]);
      await expect(autocomplete.car('', { charger: 'ev-1' })).resolves.toEqual([{ id: 'polestar', name: 'Polestar' }]);
      await expect(autocomplete.car('kia', { charger: 'ev-1' })).resolves.toEqual([]);
      await expect(autocomplete.car('')).resolves.toEqual([]);
    });
  });

  describe('capacity_shortfall_sustained', () => {
    const listener = () => {
      const { deps, triggerListeners } = buildDeps();
      registerFlowCards(deps);
      return triggerListeners.capacity_shortfall_sustained;
    };

    it('fires only on the grid step that first reaches the chosen duration', async () => {
      const run = listener();

      await expect(run({ seconds: 30 }, {
        sustainedSeconds: 20,
        previousSustainedSeconds: 10,
      })).resolves.toBe(false);
      await expect(run({ seconds: 30 }, {
        sustainedSeconds: 30,
        previousSustainedSeconds: 20,
      })).resolves.toBe(true);
      // Later steps keep arriving for Flows with a longer threshold; this one
      // has already alerted for the incident and must stay quiet.
      await expect(run({ seconds: 30 }, {
        sustainedSeconds: 40,
        previousSustainedSeconds: 30,
      })).resolves.toBe(false);
    });

    it('serves every configured duration off the same crossing', async () => {
      const run = listener();
      const crossing = { sustainedSeconds: 30, previousSustainedSeconds: 0 };

      // A fenced step widens the window, so 10 s and 20 s Flows still fire.
      await expect(run({ seconds: 10 }, crossing)).resolves.toBe(true);
      await expect(run({ seconds: 20 }, crossing)).resolves.toBe(true);
      await expect(run({ seconds: 600 }, crossing)).resolves.toBe(false);
    });

    it('refuses a crossing it cannot compare', async () => {
      const run = listener();
      const crossing = { sustainedSeconds: 30, previousSustainedSeconds: 20 };

      await expect(run({}, crossing)).resolves.toBe(false);
      await expect(run({ seconds: 'soon' }, crossing)).resolves.toBe(false);
      await expect(run({ seconds: 30 }, undefined)).resolves.toBe(false);
      await expect(run({ seconds: 30 }, { sustainedSeconds: 'lots' })).resolves.toBe(false);
    });

    it('refuses a crossing that lost its high-water mark rather than matching every step', async () => {
      // The dispatcher always sends `previousSustainedSeconds`. If a drift ever
      // dropped it, treating the crossing as a first crossing would fire the
      // same Flow on all 60 grid steps of an incident, so it must refuse.
      await expect(listener()({ seconds: 30 }, { sustainedSeconds: 30 })).resolves.toBe(false);
    });
  });
});

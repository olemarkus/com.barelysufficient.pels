import type { DeviceTransport } from '../../lib/device/deviceTransport';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { PlanService } from '../../lib/plan/planService';
import type { TargetDeviceSnapshot, MeasuredPowerObservedProbe } from '../../packages/contracts/src/types';
import { partialDouble } from '../helpers/partialDouble';
import { AppSnapshotHelpers } from '../../setup/appSnapshotHelpers';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import {
  CONTROLLABLE_DEVICES,
  MANAGED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { normalizePowerSource } from '../../lib/power/powerSource';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import type { MainMeterSelection } from '../../packages/contracts/src/mainMeterSelection';
import type { PowerSampleAdmission } from '../../lib/app/appContext';
import { withDeviceConfiguration } from '../utils/planTestUtils';
import { targetSnapshotFixtures, transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import { resolveMainMeterRead } from '../../lib/home/homeMeters';
import { testLogger } from '../utils/testLogger';
import { ExecutionState } from '../../lib/executor/executionState';
import { controlContestsForTest } from '../helpers/controlContests';
import { recordTargetCommandAttempt } from '../../lib/executor/targetCommandRetry';

const mockPowerSource = () => normalizePowerSource(mockHomeyInstance.settings.get('power_source'));

// Automatic is these fixtures' whole-home meter posture. Stated once here and
// passed in, because the helper takes the selection as a required dep: there is
// no in-class default that could quietly stand in for an unread selection.
const mainMeterSelection = (): MainMeterSelection => ({ state: 'resolved', meterDeviceId: 'm-area' });

describe('appSnapshotHelpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMockHomey();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('restarting periodic snapshot refresh replaces existing timers instead of duplicating them', () => {
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot: vi.fn() }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });

    helper.startPeriodicSnapshotRefresh();
    const initialTimerCount = vi.getTimerCount();
    expect(initialTimerCount).toBeGreaterThan(0);

    helper.startPeriodicSnapshotRefresh();
    expect(vi.getTimerCount()).toBe(initialTimerCount);

    helper.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refreshes each minute while the plan holds a target command unconfirmed for a minute, until stopped', async () => {
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    let stuck = false;
    const hasPendingTargetCommandSentBetween = vi.fn((_minAgeMs: number, _maxAgeMs: number) => stuck);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => partialDouble<PlanEngine>({ hasPendingTargetCommandSentBetween }),
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    helper.startPeriodicSnapshotRefresh();

    // Nothing stuck: the poll asks about commands last sent between one and
    // five minutes ago (one device-poll interval) and reads nothing.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hasPendingTargetCommandSentBetween).toHaveBeenCalledTimes(1);
    expect(hasPendingTargetCommandSentBetween).toHaveBeenCalledWith(60_000, 300_000);
    expect(refreshSnapshot).not.toHaveBeenCalled();

    stuck = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith(expect.objectContaining({ targetedRefresh: true }));

    helper.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hasPendingTargetCommandSentBetween).toHaveBeenCalledTimes(2);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
  });

  it('stops the minute poll for a setpoint that never confirms once the device poll covers it, until a retry', async () => {
    vi.setSystemTime(new Date(0));
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const execution = new ExecutionState(controlContestsForTest().contests);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => partialDouble<PlanEngine>({
        hasPendingTargetCommandSentBetween: (minAgeMs, maxAgeMs) => (
          execution.hasPendingTargetCommandSentBetween(minAgeMs, maxAgeMs)
        ),
      }),
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date(Date.now()),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    // The device accepts 10 °C and never reports it back, so the command stays pending.
    recordTargetCommandAttempt(execution, 'thermostat', 10, Date.now(), 'waiting_confirmation', 17.5);
    helper.startPeriodicSnapshotRefresh();

    // Minutes 1 to 4: the send is one to four minutes old, so each minute reads.
    for (let minute = 1; minute <= 4; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refreshSnapshot).toHaveBeenCalledTimes(minute);
    }

    // Minute 5: the send is one device-poll interval old. Only the device poll reads.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(5);

    // Minutes 6 to 9: the command is still pending, and nothing reads.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(execution.pendingTargetCommands.thermostat?.status).toBe('waiting_confirmation');
    expect(refreshSnapshot).toHaveBeenCalledTimes(5);

    // A retry at 9.5 minutes is a new send. Minute 10 is the device poll; the
    // retry is half a minute old, too recent for the minute poll.
    await vi.advanceTimersByTimeAsync(30_000);
    recordTargetCommandAttempt(execution, 'thermostat', 10, Date.now(), 'waiting_confirmation', 17.5);
    expect(execution.pendingTargetCommands.thermostat?.retryCount).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(6);

    // Minute 11: the retry is a minute and a half old, so the minute poll reads again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(7);

    helper.stop();
  });

  it('settles overlapping target-power probes at each independent deadline', async () => {
    vi.setSystemTime(new Date(0));
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => undefined,
      getPlanEngine: () => undefined,
      getPlanService: () => undefined,
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date(Date.now()),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    const refresh = vi.spyOn(helper, 'refreshTargetDevicesSnapshot').mockResolvedValue(undefined);
    helper.startPeriodicSnapshotRefresh();

    helper.scheduleTargetPowerProbeSettlement(100);
    helper.scheduleTargetPowerProbeSettlement(200);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledTimes(2);
    helper.stop();
  });

  it('rebuilds in the background when a persisted target-power retry becomes due', async () => {
    vi.setSystemTime(new Date(0));
    const rebuildOwningHomePlanForDevice = vi.fn().mockResolvedValue(undefined);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => undefined,
      getPlanEngine: () => undefined,
      getPlanService: () => undefined,
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date(Date.now()),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
      getNextTargetPowerProbe: () => ({ deviceId: 'sub-home-charger', dueAtMs: 100 }),
      rebuildOwningHomePlanForDevice,
    });
    helper.startPeriodicSnapshotRefresh();

    await vi.advanceTimersByTimeAsync(100);

    expect(rebuildOwningHomePlanForDevice).toHaveBeenCalledWith(
      'sub-home-charger',
      'target_power_probe_due',
    );
    helper.stop();
  });

  it('does not restart target-power settlement timers after stop during refresh', async () => {
    vi.setSystemTime(new Date(0));
    let finishRefresh: (() => void) | undefined;
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => undefined,
      getPlanEngine: () => undefined,
      getPlanService: () => undefined,
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date(Date.now()),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    const refresh = vi.spyOn(helper, 'refreshTargetDevicesSnapshot').mockImplementation(() => (
      new Promise<void>((resolve) => { finishRefresh = resolve; })
    ));
    helper.startPeriodicSnapshotRefresh();
    helper.scheduleTargetPowerProbeSettlement(100);
    helper.scheduleTargetPowerProbeSettlement(200);

    vi.advanceTimersByTime(100);
    await Promise.resolve();
    helper.stop();
    finishRefresh?.();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands the refreshed snapshot to the headroom sync as a complete snapshot', async () => {
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const syncLivePlanState = vi.fn(async () => false);
    const syncHeadroomCardState = vi.fn();
    const snapshot: (TargetDeviceSnapshot & MeasuredPowerObservedProbe)[] = transportSnapshotFixtures([{
      id: 'dev-1',
      name: 'Heater',
      targets: [],
      available: true,
      expectedPowerSource: 'default',
      binaryControl: { on: true },
      expectedPowerKw: 1.2,
      measuredPowerKw: 1.2,
    }]);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState,
        syncHeadroomCardState,
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => snapshot.map(withDeviceConfiguration) as never,
      getDeviceSurfaces: () => [],
      resolveManagedState: () => true,
      isCapacityControlEnabled: () => true,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    const scheduleTargetPowerProbe = vi.spyOn(helper, 'scheduleTargetPowerProbe');

    await helper['runSnapshotRefreshCycle'](partialDouble<DeviceTransport>({ refreshSnapshot }), { targeted: true });

    expect(scheduleTargetPowerProbe).toHaveBeenCalledTimes(1);
    // The port takes the whole snapshot; the engine's snapshot sync owns the
    // cleanup of departed devices and the `snapshot_refresh` reconciliation stamp.
    expect(syncHeadroomCardState).toHaveBeenCalledWith([{
      ...snapshot[0],
      controlModel: 'binary_power',
      isEvCharger: false,
      managed: true,
      isBatteryOrSolar: false,
      powerSetupRequirement: null,
      controllable: true,
      countsAsManagedUsage: true,
      currentOn: true,
      // Stamped by `withHeadroomCurrentOn`, the producer boundary for devices
      // that reach the usage math straight off the transport.
      currentDrawKw: 1.2,
    }]);
  });

  it('syncs plan and headroom state before telling the settings UI', async () => {
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const callOrder: string[] = [];
    const syncLivePlanState = vi.fn(async () => {
      callOrder.push('syncLivePlanState');
      return false;
    });
    const syncHeadroomCardState = vi.fn((_params?: unknown) => {
      callOrder.push('syncHeadroomCardState');
    }) as unknown as PlanService['syncHeadroomCardState'] & ReturnType<typeof vi.fn>;
    const emitSettingsUiDevicesUpdated = vi.fn(() => {
      callOrder.push('emitSettingsUiDevicesUpdated');
    });
    const snapshot: TargetDeviceSnapshot[] = targetSnapshotFixtures([{
      id: 'dev-1',
      name: 'Unsupported Socket',
      deviceType: 'onoff',
      powerCapable: false,
      targets: [],
      available: true,
      expectedPowerKw: 0,
      expectedPowerSource: 'default',
    }]);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState,
        syncHeadroomCardState,
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => snapshot.map(withDeviceConfiguration) as never,
      getDeviceSurfaces: () => [],
      resolveManagedState: () => true,
      isCapacityControlEnabled: () => true,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated,
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });

    await helper['runSnapshotRefreshCycle'](partialDouble<DeviceTransport>({ refreshSnapshot }), { targeted: true });

    expect(callOrder).toEqual([
      'syncLivePlanState',
      'syncHeadroomCardState',
      'emitSettingsUiDevicesUpdated',
    ]);
  });

  it('lets snapshot sync collaborators observe the saved settings', async () => {
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { 'socket-1': true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { 'socket-1': true });
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const settingsSeenByLivePlan: unknown[] = [];
    const settingsSeenByHeadroom: unknown[] = [];
    const snapshot: TargetDeviceSnapshot[] = targetSnapshotFixtures([{
      id: 'socket-1',
      name: 'Unsupported Socket',
      deviceType: 'onoff',
      powerCapable: false,
      targets: [],
      available: true,
      expectedPowerKw: 0,
      expectedPowerSource: 'default',
      managed: true,
      controllable: true,
    }]);
    const syncHeadroomCardState = vi.fn(() => {
      settingsSeenByHeadroom.push(mockHomeyInstance.settings.get(CONTROLLABLE_DEVICES));
    }) as unknown as PlanService['syncHeadroomCardState'] & ReturnType<typeof vi.fn>;
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => {
          settingsSeenByLivePlan.push(mockHomeyInstance.settings.get(MANAGED_DEVICES));
          return false;
        }),
        syncHeadroomCardState,
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => snapshot.map(withDeviceConfiguration) as never,
      getDeviceSurfaces: () => [],
      resolveManagedState: (deviceId) => (
        mockHomeyInstance.settings.get(MANAGED_DEVICES) as Record<string, boolean>
      )[deviceId] !== false,
      isCapacityControlEnabled: (deviceId) => (
        mockHomeyInstance.settings.get(CONTROLLABLE_DEVICES) as Record<string, boolean>
      )[deviceId] !== false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });

    await helper['runSnapshotRefreshCycle'](partialDouble<DeviceTransport>({ refreshSnapshot }), { targeted: true });

    expect(settingsSeenByLivePlan).toEqual([{ 'socket-1': true }]);
    expect(settingsSeenByHeadroom).toEqual([{ 'socket-1': true }]);
    expect(syncHeadroomCardState).toHaveBeenCalledWith([{
      ...snapshot[0],
      controlModel: 'binary_power',
      isEvCharger: false,
      managed: true,
      isBatteryOrSolar: false,
      powerSetupRequirement: null,
      controllable: true,
      // Missing power evidence does not alter the saved owner preference.
      countsAsManagedUsage: true,
      // The producer answers for an unmetered device too. This fixture declares
      // no load either, so there is genuinely nothing to draw against.
      currentDrawKw: 0,
    }]);
  });

  it('does not trigger a recursive snapshot refresh on fresh install when an unsupported device is present', async () => {
    // Missing power evidence is not a durable device verdict, so the snapshot
    // settings pass must not overwrite the owner's managed choice here.
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const snapshot: TargetDeviceSnapshot[] = targetSnapshotFixtures([{
      id: 'socket-1',
      name: 'Unsupported Socket',
      deviceType: 'onoff',
      powerCapable: false,
      targets: [],
      available: true,
      expectedPowerKw: 0,
      expectedPowerSource: 'default',
    }]);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => snapshot.map(withDeviceConfiguration) as never,
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });

    await helper['runSnapshotRefreshCycle'](partialDouble<DeviceTransport>({ refreshSnapshot }), { targeted: true });

    // No write to MANAGED_DEVICES means the settings handler is never fired,
    // so no recursive snapshot refresh is queued.
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(MANAGED_DEVICES);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(CONTROLLABLE_DEVICES);
  });

  it('emits flow-backed refresh requests only once across queued snapshot cycles', async () => {
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const helperRef: { current?: AppSnapshotHelpers } = {};
    const emitFlowBackedRefreshRequests = vi.fn(async () => {
      await helperRef.current?.refreshTargetDevicesSnapshot({ emitFlowBackedRefresh: false });
    });

    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => ['dev-1']),
      emitFlowBackedRefreshRequests,
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    helperRef.current = helper;
    helper['refreshScheduler']['stopped'] = false;

    await helper.refreshTargetDevicesSnapshot();

    expect(emitFlowBackedRefreshRequests).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledTimes(2);
  });

  it.each([
    { scenario: 'when a full request joins a targeted read', laterTargeted: false },
    { scenario: 'when another targeted request queues after a full request', laterTargeted: true },
  ])('preserves a full snapshot refresh $scenario', async ({ laterTargeted }) => {
    const deferred = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((nextResolve) => {
        resolve = nextResolve;
      });
      return { promise, resolve };
    })();
    const refreshSnapshot = vi.fn()
      .mockImplementationOnce(() => deferred.promise)
      .mockResolvedValue(undefined);

    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    helper['refreshScheduler']['stopped'] = false;

    const firstRefresh = helper.refreshTargetDevicesSnapshot({ targeted: true });
    await Promise.resolve();
    const fullRefresh = helper.refreshTargetDevicesSnapshot();
    const lastRefresh = laterTargeted ? helper.refreshTargetDevicesSnapshot({ targeted: true }) : undefined;
    deferred.resolve();
    await Promise.all([firstRefresh, fullRefresh, lastRefresh]);

    expect(refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(refreshSnapshot).toHaveBeenNthCalledWith(1, expect.objectContaining({ targetedRefresh: true }));
    expect(refreshSnapshot).toHaveBeenNthCalledWith(2, expect.objectContaining({ targetedRefresh: false }));
  });

  it.each([
    { first: { writtenDevicesOnly: true }, queued: [{}], ids: undefined, writes: false },
    { first: {}, queued: [{ reportedDeviceIds: ['a'] }], ids: ['a'], writes: false },
    { first: { writtenDevicesOnly: true }, queued: [{ reportedDeviceIds: ['a'] }], ids: ['a'], writes: false },
    { first: { reportedDeviceIds: ['a'] }, queued: [{ writtenDevicesOnly: true }], ids: undefined, writes: true },
    { first: {}, queued: [{ reportedDeviceIds: ['a'] }, {}], ids: undefined, writes: false },
    { first: {}, queued: [{ reportedDeviceIds: ['a'] }, { reportedDeviceIds: ['b'] }], ids: ['a', 'b'], writes: false },
    { first: {}, queued: [{ writtenDevicesOnly: true }, { reportedDeviceIds: ['b'] }], ids: ['b'], writes: true },
    { first: {}, queued: [{ reportedDeviceIds: ['b'] }, { writtenDevicesOnly: true }], ids: ['b'], writes: true },
  ])('merges only the pending reads $queued behind $first', async ({ first, queued, ids, writes }) => {
    let release!: () => void;
    const firstCycle = new Promise<void>((resolve) => { release = resolve; });
    const refreshSnapshot = vi.fn()
      .mockImplementationOnce(() => firstCycle)
      .mockResolvedValue(undefined);
    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    helper['refreshScheduler']['stopped'] = false;

    const running = helper.refreshTargetDevicesSnapshot({ targeted: true, ...first });
    await Promise.resolve();
    const pending = queued.map((request) => helper.refreshTargetDevicesSnapshot({ targeted: true, ...request }));
    release();
    await Promise.all([running, ...pending]);

    expect(refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(refreshSnapshot.mock.calls[0]?.[0]).toMatchObject({ targetedRefresh: true, ...first });
    expect(refreshSnapshot.mock.calls[1]?.[0].reportedDeviceIds?.sort()).toEqual(ids);
    expect(refreshSnapshot.mock.calls[1]?.[0]).toMatchObject({
      targetedRefresh: true, writtenDevicesOnly: writes,
    });
  });

  it('overlapping refresh calls await the in-flight cycle instead of returning immediately', async () => {
    const deferred = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((nextResolve) => {
        resolve = nextResolve;
      });
      return { promise, resolve };
    })();
    const refreshSnapshot = vi.fn()
      .mockImplementationOnce(() => deferred.promise)
      .mockResolvedValue(undefined);

    const helper = new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date('2026-03-21T10:00:00Z'),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: vi.fn().mockResolvedValue(undefined),
      resolveMainMeterSelection: mainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });
    helper['refreshScheduler']['stopped'] = false;

    const firstRefresh = helper.refreshTargetDevicesSnapshot();
    await Promise.resolve();
    const secondRefresh = helper.refreshTargetDevicesSnapshot();
    let secondSettled = false;
    void secondRefresh.then(() => { secondSettled = true; });
    // The second call must not resolve before the in-flight cycle (still
    // gated on `deferred`) completes — that is the contract here:
    // overlapping `/ui_refresh_devices` calls must see the post-refresh
    // snapshot, not the pre-refresh stale snapshot.
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    deferred.resolve();
    await firstRefresh;
    await secondRefresh;
    expect(secondSettled).toBe(true);
  });

  // The identity of the sampled whole-home meter says where the tracker's watts
  // came from. It therefore rides the SAME admission as the sample: a refresh
  // that reads live power but discards the sample must not publish one.
  //
  // The post-actuation refresh is the reachable case. `schedulePostActuationRefresh`
  // is wired from `createPlanService`, which BOTH the main home and every
  // sub-home capacity bundle use, all pointing at these shared helpers — so a
  // meter AREA's actuation schedules a refresh that reads Main's meters. It
  // passes `recordHomeyEnergySample: false` (and no `fast`), so it reads live
  // power and throws the sample away. Publishing identity there would republish
  // Main's meter while the tracker still holds the area's watts, reopening the
  // ownership fence over a sample that never changed.
  // The meter identity RIDES the sample: `recordPowerSample` receives one
  // object carrying both, and the pipeline publishes the identity atomically
  // with the ingest. So the admission proof at this seam is simply whether the
  // identity-carrying sample reaches `recordPowerSample` at all — there is no
  // second decision that could diverge from it. The post-actuation refresh
  // (scheduled through these shared helpers by ANY home's actuation, including
  // a meter area's) is the canonical discarded-sample caller.
  describe('implicit sample admission carries the meter identity', () => {
    const buildHelper = (
      refreshSnapshot: ReturnType<typeof vi.fn>,
      recordPowerSample: ReturnType<typeof vi.fn>,
      resolveMainMeterSelection: () => MainMeterSelection = mainMeterSelection,
    ) => new AppSnapshotHelpers({
      getPowerSource: mockPowerSource,
      timers: new TimerRegistry(),
      getDeviceManager: () => partialDouble<DeviceTransport>({ refreshSnapshot: refreshSnapshot as DeviceTransport['refreshSnapshot'] }),
      getPlanEngine: () => undefined,
      getPlanService: () => partialDouble<PlanService>({
        syncLivePlanState: vi.fn(async () => false),
        syncHeadroomCardState: vi.fn(),
        getLatestPlanSnapshot: vi.fn(),
      }),
      getRuntimeControlSnapshot: () => [],
      getDeviceSurfaces: () => [],
      resolveManagedState: () => false,
      isCapacityControlEnabled: () => false,
      getStructuredLogger: () => testLogger,
      getNow: () => new Date(),
      logPeriodicStatus: vi.fn(),
      persistFilledModeTargets: vi.fn(),
      getFlowReportedDeviceIds: vi.fn(() => []),
      emitFlowBackedRefreshRequests: vi.fn().mockResolvedValue(undefined),
      emitSettingsUiDevicesUpdated: vi.fn(),
      recordPowerSample: recordPowerSample as (sample: { powerW: number }) => Promise<PowerSampleAdmission>,
      resolveMainMeterSelection,
      readMainMeter: resolveMainMeterRead,
    });

    const AREA_SAMPLE = { powerW: 4_200, meterDeviceId: 'm-area' };
    const AREA_READINGS = { meterPowerW: { 'm-area': 4_200 } };

    const runRefresh = async (
      options: Parameters<AppSnapshotHelpers['refreshTargetDevicesSnapshot']>[0],
      resolveSelection: () => MainMeterSelection = mainMeterSelection,
      pipelineAdmission: PowerSampleAdmission = { state: 'admitted', revision: 1 },
    ) => {
      const refreshSnapshot = vi.fn().mockResolvedValue(AREA_READINGS);
      const recordPowerSample = vi.fn().mockResolvedValue(pipelineAdmission);
      const helper = buildHelper(
        refreshSnapshot,
        recordPowerSample,
        resolveSelection,
      );
      await helper.refreshTargetDevicesSnapshot(options);
      expect(refreshSnapshot).toHaveBeenCalled();
      return { recordPowerSample, refreshSnapshot };
    };

    // The reason the selection is a required dep and not an optional with an
    // Automatic default: `unavailable` has to survive the trip to the fetch.
    // Defaulted, this cycle would read and record the Automatic meter's watts
    // for a home whose selection nobody could read.
    it('an unreadable selection reaches the fetch as unavailable and records nothing', async () => {
      mockHomeyInstance.settings.set('power_source', 'homey_energy');
      const { recordPowerSample, refreshSnapshot } = await runRefresh(
        {},
        () => ({ state: 'unavailable' }),
      );
      expect(refreshSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ meterDeviceIds: [] }),
      );
      expect(recordPowerSample).not.toHaveBeenCalled();
    });

    it('an ordinary refresh records the identity-carrying sample', async () => {
      mockHomeyInstance.settings.set('power_source', 'homey_energy');
      const { recordPowerSample } = await runRefresh({});
      expect(recordPowerSample).toHaveBeenCalledTimes(1);
      // The identity arrives ON the recorded sample — the pipeline publishes it
      // from exactly this object, so sample and identity cannot diverge.
      expect(recordPowerSample).toHaveBeenCalledWith(AREA_SAMPLE);
    });

    it('the post-actuation refresh records nothing, so its identity claim dies with the sample', async () => {
      mockHomeyInstance.settings.set('power_source', 'homey_energy');
      const { recordPowerSample } = await runRefresh({
        targeted: true,
        recordHomeyEnergySample: false,
      });
      expect(recordPowerSample).not.toHaveBeenCalled();
    });

    it('flow mode records nothing', async () => {
      mockHomeyInstance.settings.set('power_source', 'flow');
      const { recordPowerSample } = await runRefresh({});
      expect(recordPowerSample).not.toHaveBeenCalled();
    });

    it('a mid-flight meter selection change records nothing', async () => {
      mockHomeyInstance.settings.set('power_source', 'homey_energy');
      let call = 0;
      const { recordPowerSample } = await runRefresh({}, () => {
        call += 1;
        return { state: 'resolved', meterDeviceId: call === 1 ? 'm-old' : 'm-new' };
      });
      expect(recordPowerSample).not.toHaveBeenCalled();
    });

    it('a superseded snapshot still hands the pipeline its sample — coalescing owns the drop', async () => {
      mockHomeyInstance.settings.set('power_source', 'homey_energy');
      const { recordPowerSample } = await runRefresh(
        {},
        mainMeterSelection,
        { state: 'superseded', revision: 1, latestRevision: 2 },
      );
      expect(recordPowerSample).toHaveBeenCalledWith(AREA_SAMPLE);
    });

    it('an unreadable power source surfaces as a failed refresh, recording nothing', async () => {
      // `getPowerSource()` throws on a suspect settings read. There is only ONE
      // admission evaluation now, so the throw has exactly one behaviour: the
      // refresh fails visibly, and neither the sample nor its identity land.
      const refreshSnapshot = vi.fn().mockResolvedValue(AREA_READINGS);
      const recordPowerSample = vi.fn().mockResolvedValue({ state: 'admitted', revision: 1 });
      const helper = buildHelper(refreshSnapshot, recordPowerSample);
      helper['deps'].getPowerSource = () => {
        throw new Error('settings unavailable');
      };

      await expect(helper.refreshTargetDevicesSnapshot({})).rejects.toThrow('settings unavailable');
      expect(recordPowerSample).not.toHaveBeenCalled();
    });
  });
});

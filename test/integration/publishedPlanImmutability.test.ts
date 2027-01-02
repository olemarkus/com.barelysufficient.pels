// A published plan is never mutated. Plan-change detection compares the next
// build with the plan it holds by reference, and treats the same element object
// on both sides as equal without reading its fields; that is sound only while
// nothing writes into a plan after it is published. Between builds a plan may
// gain pending-target decoration, but only on a new plan object.
import type { Mock } from 'vitest';
import { PlanChangeTracker } from '../../lib/plan/planChangeTracker';
import type { DevicePlan } from '../../lib/plan/planTypes';
import { CAPACITY_DRY_RUN } from '../../lib/utils/settingsKeys';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { connectLiveFeed, emitCapability } from '../helpers/liveFeedSocketHarness';
import { ownWriteTransactionId, pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

// Pino's numeric level for `error`.
const PINO_ERROR_LEVEL = 50;
const START_MS = Date.parse('2026-03-12T11:00:00.000Z');

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const nested of Object.values(value)) deepFreeze(nested, seen);
  return Object.freeze(value);
}

/**
 * Every plan frozen so far, each with a copy taken before it was frozen. A
 * write into one throws in production code; the copy shows nothing changed it
 * by other means.
 */
class FrozenPlans {
  private readonly entries = new Map<DevicePlan, DevicePlan>();

  freeze(plan: DevicePlan | null | undefined): void {
    if (!plan || this.entries.has(plan)) return;
    this.entries.set(plan, structuredClone(plan));
    deepFreeze(plan);
  }

  has(plan: DevicePlan | null | undefined): boolean {
    return plan !== null && plan !== undefined && this.entries.has(plan);
  }

  expectUnchanged(): void {
    for (const [plan, copy] of this.entries) expect(plan).toEqual(copy);
  }
}

describe('a published plan is never mutated', () => {
  let logs: LoggerCapture | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'performance'] });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    mockHomeyInstance.settings.set('price_scheme', 'flow');
  });

  afterEach(async () => {
    logs?.restore();
    logs = undefined;
    await cleanupApps();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps frozen published plans intact through pending-target decoration and the next rebuilds', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 1200);
    await heater.setCapabilityValue('target_temperature', 18);
    await heater.setCapabilityValue('onoff', true);
    // The heater accepts the write, but Homey keeps reporting the old setpoint
    // and its echo is late, so the command stays pending across builds.
    heater.configureCapabilityBehavior('target_temperature', {
      onApiWrite: { accept: true, updateActual: true, updateApi: false, emitCapabilityEvent: false },
    });
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { 'dev-1': 1 } });
    // Configured before boot, so no settings change schedules a build of its own.
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 20 } });

    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    const frozen = new FrozenPlans();
    // Freeze each built plan as the tracker takes it: it is published by then,
    // and it is the plan the next build is compared with.
    const originalTrack = PlanChangeTracker.prototype.track;
    const track = vi.spyOn(PlanChangeTracker.prototype, 'track');
    track.mockImplementation(function trackAndFreeze(this: PlanChangeTracker, plan) {
      const changes = originalTrack.call(this, plan);
      frozen.freeze(plan);
      return changes;
    });
    const lastBuilt = (): DevicePlan => {
      const plan = track.mock.lastCall?.[0];
      if (!plan) throw new Error('expected a built plan');
      return plan;
    };

    connectLiveFeed();
    const app = createApp();
    await app.onInit();
    const latest = () => app.planService.getLatestPlanSnapshot();

    // Boot decides the mode's setpoint and writes it. Applying it records the
    // pending command, and the post-actuation status republishes the built
    // plan, already frozen, with that decoration as a new plan. The tracker
    // keeps the built plan.
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenLastCalledWith(
      'manager/devices/device/dev-1/capability/target_temperature', pelsCapabilityWrite(20),
    );
    const decided = lastBuilt();
    expect(frozen.has(decided)).toBe(true);
    expect(decided.devices[0]).toMatchObject({ id: 'dev-1', plannedTarget: 20 });
    expect(decided.devices[0]?.pendingTargetCommand).toBeUndefined();
    const decorated = latest();
    expect(decorated).not.toBe(decided);
    expect(decorated?.devices[0]?.pendingTargetCommand).toMatchObject({ desired: 20, status: 'waiting_confirmation' });
    frozen.freeze(decorated);
    // After init, which installs the app's own root logger.
    logs = captureLogger();

    // The next build reads the stale setpoint again and decorates its own plan
    // during the build. It is compared with a frozen plan.
    vi.setSystemTime(START_MS + 1_000);
    await app.refreshTargetDevicesSnapshot();
    await app.planService.rebuildPlanFromCache('unknown');
    expect(put).toHaveBeenCalledTimes(1);
    const stillPending = lastBuilt();
    expect(stillPending).not.toBe(decided);
    expect(stillPending.devices[0]).toMatchObject({
      id: 'dev-1',
      plannedTarget: 20,
      pendingTargetCommand: { desired: 20, status: 'waiting_confirmation', lastObservedValue: 18 },
    });
    const beforeEcho = latest();
    frozen.freeze(beforeEcho);
    const buildsBeforeEcho = track.mock.calls.length;

    // Homey echoes the write. The observation settles the command without a
    // build, and the live sync republishes the plan without the decoration,
    // as a new plan that keeps the build's time.
    heater.syncActualToApi('target_temperature');
    vi.setSystemTime(START_MS + 2_000);
    await emitCapability('dev-1', 'target_temperature', 20, ownWriteTransactionId(put as Mock, 'dev-1', 'target_temperature'));
    await vi.waitFor(() => expect(latest()?.devices[0]?.pendingTargetCommand).toBeUndefined());
    expect(track.mock.calls.length).toBe(buildsBeforeEcho);
    const settled = latest();
    expect(frozen.has(settled)).toBe(false);
    expect(settled?.generatedAtMs).toBe(beforeEcho?.generatedAtMs);
    // The settings UI renders its status from the published plan.
    expect(app.planService.getLatestPlanSnapshotForUi()).not.toBeNull();
    frozen.freeze(settled);

    // The next build starts from the observed setpoint.
    vi.setSystemTime(START_MS + 3_000);
    await app.refreshTargetDevicesSnapshot();
    await app.planService.rebuildPlanFromCache('unknown');
    expect(put).toHaveBeenCalledTimes(1);
    const confirmed = lastBuilt();
    expect(confirmed.devices[0]).toMatchObject({ id: 'dev-1', currentTarget: 20, plannedTarget: 20 });
    expect(confirmed.devices[0]?.pendingTargetCommand).toBeUndefined();
    expect(latest()?.devices[0]).toMatchObject({ currentTarget: 20, plannedTarget: 20 });

    for (const plan of [decided, decorated, stillPending, beforeEcho, settled, confirmed]) {
      expect(frozen.has(plan)).toBe(true);
    }
    frozen.expectUnchanged();
    // The capture is live, and saw no failure that a queued plan operation would have swallowed.
    expect(logs.findEvent('pending_target_command_confirmed')).toMatchObject({
      deviceId: 'dev-1', level: expect.any(Number),
    });
    expect(logs.events.filter((line) => typeof line.level === 'number' && line.level >= PINO_ERROR_LEVEL)).toEqual([]);
  });
});

// The sampled-meter identity publication contract of the admitted ingest seam
// (`PowerSamplePipeline`): the identity, the watts, and their timestamp move as
// ONE operation. Publication fires at the persisted-watts point of the ingest
// (after the tracker write, before the rebuild it awaits), with the ingest's
// own `nowMs`; a request superseded by coalescing drops its
// identity claim together with its watts; samples that carry no identity field
// (flow, sub-home meters) never publish. This is the seam that makes the fence
// unable to move ahead of — or on different evidence than — the tracker.
import { unchangedRebuildOutcome } from '../helpers/powerRebuildScheduler';
import { createSampleIngestQueue } from '../../lib/power/sampleIngestQueue';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { describe, expect, it, vi } from 'vitest';

const T0 = Date.parse('2026-07-27T10:00:00Z');
import { PowerSamplePipeline } from '../../setup/powerSamplePipeline';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { PlanService } from '../../lib/plan/planService';
import type { PlanRebuildScheduler } from '../../lib/plan/rebuildScheduler/scheduler';
import { PlanRebuildThrottle } from '../../lib/plan/rebuildScheduler/throttle';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import { OvershootIncident } from '../../lib/plan/overshootIncident';
import type CapacityGuard from '../../lib/power/capacityGuard';
import { configuredHardCap } from '../helpers/configuredHardCap';

const buildPipeline = (
  noteResolvedHomeMeter: (deviceId: string, sampleAtMs: number) => void,
  savedStates: PowerTrackerState[] = [],
  onRebuildRequest?: () => void,
  capacityGuard: CapacityGuard = createTestCapacityGuard({ homeId: 'main' }),
  periodMinutes: 15 | 60 = 60,
) => {
  // Mirrors production: `savePowerTracker` calls `setPowerTracker`, so the very
  // next `getPowerTracker()` sees the sample that was just latched
  // (`setup/appPowerTracker.ts`). A stub that only records the write leaves the
  // tracker permanently empty, which no admitted sample can produce — and the
  // scheduler reads that latch to decide it has a measurement to plan on.
  let powerTracker: PowerTrackerState = {};
  // Power-driven scheduling stages a pending promise on this state and awaits
  // it; the scheduler stub below "executes" each accepted intent immediately by
  // resolving that staged promise, so the ingest path settles like production.
  // The scheduler stub executes every accepted intent at once by calling back
  // into the throttle, so the ingest path settles like production.
  const scheduler = {
    request: vi.fn(() => {
        onRebuildRequest?.();
      void throttle.execute();
      return 'queued' as const;
    }),
  } as unknown as PlanRebuildScheduler;
  const throttle: PlanRebuildThrottle = new PlanRebuildThrottle(
    {
      getScheduler: () => scheduler,
      getCapacityGuard: () => capacityGuard,
      getNowMs: Date.now,
      getWallClockMs: Date.now,
      rebuildPlanFromCache: async () => ({ actionChanged: false, appliedActions: false, failed: false }),
    },
  );
  return new PowerSamplePipeline({
    ingestQueue: createSampleIngestQueue(),
    getPowerTracker: () => powerTracker,
    getCapacityGuard: () => capacityGuard,
    getHeldPowerLimits: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 12, marginKw: 0.5, periodMinutes }),
    getGridImportCeiling: () => ({ kind: 'off' }),
    getTimeZone: () => 'UTC',
    getPlanEngine: () => ({
      computeShortfallThreshold: () => 10,
      computePhaseDeficitKw: () => 0,
      computePhasePower: () => ({ kind: 'off' }),
      state: {
        actuation: { hasInFlight: () => false },
        pendingTargetCommands: {},
        pendingBinaryCommands: {},
        storageLeverByDevice: {},
        overshoot: new OvershootIncident(),
      },
      clearStartupRestoreStabilization: vi.fn(),
    } as unknown as PlanEngine),
    readTaskBudgetExemptions: () => new Map(),
    getPlanService: () => ({
      getLatestPlanSnapshot: () => null,
      getHeatingDemandObservations: () => new Map(),
      getLatestPublishedPlan: () => null,
      rebuildPlanFromCache: vi.fn(async () => unchangedRebuildOutcome()),
      computePhysicalPowerLimit: () => 9.5,
    } as unknown as PlanService),
    planRebuildThrottle: throttle,
    getDeviceSurfaces: () => [],
    getThermalDirection: () => 'heating',
    savePowerTracker: (state) => { powerTracker = state; savedStates.push(state); },
    getCoSampledGenerationW: () => undefined,
    getObservedGenerationSegments: () => [],
    noteResolvedHomeMeter,
  });
};

describe('PowerSamplePipeline resolved-meter identity publication', () => {
  it('publishes the identity with the ingest timestamp, AFTER the watts landed', async () => {
    // The whole point of ingest-time publication: when the fence consumer hears
    // about the identity, the tracker persistence must already carry the watts
    // it belongs to. Captured INSIDE the callback, not asserted after the fact.
    const savedStates: PowerTrackerState[] = [];
    const persistedTimestampAtNote: Array<number | undefined> = [];
    const note = vi.fn(() => {
      persistedTimestampAtNote.push(savedStates.at(-1)?.lastTimestamp);
    });
    const pipeline = buildPipeline(note, savedStates);

    await pipeline.recordPowerSample(4_200, T0, { meterDeviceId: 'm-area' });

    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith('m-area', T0);
    expect(persistedTimestampAtNote).toEqual([T0]);
  });

  it('publishes the identity BEFORE the rebuild the sample triggers', async () => {
    // The fence must move before any control consumer runs: the first rebuild
    // an identity-changing sample triggers has to plan under the membership
    // that sample implies. Publication after the awaited rebuild let Main
    // command devices from an area's watts for one full plan cycle.
    const order: string[] = [];
    const pipeline = buildPipeline(
      () => { order.push('note'); },
      [],
      () => { order.push('rebuild'); },
    );

    await pipeline.recordPowerSample(4_200, T0, { meterDeviceId: 'm-area' });

    expect(order).toEqual(['note', 'rebuild']);
  });

  it('never publishes meter identity for samples that carry no identity field', async () => {
    const note = vi.fn();
    const pipeline = buildPipeline(note);

    await pipeline.recordPowerSample(4_200, T0);
    await pipeline.recordPowerSample(4_200, T0 + 100, { generationW: 500 });

    expect(note).not.toHaveBeenCalled();
  });

  it('a coalesced-away request drops its identity claim together with its watts', async () => {
    const note = vi.fn();
    const pipeline = buildPipeline(note);

    // Three synchronous requests: the first starts the loop; the second is
    // queued then REPLACED by the third before the loop reruns. The replaced
    // request's identity must never publish — its watts never landed either.
    const first = pipeline.recordPowerSample(4_000, T0, { meterDeviceId: 'm-first' });
    const superseded = pipeline.recordPowerSample(4_100, T0 + 100, { meterDeviceId: 'm-superseded' });
    const last = pipeline.recordPowerSample(4_200, T0 + 200, { meterDeviceId: 'm-last' });
    const outcomes = await Promise.all([first, superseded, last]);

    expect(note.mock.calls).toEqual([
      ['m-first', T0],
      ['m-last', T0 + 200],
    ]);
    expect(outcomes).toEqual([
      { state: 'superseded', revision: 1, latestRevision: 3 },
      { state: 'superseded', revision: 2, latestRevision: 3 },
      { state: 'admitted', revision: 3 },
    ]);
  });

  it('contains a publisher throw so it can never break the sample loop', async () => {
    const note = vi.fn(() => { throw new Error('membership exploded'); });
    const pipeline = buildPipeline(note);

    await expect(
      pipeline.recordPowerSample(4_200, T0 + 20_000, { meterDeviceId: 'm-area' }),
    ).resolves.toEqual({ state: 'admitted', revision: 1 });
    expect(pipeline.getStableSampleRevision()).toEqual({ state: 'stable', revision: 1 });
  });

  it('marks a partial tariff quarter unavailable before throttling its first sample', async () => {
    const capacityGuard = createTestCapacityGuard({ homeId: 'main' });
    const unavailable = vi.spyOn(capacityGuard, 'recordShortfallUnavailable');
    const pipeline = buildPipeline(vi.fn(), [], undefined, capacityGuard, 15);

    await pipeline.recordPowerSample(4_200, T0 + 5 * 60_000);

    expect(unavailable).toHaveBeenCalledOnce();
  });
});

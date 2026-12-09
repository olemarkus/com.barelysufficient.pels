// The co-sampled-generation contract of the admitted ingest seam
// (`PowerSamplePipeline`).
//
// A sample's OWN generation was read from the same energy report as its net, so
// the two are co-temporal by construction. A CO-SAMPLED one was not: it comes
// from the observer's held reading, which on the flow source is refreshed by a
// separate poll and can be up to `POWER_SAMPLE_STALE_THRESHOLD_MS` older than
// the net beside it.
//
// Accounting consumers (the generation buckets, the gross-consumption split, the
// PV forecast trainer) accept either. The curtailment-surplus estimator does
// NOT: its `CURTAIL_SAMPLE_FRESH_MS` (45 s) guarantee is timestamped from the
// net clock, which is only sound while the pair travels together — a co-sampled
// reading would silently stretch it to ~105 s, and a stale-LOW generation value
// inflates the inferred surplus into real grid import. So it stays dormant on
// sources that cannot deliver the pair together, and arming it there needs the
// generation's own clock carried into `recordSample` first.
import { createSampleIngestQueue } from '../../lib/power/sampleIngestQueue';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { describe, expect, it, vi } from 'vitest';
import { PowerSamplePipeline } from '../../setup/powerSamplePipeline';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { PlanService } from '../../lib/plan/planService';
import type { PlanRebuildScheduler } from '../../lib/plan/rebuildScheduler/scheduler';
import { PlanRebuildThrottle } from '../../lib/plan/rebuildScheduler/throttle';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import { OvershootIncident } from '../../lib/plan/overshootIncident';
import type { GenerationSegment } from '../../lib/power/trackerTypes';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { configuredHardCap } from '../helpers/configuredHardCap';
import type { WholeHomePowerObservation } from '../../lib/ports/homeMeterReadings';

const T0 = Date.parse('2026-07-27T10:00:00Z');

type MeterResponseTap = (sample: WholeHomePowerObservation, nowMs: number, readDevices: () => readonly DeviceSurfaces[]) => void;

type Taps = {
  curtailment: ReturnType<typeof vi.fn<(netW: number, generationW: number | undefined, nowMs: number) => void>>;
  pvForecast: ReturnType<typeof vi.fn<(generationW: number | undefined, nowMs: number, netW?: number) => void>>;
  heating: ReturnType<typeof vi.fn<(devices: readonly DeviceSurfaces[], nowMs: number) => void>>;
  meterResponse: ReturnType<typeof vi.fn<MeterResponseTap>>;
  meterAuthority: ReturnType<typeof vi.fn<(deviceId: string, atMs: number) => void>>;
  solarProduction: ReturnType<typeof vi.fn<(nowMs: number) => void>>;
};

const buildPipeline = (
  coSampledGenerationW: number | undefined,
  observedSegments: readonly GenerationSegment[] = [],
): { pipeline: PowerSamplePipeline; taps: Taps; getTracker: () => PowerTrackerState } => {
  let powerTracker: PowerTrackerState = {};
  const taps: Taps = {
    curtailment: vi.fn<(netW: number, generationW: number | undefined, nowMs: number) => void>(),
    pvForecast: vi.fn<(generationW: number | undefined, nowMs: number, netW?: number) => void>(),
    heating: vi.fn<(devices: readonly DeviceSurfaces[], nowMs: number) => void>(),
    meterResponse: vi.fn<MeterResponseTap>(),
    meterAuthority: vi.fn<(deviceId: string, atMs: number) => void>(),
    solarProduction: vi.fn<(nowMs: number) => void>(),
  };
  // The scheduler stub executes every accepted intent at once by calling back
  // into the throttle, so the ingest path settles like production.
  const scheduler = {
    request: vi.fn(() => {
      void throttle.execute();
      return 'queued' as const;
    }),
  } as unknown as PlanRebuildScheduler;
  const throttle: PlanRebuildThrottle = new PlanRebuildThrottle(
    {
      getScheduler: () => scheduler,
      getCapacityGuard: () => createTestCapacityGuard({ homeId: 'main' }),
      getNowMs: Date.now,
      getWallClockMs: Date.now,
      rebuildPlanFromCache: async () => ({ actionChanged: false, appliedActions: false, failed: false }),
    },
  );
  const pipeline = new PowerSamplePipeline({
    ingestQueue: createSampleIngestQueue(),
    noteResolvedHomeMeter: taps.meterAuthority,
    getPowerTracker: () => powerTracker,
    getCapacityGuard: () => createTestCapacityGuard({ homeId: 'main' }),
    getHeldPowerLimits: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, limitKw: 12, marginKw: 0.5, periodMinutes: 60 }),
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
    readTaskBudgetExemptDeviceIds: () => new Set(),
    getPlanService: () => ({
      getLatestPlanSnapshot: () => null,
      getHeatingDemandObservations: () => new Map(),
      getLatestPublishedPlan: () => null,
      rebuildPlanFromCache: vi.fn(async () => ({ failed: false })),
      computePhysicalPowerLimit: () => 9.5,
    } as unknown as PlanService),
    planRebuildThrottle: throttle,
    getDeviceSurfaces: () => [],
    getThermalDirection: () => 'heating',
    // Production's `savePowerTracker` calls `setPowerTracker`, so the next
    // `getPowerTracker()` sees the admitted sample. Discarding the write leaves
    // the tracker permanently unlatched — a state no admitted sample produces.
    savePowerTracker: (state) => { powerTracker = state; },
    recordCurtailmentSample: taps.curtailment,
    recordPvGenerationSample: taps.pvForecast,
    observeSolarGeneration: taps.solarProduction,
    recordHeatingObservations: taps.heating,
    recordMeterResponseSample: taps.meterResponse,
    getCoSampledGenerationW: () => coSampledGenerationW,
    getObservedGenerationSegments: () => observedSegments,
  });
  return { pipeline, taps, getTracker: () => powerTracker };
};

describe('PowerSamplePipeline generation co-sampling', () => {
  it("passes a sample's OWN generation to the curtailment estimator", async () => {
    // Read from the same report as the net, so the estimator's net-clock
    // freshness stamp is sound.
    const { pipeline, taps } = buildPipeline(undefined);
    await pipeline.recordPowerSample(-1_500, T0, { generationW: 7_000 });

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, 7_000, T0);
    expect(taps.pvForecast).toHaveBeenCalledWith(7_000, T0, -1_500);
  });

  it('asks the solar production phase to read the held production with every sample', async () => {
    // The home's wiring hands the phase the observer's reading, which keeps a
    // reported "nothing generates" (`resolveFreshGenerationReading`).
    const { pipeline, taps } = buildPipeline(undefined);
    await pipeline.recordPowerSample(200, T0);
    expect(taps.solarProduction).toHaveBeenCalledWith(T0);
  });

  it('withholds a CO-SAMPLED generation from the curtailment estimator, but not from accounting', async () => {
    // The Flow-source shape: net from the card, generation from the observer's
    // held reading. Accounting gets it (the Solar card's Produced figure and the
    // gross-consumption split depend on it); the estimator does not, so it stays
    // dormant rather than running its 45 s contract on a value that may be 60 s
    // old.
    const { pipeline, taps } = buildPipeline(7_000);
    await pipeline.recordPowerSample(-1_500, T0);

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, undefined, T0);
    expect(taps.pvForecast).toHaveBeenCalledWith(7_000, T0, -1_500);
  });

  it('reports no generation at all when nothing fresh is held', async () => {
    const { pipeline, taps } = buildPipeline(undefined);
    await pipeline.recordPowerSample(-1_500, T0);

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, undefined, T0);
    expect(taps.pvForecast).toHaveBeenCalledWith(undefined, T0, -1_500);
  });

  it("prefers a sample's own generation over the held reading", async () => {
    // Both present: the co-temporal one wins, and it is NOT treated as
    // co-sampled, so the estimator still receives it.
    const { pipeline, taps } = buildPipeline(1_000);
    await pipeline.recordPowerSample(-1_500, T0, { generationW: 7_000 });

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, 7_000, T0);
  });

  it('falls back to the held reading when the sample carries a NEGATIVE one', async () => {
    // Production is `+`-only at every producer, so a negative own-reading is
    // malformed, not "exporting". Flooring it to 0 would fabricate a
    // zero-production observation AND suppress a perfectly good fallback.
    const { pipeline, taps } = buildPipeline(7_000);
    await pipeline.recordPowerSample(-1_500, T0, { generationW: -250 });

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, undefined, T0);
    expect(taps.pvForecast).toHaveBeenCalledWith(7_000, T0, -1_500);
  });

  it('falls back to the held reading when the sample carries a non-finite one', async () => {
    // Finiteness gates the SELECTION: junk must not block the fallback and leave
    // the sample with no generation at all. The fallback is still co-sampled, so
    // the estimator declines it.
    const { pipeline, taps } = buildPipeline(7_000);
    await pipeline.recordPowerSample(-1_500, T0, { generationW: Number.NaN });

    expect(taps.curtailment).toHaveBeenCalledWith(-1_500, undefined, T0);
    expect(taps.pvForecast).toHaveBeenCalledWith(7_000, T0, -1_500);
  });

  it('accrues a co-sampled sample from the production observed on the poll clock', async () => {
    // Flow shape: the held reading says 7 kW, but the poll saw production stop
    // one minute in. The tracker takes the segments, not the held value.
    const { pipeline, getTracker } = buildPipeline(7_000, [{ startMs: T0, endMs: T0 + 60_000, watts: 7_000 }]);
    await pipeline.recordPowerSample(-1_500, T0);
    await pipeline.recordPowerSample(-1_500, T0 + 30 * 60_000);

    expect(getTracker().generationBuckets?.[new Date(T0).toISOString()]).toBeCloseTo(7 / 60, 6);
  });

  it('accrues from the observed stretches even when the sample carries its own generation', async () => {
    // A Flow home switching to homey_energy: the first Homey Energy sample is
    // co-temporal, but the interval it closes is a sparse Flow one. Holding the
    // previous 7 kW latch across it would mint ~3.5 kWh; the poll saw one minute.
    const { pipeline, getTracker } = buildPipeline(7_000, [{ startMs: T0, endMs: T0 + 60_000, watts: 7_000 }]);
    await pipeline.recordPowerSample(-1_500, T0);
    await pipeline.recordPowerSample(-1_500, T0 + 30 * 60_000, { generationW: 0 });

    expect(getTracker().generationBuckets?.[new Date(T0).toISOString()]).toBeCloseTo(7 / 60, 6);
  });
});

describe('PowerSamplePipeline heating observations tap', () => {
  it('hands each ingested sample and the home\'s devices its own call, apart from the tracker', async () => {
    const { pipeline, taps, getTracker } = buildPipeline(undefined);
    await pipeline.recordPowerSample(1_500, T0);
    await pipeline.recordPowerSample(1_500, T0 + 10_000);

    expect(taps.heating.mock.calls).toEqual([[[], T0], [[], T0 + 10_000]]);
    expect(getTracker().lastTimestamp).toBe(T0 + 10_000);
  });
});

describe('PowerSamplePipeline meter response tap', () => {
  it('observes every reading and breaks continuity only when a different meter is identified', async () => {
    const { pipeline, taps, getTracker } = buildPipeline(500);
    const acceptedAt: Array<number | undefined> = [];
    taps.meterResponse.mockImplementation(() => { acceptedAt.push(getTracker().lastTimestamp); });
    await pipeline.recordPowerSample(1_500, T0);
    await pipeline.recordPowerSample(1_600, T0 + 10_000, { meterDeviceId: 'meter-1' });
    await pipeline.recordPowerSample(1_700, T0 + 20_000, { meterDeviceId: 'meter-1', generationW: 900 });
    await pipeline.recordPowerSample(1_800, T0 + 30_000);
    await pipeline.recordPowerSample(1_900, T0 + 40_000, { meterDeviceId: 'meter-2' });

    expect(taps.meterResponse.mock.calls).toEqual([
      [{ powerW: 1_500, streamGeneration: 0, generationW: 500 }, T0, expect.any(Function)],
      [{ powerW: 1_600, streamGeneration: 0, generationW: 500 }, T0 + 10_000, expect.any(Function)],
      [{ powerW: 1_700, streamGeneration: 0, generationW: 900 }, T0 + 20_000, expect.any(Function)],
      [{ powerW: 1_800, streamGeneration: 0, generationW: 500 }, T0 + 30_000, expect.any(Function)],
      [{ powerW: 1_900, streamGeneration: 1, generationW: 500 }, T0 + 40_000, expect.any(Function)],
    ]);
    expect(acceptedAt).toEqual([T0, T0 + 10_000, T0 + 20_000, T0 + 30_000, T0 + 40_000]);
    expect(taps.meterAuthority.mock.calls).toEqual([
      ['meter-1', T0 + 10_000], ['meter-1', T0 + 20_000], ['meter-2', T0 + 40_000],
    ]);
  });

  it('keeps ingesting when the capture throws', async () => {
    const { pipeline, taps, getTracker } = buildPipeline(undefined);
    taps.meterResponse.mockImplementation(() => { throw new Error('capture failed'); });
    await pipeline.recordPowerSample(1_600, T0);
    expect(getTracker().lastTimestamp).toBe(T0);
  });
});

import type { GridImportCeiling } from '../lib/power/gridImportCeiling';
import type CapacityGuard from '../lib/power/capacityGuard';
import type { PlanEngine } from '../lib/plan/planEngine';
import type { PlanService } from '../lib/plan/planService';
import {
  recordPowerSampleForApp,
  type UpdateObjectiveProfiles,
} from '../lib/power/sampleIngest';
import type { PlanRebuildThrottle } from '../lib/plan/rebuildScheduler/throttle';
import { requireLastTotalPowerKw, resolveMeterEvidenceAtMs } from '../lib/power/lastTotalPower';
import { withHeadroomCurrentOn } from '../lib/plan/planHeadroomSupport';
import { updateObjectiveProfilesFromSnapshot } from '../lib/objectives/profiles';
import { resolveObjectiveSampleDevices } from '../lib/objectives/samples';
import { buildPublishedPlanCapacityStateSummary } from '../lib/plan/planLogging';
import { resolvePlanRebuildPosture } from '../lib/plan/planRebuildPosture';
import { feedPhaseLearning, feedPhasePeaks } from '../lib/power/phaseFeeds';
import { addPerfDuration, incPerfCounter } from '../lib/utils/perfCounters';
import type { PreparedReconcileFence } from '../lib/power/preparedReconcileFence';
import type { SampleIngestQueue, StableSampleRevision } from '../lib/power/sampleIngestQueue';
import { hasObservedMeasuredPower } from '../packages/shared-domain/src/measuredPowerObservedState';
import type { PowerTrackerState } from '../packages/contracts/src/powerTrackerTypes';
import type { DeviceSurfaces } from '../packages/contracts/src/deviceSurfaces';
import type { PowerSampleAdmission } from '../lib/app/appContext';
import { configuredPowerLimits, type HeldPowerLimitSettings } from '../lib/power/heldCapacityLimit';
import type { GenerationSegment } from '../lib/power/trackerTypes';
import type { MeterImportCounter, WholeHomePowerObservation } from '../lib/ports/homeMeterReadings';
import { WholeHomePowerObservationStream } from '../lib/power/wholeHomePowerObservationStream';
import type { ThermalDirection } from '../packages/contracts/src/types';
import { recordShortfallPeriodAvailability } from '../lib/plan/shedding/shortfallAvailability';

export type PowerSamplePipelineDeps = {
  /**
   * The coalescing queue this pipeline runs its samples through, built by the
   * home's wiring: the queue holds the revision ledger, and this file holds no
   * state.
   */
  ingestQueue: SampleIngestQueue<PowerSampleRequest>;
  // Per-home capacity state. Required for every home, main included: two homes
  // never share a tracker, capacity scalars or a guard, so there is no home for
  // which one of these is the obvious default.
  getPowerTracker: () => PowerTrackerState;
  /**
   * The limits live control holds (`lib/power/heldCapacityLimit.ts`). The
   * tracker records the hourly budget against the configured hard cap behind
   * them; the rebuild throttle reads them again after the sample is in, because
   * a quarter this sample completed may have raised the held hard cap.
   */
  getHeldPowerLimits: () => HeldPowerLimitSettings;
  getGridImportCeiling: () => GridImportCeiling;
  getTimeZone: () => string;
  /**
   * Late-bound by necessity: main's pipeline is a `PelsApp` field
   * initializer, constructed before `initCapacityGuard` runs. The type is
   * non-optional, so this defers the read without modelling an absent guard.
   */
  getCapacityGuard: () => CapacityGuard;
  // `AppContext` types `planEngine`/`planService` as optional (they are wired
  // during startup); the pipeline requires the definite getters the home's own
  // fields carry.
  getPlanEngine: () => PlanEngine;
  getPlanService: () => PlanService;
  usesDeviceProfileClock?: () => boolean;
  getDeviceDrawCoveredSince?: (deviceId: string) => number | undefined;
  readTaskBudgetExemptDeviceIds: (nowMs: number) => ReadonlySet<string>;
  /** This home's rebuild throttle — the admitted sample's one exit into the planner. */
  planRebuildThrottle: PlanRebuildThrottle;
  getDeviceSurfaces: () => DeviceSurfaces[];
  getThermalDirection: (deviceId: string) => ThermalDirection;
  savePowerTracker: (state: PowerTrackerState) => void;
  /** Latest outdoor temperature (hidden weather feature); undefined when unavailable or stale. */
  getOutdoorTemperatureC?: () => number | undefined;
  /**
   * Production (W) for a sample that does not carry its own, or `undefined` when
   * there is no fresh reading. The `homey_energy` poll always supplies
   * generation from the same report it read net from, so this resolves only for
   * a Flow-reported sample — where the companion generation poll
   * (`GenerationPollSource`) left it in observer state. The FRESHNESS bound is
   * the caller's (`resolveFreshGenerationW`); absent means "not known", never a
   * stale value inherited into the latch. A sub-home reads from a holder
   * nothing writes, so it never adopts the main home's production.
   */
  getCoSampledGenerationW: (nowMs: number) => number | undefined;
  /**
   * The production stretches the readings observed up to `nowMs`
   * (`resolveGenerationSegments`), from the same holder. Generation kWh accrue
   * from these on every source: the interval being accrued is the one BEFORE
   * the sample, and after a switch from `flow` it is a sparse Flow interval even
   * when the sample closing it carries co-temporal generation.
   */
  getObservedGenerationSegments: (nowMs: number) => readonly GenerationSegment[];
  /** Feed the per-sample gross generation (W) plus the co-sampled SIGNED net home
   *  power (W, import positive) to the learned PV forecast; no-op when absent. */
  recordPvGenerationSample?: (generationW: number | undefined, nowMs: number, netPowerW?: number) => void;
  /** Feed the same co-sampled pair (SIGNED net W + gross generation W, generation
   *  undefined for flow-source samples) to the curtailment-surplus estimator;
   *  no-op when absent. */
  recordCurtailmentSample?: (netW: number, generationW: number | undefined, nowMs: number) => void;
  /** Main meter tap for the battery owner's demand forecast and efficiency measurement; meter areas omit it. */
  recordBatteryDemandSample?: (netW: number, generationW: number | undefined, nowMs: number) => void;
  /**
   * Main meter tap for the solar production phase (`SurplusPoolReachability.observeGeneration`),
   * called with each sample's time before the sample can rebuild the plan. The
   * home's wiring hands the phase the observer's held reading, which keeps a
   * reported "nothing generates" that the sample's own value folds away; meter
   * areas omit it.
   */
  observeSolarGeneration?: (nowMs: number) => void;
  /**
   * Main meter tap for the passive heating observations the daily report carries
   * (`lib/diagnostics/heatingShadowCollector.ts`), handed this home's devices as
   * `getDeviceSurfaces` resolves them; meter areas omit it.
   */
  recordHeatingObservations?: (devices: readonly DeviceSurfaces[], nowMs: number) => void;
  /**
   * Main's accepted whole-home observations for response timing, after the
   * tracker is updated and before the rebuild. The power owner resolves
   * continuity. The recorder reads devices only as needed.
   */
  recordMeterResponseSample?: (
    sample: WholeHomePowerObservation, nowMs: number, readDevices: () => readonly DeviceSurfaces[],
  ) => void;
  /**
   * Publish the identity of the meter an INGESTED whole-home sample came from
   * (multi-home: membership's sampled-meter ownership fence). Called only after
   * `recordPowerSampleForApp` completes for a request that carried an identity,
   * with the ingest's own `nowMs` — so the identity, the watts, and their
   * timestamp move as ONE admitted operation. A request superseded by
   * coalescing drops its identity claim together with its watts; flow and
   * sub-home samples never carry the field and never publish — the guard is the
   * identity itself, so every home wires this and no home has to be asked
   * whether it owns the whole-home meter. Main binds the membership note, a
   * meter area binds nothing to do.
   */
  noteResolvedHomeMeter: (deviceId: string, sampleAtMs: number) => void;
};

type PowerSampleOptions = {
  generationW?: number;
  /**
   * Identity of the meter this sample was read from. Present only on
   * Homey-Energy whole-home samples — and then always a named meter (there is
   * no Automatic and no unattributed reading); ABSENT on flow-driven and
   * sub-home-meter samples, which carry no identity semantics.
   */
  meterDeviceId?: string;
  /** That meter's import counter, read beside the power; flow and sub-home samples carry none. */
  importCounter?: MeterImportCounter;
};

// Declared with the queue that owns the ledger; re-exported so the existing
// setup import sites (`setup/homeRuntime/createHomeCapacityBundle.ts`) are unchanged.
export type { StableSampleRevision };

type PowerSampleRequest = {
  currentPowerW: number;
  nowMs: number;
  revision: number;
  generationW?: number;
  /**
   * Generation for consumers that REQUIRE co-temporality with `currentPowerW` —
   * i.e. the curtailment-surplus estimator, whose freshness guarantee is stamped
   * from the net clock. Resolved here, at the producer: present only when the
   * sample carried its own reading, absent when it was co-sampled from the
   * observer's held value. Consumers read the flat field and branch on nothing.
   */
  coTemporalGenerationW?: number;
  /** Production the readings observed up to `nowMs`; accrual's only generation input. */
  generationSegments: readonly GenerationSegment[];
  meterDeviceId?: string;
  importCounter?: MeterImportCounter;
};

const buildPowerSampleRequest = (
  currentPowerW: number,
  nowMs: number,
  options: PowerSampleOptions,
  revision: number,
  coSampledGenerationW: number | undefined,
  generationSegments: readonly GenerationSegment[],
): PowerSampleRequest => {
  // The sample's OWN generation wins: it was read from the same report as this
  // net, so it is co-temporal by construction. The fallback exists for sources
  // that carry net only, and is resolved (and freshness-bounded) by the caller.
  //
  // Validity gates the SELECTION, not just the write. A junk own-reading must
  // fall THROUGH to the co-sampled value rather than block it — and a negative
  // one must be rejected outright rather than floored to 0, which would both
  // fabricate a zero-production observation and suppress a good fallback.
  // Production is `+`-only at every producer, so a negative here is malformed.
  const ownGenerationW = typeof options.generationW === 'number'
    && Number.isFinite(options.generationW)
    && options.generationW >= 0
    ? options.generationW
    : undefined;
  const generationW = ownGenerationW ?? coSampledGenerationW;
  return {
    currentPowerW,
    nowMs,
    revision,
    generationSegments,
    ...(generationW !== undefined ? { generationW } : {}),
    ...(ownGenerationW !== undefined ? { coTemporalGenerationW: ownGenerationW } : {}),
    ...(options.meterDeviceId !== undefined
      ? { meterDeviceId: options.meterDeviceId }
      : {}),
    ...(options.importCounter !== undefined ? { importCounter: options.importCounter } : {}),
  };
};

/**
 * Lives in `setup/` because it is an orchestrator, not a domain component: it
 * fans ONE reading out across plan, objectives, solar and home membership. It
 * value-imports BOTH `lib/plan` and `lib/objectives`, and no peer module is
 * allowed to import both: `arch:grep` bars `lib/plan -> lib/objectives`, and
 * `no-objectives-to-peer-except-power` bars the reverse. `lib/power` and
 * `lib/device` are barred from `lib/plan` in turn. So there is no domain module
 * this can live in without relaxing one of those bars. The domain work
 * itself is one call into `recordPowerSampleForApp` (`lib/power/sampleIngest.ts`).
 *
 * It no longer owns the coalescing or the sample-revision ledger: both are
 * `lib/power/sampleIngestQueue.ts`, injected. The file being homeless never made
 * its STATE homeless, and that state was a power concept throughout — which
 * sample is newest, which finished, one ingest at a time. What it still holds is
 * references: the queue someone else owns, and the seams it binds once.
 *
 * `recordPowerSample(currentPowerW, nowMs)` is the public entry point.
 * The Homey-Energy poll source and the flow-card power-sample reporter
 * (both wired in `PelsApp.onInit`) call it; the `AppContext.recordPowerSample`
 * member (implemented by `AppRuntimeApi.recordPowerSample`) also routes here.
 */
export class PowerSamplePipeline {
  private readonly responseObservationStream = new WholeHomePowerObservationStream();

  // The sample path's producer boundary: rate learning reads the device's DRAW,
  // and the raw `measuredPowerKw` does not travel past the producer. Resolving here means `lib/objectives` never
  // sees a raw reading — and because `ObjectiveSampleDevice.currentDrawKw` is
  // required, dropping this map is a compile error rather than a fleet learning
  // at 0 W.
  // The objectives owner resolves its progress quantity and observer direction
  // from this power-scoped view. No observation time travels with the sample.
  private readonly updateObjectiveProfiles: UpdateObjectiveProfiles = (params) => (
    updateObjectiveProfilesFromSnapshot(
      params.state,
      // Devices with nothing to sample are dropped here rather than passed with an
      // empty quantity: `ObjectiveSampleDevice` then means "a device with a reading"
      // and nothing downstream carries an absence. Profile retention is unaffected —
      // `pruneObjectiveProfiles` keeps anything touched inside its retention window,
      // so a device that simply goes quiet for a cycle does not lose what it learned.
      resolveObjectiveSampleDevices(
        params.devices.map(withHeadroomCurrentOn),
        (deviceId) => this.deps.getThermalDirection(deviceId),
      ),
      params.nowMs,
      this.deps.getOutdoorTemperatureC?.(),
    )
  );

  constructor(private readonly deps: PowerSamplePipelineDeps) {}

  /** Learn from devices with a real reading, without introducing a house-meter sample. */
  samplePriceOnlyDevices(nowMs: number): PowerTrackerState | undefined {
    const state = this.deps.getPowerTracker();
    const devices = this.deps.getDeviceSurfaces().flatMap(device => {
      const drawCoveredSinceMs = this.deps.getDeviceDrawCoveredSince?.(device.id);
      return hasObservedMeasuredPower(device) && drawCoveredSinceMs !== undefined
        ? [{ ...device, currentDrawKw: device.measuredPowerKw, drawCoveredSinceMs }] : [];
    });
    const samples = resolveObjectiveSampleDevices(devices, this.deps.getThermalDirection);
    const next = updateObjectiveProfilesFromSnapshot(state, samples, nowMs, this.deps.getOutdoorTemperatureC?.());
    return next !== state ? next : undefined;
  }

  async recordPowerSample(
    currentPowerW: number,
    nowMs: number = Date.now(),
    options: PowerSampleOptions = {},
  ): Promise<PowerSampleAdmission> {
    return this.deps.ingestQueue.submit((revision) => buildPowerSampleRequest(
      currentPowerW,
      nowMs,
      options,
      revision,
      this.deps.getCoSampledGenerationW(nowMs),
      this.deps.getObservedGenerationSegments(nowMs),
    ), (request) => this.runPowerSample(request));
  }

  getStableSampleRevision(): StableSampleRevision {
    return this.deps.ingestQueue.getStableRevision();
  }

  /** The prepared-reconcile fence over that revision, owned by the queue with its ledger. */
  get preparedReconcileFence(): PreparedReconcileFence {
    return this.deps.ingestQueue.preparedReconcileFence;
  }

  /**
   * The ingest-side half of the sampled-meter ownership fence: fires at the
   * persisted-watts point of the request's ingest - after `saveState` has made
   * the admitted watts what the tracker serves (so the identity's expiry
   * anchor equals the tracker's stamp for those watts), and BEFORE the plan
   * rebuild the ingest awaits (so no control consumer can plan from these
   * watts under the previous meter's membership). Contained: membership
   * recompute work must never break the sample loop.
   */
  private publishResolvedHomeMeter(request: PowerSampleRequest): void {
    if (request.meterDeviceId === undefined) return;
    try {
      this.deps.noteResolvedHomeMeter(request.meterDeviceId, request.nowMs);
    } catch {
      incPerfCounter('power_sample_identity_publish_failed_total');
    }
  }

  private recordMeterResponseSample(request: PowerSampleRequest): void {
    const record = this.deps.recordMeterResponseSample;
    if (!record) return;
    try {
      const observation = this.responseObservationStream.observe(
        request.currentPowerW, request.generationW, request.meterDeviceId,
      );
      record(observation, request.nowMs, () => this.deps.getDeviceSurfaces());
    } catch {
      incPerfCounter('power_sample_meter_response_failed_total');
    }
  }

  private async runPowerSample(request: PowerSampleRequest): Promise<void> {
    const { currentPowerW, nowMs, generationW, generationSegments } = request;
    const sampleStart = Date.now();
    // Record gross generation for the learned PV forecast, independent of the
    // capacity/plan path below. `currentPowerW` is the SIGNED net home power
    // co-sampled with generation. Live on BOTH power sources now: a flow sample
    // carries generation once the companion poll has a fresh reading, so this is
    // no longer a no-op for flow homes. Still not a shed decision itself — but
    // note that supplying generation does move `resolveGrossConsumptionW`, and
    // through it the managed/background split and daily-budget attribution.
    this.deps.recordPvGenerationSample?.(generationW, nowMs, currentPowerW);
    // The curtailment-surplus estimator takes a sample's OWN generation only.
    // Its `CURTAIL_SAMPLE_FRESH_MS` (45 s) guarantee is timestamped from the NET
    // clock, which is only sound while the two are read from one report. A
    // co-sampled reading can be up to `POWER_SAMPLE_STALE_THRESHOLD_MS` older
    // than the net beside it, which would silently stretch that 45 s to ~105 s —
    // and a stale-LOW generation reading inflates the inferred surplus, engaging
    // a lift on production that is already self-consumed and pushing into real
    // grid import. So the estimator stays dormant on sources that do not deliver
    // the pair together; arming it there needs the generation's own clock
    // carried into `recordSample` first. The PV forecast tap above has no such
    // contract (it trains on hourly buckets) and takes the merged value.
    this.deps.recordCurtailmentSample?.(currentPowerW, request.coTemporalGenerationW, nowMs);
    this.deps.recordBatteryDemandSample?.(currentPowerW, generationW, nowMs);
    this.deps.observeSolarGeneration?.(nowMs);
    const powerTracker = this.deps.getPowerTracker();
    const previousSampleTs = powerTracker.lastTimestamp;
    try {
      const planEngine = this.deps.getPlanEngine();
      const planService = this.deps.getPlanService();
      const planState = planEngine.state;
      const latestPublishedPlan = planService.getLatestPublishedPlan();
      const latestPlanSummary = buildPublishedPlanCapacityStateSummary(latestPublishedPlan);
      // What the last plan says about whether rebuilding can change anything,
      // resolved by the planner (`resolvePlanRebuildPosture`); the throttle gates
      // on it so an unwinnable state rides the max-interval cadence instead of
      // burning ~1.4 s of CPU on every power sample (Homey's cpuwarn watchdog).
      const publishedMeta = latestPublishedPlan?.plan.meta;
      const capacitySettings = configuredPowerLimits(this.deps.getHeldPowerLimits());
      await recordPowerSampleForApp({
        currentPowerW,
        generationW,
        generationSegments,
        ...(request.importCounter === undefined ? {} : { importCounter: request.importCounter }),
        nowMs,
        capacitySettings,
        timeZone: this.deps.getTimeZone(),
        getDeviceSurfaces: () => this.deps.getDeviceSurfaces(),
        readTaskBudgetExemptDeviceIds: (atMs) => this.deps.readTaskBudgetExemptDeviceIds(atMs),
        getPowerTracker: () => this.deps.getPowerTracker(),
        updateObjectiveProfiles: this.deps.usesDeviceProfileClock?.()
          ? ({ state }) => state : this.updateObjectiveProfiles,
        schedulePlanRebuild: async () => {
          // Fence ordering: the tracker core invokes this callback after
          // `saveState` persisted the admitted watts and BEFORE the plan
          // rebuild it awaits. Publishing here means the first rebuild this
          // sample triggers already plans under the membership its identity
          // implies; the previous post-ingest publication let that rebuild
          // reach the actuator while membership still held the prior meter's
          // identity - Main commanding from an area's watts. Publication is
          // contained, so a membership failure can never break the rebuild.
          this.publishResolvedHomeMeter(request);
          this.recordMeterResponseSample(request);
          // A fresh sample proves the meter live, so the rebuild it triggers
          // plans without the startup restore hold. Cleared here, before that
          // rebuild, so whether the sample's own plan is held never depends on
          // how soon the throttle runs it.
          if (previousSampleTs === undefined || nowMs > previousSampleTs) {
            planEngine.clearStartupRestoreStabilization(nowMs);
          }
          // Producer-side resolution (root `AGENTS.md` § Clean and trusted
          // interfaces): the scheduler is handed ONE whole-home total, already
          // finiteness-gated by `lib/power`, and no nullable crosses the seam.
          // This runs inside the tracker's post-`saveState` callback, so the
          // latch is this sample by construction.
          const admittedTracker = this.deps.getPowerTracker();
          // Read after the sample is in, not with `capacitySettings` above: a
          // quarter this sample completed may have raised the held hard cap.
          const heldLimits = this.deps.getHeldPowerLimits();
          const capacityGuard = this.deps.getCapacityGuard();
          feedPhaseLearning(capacityGuard, this.deps.getDeviceSurfaces(), planEngine.state.actuation, nowMs);
          feedPhasePeaks(
            capacityGuard,
            () => this.deps.getDeviceSurfaces(),
            planEngine.computePhasePower(requireLastTotalPowerKw(admittedTracker)),
            nowMs,
          );
          recordShortfallPeriodAvailability(
            capacityGuard,
            admittedTracker,
            heldLimits.periodMinutes,
            nowMs,
          );
          await this.deps.planRebuildThrottle.onSample(
            {
              currentPowerW,
              gridImportCeiling: this.deps.getGridImportCeiling(),
              totalKw: requireLastTotalPowerKw(admittedTracker),
              limitKw: heldLimits.limitKw,
              powerLimitKw: planService.computePhysicalPowerLimit(),
              shortfallThresholdKw: planEngine.computeShortfallThreshold(),
              phaseDeficitKw: planEngine.computePhaseDeficitKw(requireLastTotalPowerKw(admittedTracker)),
            },
            resolvePlanRebuildPosture(
              latestPlanSummary, planState,
              publishedMeta?.powerIsMeasured === true && publishedMeta.unrelievedPhase !== null,
              resolveMeterEvidenceAtMs(admittedTracker),
            ),
          );
        },
        saveState: (state) => this.deps.savePowerTracker(state),
      });
      // After the tracker and the plan rebuild, so reading the devices again can never hold them up.
      if (this.deps.recordHeatingObservations) {
        this.deps.recordHeatingObservations(this.deps.getDeviceSurfaces(), nowMs);
      }
    } finally {
      addPerfDuration('power_sample_ms', Date.now() - sampleStart);
      incPerfCounter('power_sample_total');
    }
  }
}

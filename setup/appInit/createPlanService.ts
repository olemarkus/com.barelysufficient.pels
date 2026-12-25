import { requireDeviceManager, requireSnapshotWarmupGate } from './contextGuards';
import { buildSteppedSettleSnapshot } from '../../lib/observer/steppedSettleSnapshot';
import { readHomeBatteryCard } from '../../lib/observer/observedDeviceStateProjection';
import { requireDisplayedPowerUpdateMs } from '../../lib/power/lastTotalPower';
import { PlanService } from '../../lib/plan/planService';
import { PlanStatusWriter } from '../../lib/plan/planStatusWriter';
import { DeviceOverviewLogRecorder } from '../../lib/diagnostics/deviceActivityRecorder';
import { createDeviceActivityStore } from '../../lib/diagnostics/deviceActivityStore';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { AppContext } from '../../lib/app/appContext';
import type {
  SteppedLoadProfile,
} from '../../packages/contracts/src/types';
import type { HomeScope } from '../homeRuntime/homeScope';
import { readConfiguredPowerSource } from '../powerSourceSettings';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { PowerMeasurementGate } from '../../lib/power/powerMeasurementGate';
import { resolveStandingCommandGrant } from '../../lib/planInput/resolvePlanInputDeviceFacts';
import { withRelayShedDelivery } from '../../lib/planInput/projectPlanInputDevice';
import { createPlanInputProjectionSource } from './planInputDeviceProjection';

// How long a home may sit with no meter reading before the gate warns. Matches
// the boot grace the zone-tree gate uses, and is short in tests so a suite can
// reach the warning without burning wall-clock.
const NO_POWER_SAMPLE_WARN_MS = process.env.NODE_ENV === 'test' ? 500 : 5 * 60 * 1000;

// `planEngine` is the engine this service drives, named by every home. The main
// home used to omit it and fall through to `ctx.planEngine` — which worked only
// because main's engine is the one that happens to be ambient on the context,
// and made the default silently wrong for anyone else who omitted it.
export function createPlanService(
  ctx: AppContext, scope: HomeScope, planEngine: PlanEngine, hasRestoredMeterReading?: () => boolean,
  samplePriceOnlyDevices?: (nowMs: number) => void,
): PlanService {
  const deviceManager = requireDeviceManager(ctx);
  const planInputSource = createPlanInputProjectionSource(ctx);
  const planStatusWriter = new PlanStatusWriter({
    publishPelsStatus: scope.signals.publishPelsStatus,
    // Policy closure from the scope (main: the live ctx read; sub-home bundles:
    // constant UNKNOWN for capacity-only status).
    getCurrentHourPriceLevel: scope.getCurrentHourPriceLevel,
    getLastPowerUpdate: () => requireDisplayedPowerUpdateMs(scope.capacity.tracker()),
    // The same effective posture the plan service gates on below.
    getCapacityDryRun: scope.getCapacityDryRun,
  });
  return new PlanService({
    homeId: scope.homeId,
    samplePriceOnlyDevices,
    readOperatingMode: scope.homeId === MAIN_HOME_ID
      ? () => readHomeOperatingMode(ctx.homey.settings) : () => ({ mode: 'metered', generation: 0 }),
    homey: ctx.homey,
    planStatusWriter,
    planEngine,
    // Home-scoped plan-device source (observed-state pre-pass + eviction +
    // `toPlanDevice` + shared planned-set predicate); the invariants are
    // documented at the closure in `setup/homeRuntime/homeScope.ts`.
    getPlanDevices: () => withRelayShedDelivery(scope.getPlanDevices(), (id) => planEngine.getRelayShedNoAck(id)),
    // The observer's per-device reads, passed as the observer itself. NB: do NOT
    // read them off `ctx.getPlanInputSnapshot(purpose)` instead — that getter rebuilds
    // and re-decorates the full runtime projection on every access, so a
    // per-device lookup mid-serialization is O(n²) and re-entrant-unsafe (it
    // breaks the SDK-boundary shed e2es). The bootstrap refresh publishes the
    // boot snapshot to Observer before the warmup gate admits the first plan cycle.
    observed: ctx.observer,
    hasStandingCommandGrant: (deviceId) => resolveStandingCommandGrant(planInputSource, deviceId),
    isCapacityControlEnabled: planInputSource.isCapacityControlEnabled,
    getDevicePowerSetupRequirement: (deviceId) => ctx.deviceConfiguration.readPowerSetupRequirement(deviceId),
    // Explicit observer projection: transport capability and Flow bindings must
    // never cross into the plan-owned service merely because structural typing
    // accepts a wider object.
    getSettleDevices: () => deviceManager.getBinaryCommandConfirmationSnapshot(),
    // The decorated devices carry their own ladder, so the settle evidence is a
    // pure projection off them — no profile lookup at the consumer.
    getSteppedSettleDevices: () => buildSteppedSettleSnapshot(ctx.getPlanInputSnapshot('runtime_control')),
    // Read live from the transport, not off a snapshot: the association is
    // resolved per read and moves within seconds of a plug edge.
    getAssociatedCarChargingState: (deviceId) => deviceManager.getAssociatedCar(deviceId)?.chargingState,
    isCarNotTakingPower: (deviceId) => deviceManager.isCarNotTakingPower(deviceId),
    isCarDrawingBelowOffer: (deviceId) => deviceManager.evOfferResponse.drawsBelowOffer(deviceId),
    getCarIdentificationState: (deviceId, nowMs) => deviceManager.getCarIdentificationState(deviceId, nowMs),
    getCarAssociationCarIds: (deviceId) => deviceManager.getCarAssociationCarIds(deviceId),
    getDeviceControlAdapter: (deviceId) => ctx.deviceConfiguration.get(deviceId)?.controlAdapter,
    getUnusedBuiltInControl: (deviceId) => deviceManager.chargingCurrentControl.unusedBuiltInControl(
      deviceId, deviceManager.getSnapshotByDeviceId(deviceId),
    ),
    isTargetPowerControlRefused: (deviceId) => deviceManager.isTargetPowerControlRefused(deviceId),
    isLastResortAvailable: (deviceId) => deviceManager.isLastResortAvailable(deviceId),
    getHomeBatteryCard: (deviceId) => {
      const batteryControl = scope.getBatteryControl();
      return readHomeBatteryCard(
        deviceManager.getSnapshotByDeviceId(deviceId),
        ctx.observer.getObservedRecord(deviceId),
        batteryControl.readControlCapability(deviceId),
        batteryControl.readDelivery(deviceId),
      );
    },
    getSteppedLoadProfileById: () => {
      const map = new Map<string, SteppedLoadProfile>();
      for (const deviceId of ctx.deviceConfiguration.ids()) {
        const profile = ctx.deviceControlHelpers.getSteppedLoadProfile(deviceId);
        if (profile) map.set(deviceId, profile);
      }
      return map;
    },
    // The effective no-actuation posture: gates the rebuild outcome AND
    // publishes this home's posture in its status (under its own home id) so
    // its Limits card reads honestly: persisted-live but no committed zone tree
    // still shows Simulating.
    getCapacityDryRun: scope.getCapacityDryRun,
    // The owner's Simulation setting alone, which device-card wording follows
    // (the Overview hero reads the same flag). A transient write fence is not a
    // simulation, so cards never read the posture above.
    readSimulationSetting: scope.capacity.isSimulationOn,
    structuredLog: ctx.getStructuredLogger('plan'),
    schedulePostActuationRefresh: () => ctx.snapshotHelpers.schedulePostActuationRefresh(),
    deviceOverviewLogRecorder: new DeviceOverviewLogRecorder(
      createDeviceActivityStore(ctx.getUserdataDatabase(), scope.homeId),
    ),
    // Scope-owned so a sub-home never drives MAIN's shared UI surfaces: main
    // binds the app recorder + emits the realtime `plan_updated` stream; a
    // sub-home binds undefined (no diagnostics pollution) and false (no clobber
    // of the single settings-UI plan channel with its partitioned plan).
    deviceDiagnostics: scope.getDeviceDiagnostics(),
    emitsUiRealtime: scope.emitsUiRealtime,
    readStarvationRescuableDeviceIds: scope.readStarvationRescuableDeviceIds,
    snapshotWarmupGate: requireSnapshotWarmupGate(ctx),
    // Scope-owned, so each home gates on ITS OWN meter: a sub-home whose area
    // meter has never reported must not ride the main home's first sample.
    // ONE composed boolean, composed here in the wiring: the planner asks a
    // single question and learns no reason (`planServiceDeps.ts`). The
    // measurement gate owns "never reported"; the silence monitor owns
    // "reported, then went silent past the shed timeout" — including letting
    // the escalation's one fail-closed pass through before the block latches.
    planBuildGate: composePlanBuildGate(
      new PowerMeasurementGate({
        homeId: scope.homeId,
        getPowerTracker: scope.capacity.tracker,
        logger: () => ctx.getStructuredLogger('power/measurement-gate'),
        warnAfterMs: NO_POWER_SAMPLE_WARN_MS,
        nowMs: () => Date.now(),
        getPowerSource: () => readConfiguredPowerSource(ctx.homey.settings),
      }),
      scope.meterSilenceMonitor,
      hasRestoredMeterReading,
    ),
  });
}

/** The one plan-build boolean: measured at least once, and not silence-blocked. */
function composePlanBuildGate(
  measurementGate: PowerMeasurementGate,
  meterSilence: HomeScope['meterSilenceMonitor'],
  hasRestoredMeterReading?: () => boolean,
): { isOpen: () => boolean } {
  return { isOpen: () => measurementGate.isOpenForPlan(meterSilence, hasRestoredMeterReading) };
}

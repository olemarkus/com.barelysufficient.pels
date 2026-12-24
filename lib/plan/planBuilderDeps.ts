import type { StorageDischargeObservation } from '../../packages/planner-types/src/storageDischarge';
import type { DrawEvidenceReads } from '../observer/observedDeviceStateProjection';
/**
 * The builder's dependencies — a named domain object held by `PlanBuilder`,
 * `SilentMeterPlanBuilder` and the wiring that constructs them (a module of its
 * own so the silent-meter pass can import it without a cycle through
 * `planBuilder.ts`).
 */
import type { ReleaseHoldOutcome } from '../observer/externalOffHold';
import type CapacityGuard from '../power/capacityGuard';
import type { PowerTrackerState } from '../power/tracker';
import type { ShedBehavior } from './planTypes';
import type { PriceOptDeviceConfig } from './planBuilderSurplus';
import type { DailyBudgetUiPayload } from '../dailyBudget/dailyBudgetTypes';
import type { DeviceDiagnosticsRecorder } from '../diagnostics/deviceDiagnosticsService';
import type { Logger as PinoLogger } from '../logging/logger';
import type { PendingBinaryCommandStore } from '../observer/pendingBinaryCommands';
import type {
  DeferredDecorationBundle,
  DeferredDecorationInput,
} from '../../packages/planner-types/src/deferredDecoration';
import type { PrepareTemperatureSetpoints } from '../../packages/planner-types/src/temperatureSetpoints';
import type { MainFuse } from '../../packages/contracts/src/capacitySettings';
import type { HeldPowerLimitSettings } from '../power/heldCapacityLimit';
import type { SoleSwitchOffFallRecording } from '../ports/soleSwitchOffFalls';

export type PlanBuilderDeps = {
  /** One coherent phase-owner read per build, before objectives and admission. */
  getChargingPhasePlanningRead: (nowMs: number) => import('../ports/chargingPhases').ChargingPhasePlanningRead;
  inverterCurtailment: import('../ports/inverterControl').InverterPlanner;
  /** Per-home dry-run posture — the same fact `shouldApplyPlan` consults
   * before actuating. */
  getCapacityDryRun: () => boolean;
  capacityGuard: CapacityGuard;
  /**
   * The limits live control holds (`lib/power/heldCapacityLimit.ts`): the
   * configured settings, with the hard cap raised to this month's peak once it
   * is higher and the owner follows it. Smart-task and battery forecasts
   * resolve the month-end change from their own inputs.
   */
  getCapacitySettings: () => HeldPowerLimitSettings;
  /** The owner's main fuse; off for a meter area. */
  getMainFuse: () => MainFuse;
  // The surplus allocator's opt-in (`surplusWilling`, a lift configured at all).
  // The thermostat owner resolves the lift setpoint alongside the other targets.
  getPriceOptimizationSettings: () => Record<string, PriceOptDeviceConfig>;
  // Producer-resolved inferred curtailed-surplus term (kW, >= 0) for the surplus
  // allocator (zero-export homes); forwarded untouched to the per-device prep
  // pass. 0 is the whole of "nothing inferred" — see `homeScope`.
  getInferredSurplusKw: () => number;
  /**
   * What a home without a whole-home meter would draw before its managed
   * devices, kW, negative with solar to spare (`lib/power/meterlessSolar.ts`).
   * `null` when no solar can reach its devices. Read by the price-only plan alone.
   */
  getNetBeforeDevicesKw: (nowMs: number) => number | null;
  /** Discharge accounting across this home, including unmanaged batteries; never command authority. */
  getStorageDischargeObservations: () => ReadonlyMap<string, StorageDischargeObservation>;
  /**
   * "Leave off until turned on again", asked at the one moment PELS releases a
   * standing posture of its own on a device that is still observed off
   * (`releaseAbandonedSurplusPosture`): records the hold when the owner opted the
   * device in, and answers what became of the release
   * (`ExternalOffHoldPolicy.holdOnRelease`, `ReleaseHoldOutcome`).
   */
  leaveOffOnRelease: (deviceId: string) => ReleaseHoldOutcome;
  getPowerTracker: () => PowerTrackerState;
  getDailyBudgetSnapshot: () => DailyBudgetUiPayload | null;
  getShedBehavior: (deviceId: string) => ShedBehavior;
  /** Where lone switch-offs go as the home meter's witness of a device's draw; one recorder for the app. */
  soleSwitchOffFalls: SoleSwitchOffFallRecording;
  /** The observer's evidence that an increase's draw has arrived (restore pacing). */
  drawEvidence: DrawEvidenceReads;
  // Observer-owned pending-binary-command store. Plan-side reads consult
  // `peek(id)` (raw read) through this facade rather than touching
  // `state.pendingBinaryCommands[id]` directly, so the store stays the
  // single source of truth for that map (observer/transport split).
  pendingBinaryCommandStore: PendingBinaryCommandStore;
  deviceDiagnostics?: DeviceDiagnosticsRecorder;
  structuredLog: PinoLogger;
  // Smart-task (deferred-objective) decoration seam. The smart-task controller
  // (lib/objectives) evaluates objectives, commits active plans synchronously,
  // and applies admission / target-overrides / release-intents, returning a
  // `DeferredDecorationBundle`. This is the dependency inversion that keeps
  // lib/plan free of lib/objectives. A home with no smart tasks binds
  // `decorateWithoutDeferredObjectives` (the identity bundle in the seam's own
  // shape) rather than leaving the member off: "no smart tasks here" is a thing
  // a home says, not a hole the builder papers over with a default of its own.
  decorateDeferredObjectives: (input: DeferredDecorationInput, meterMeasured: boolean) => DeferredDecorationBundle;
  // Capture the accepted holds before admission, then resolve setpoints from
  // the admitted devices. The planner selects among these setpoints.
  prepareTemperatureSetpoints: PrepareTemperatureSetpoints;
};

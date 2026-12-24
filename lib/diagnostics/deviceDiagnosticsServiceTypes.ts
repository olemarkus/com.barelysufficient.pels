import type {
  DeviceDiagnosticsStarvationCountingCause,
  DeviceDiagnosticsStarvationPauseReason,
} from '../../packages/contracts/src/deviceDiagnosticsTypes';
import type { DeviceDiagnosticsStateStore } from './deviceDiagnosticsStateStore';
import type { Logger as PinoLogger } from '../logging/logger';
import type { LiveDemandObservation, LiveStarvationObservation } from '../ports/deviceDiagnosticsRecorder';

export type DeviceDiagnosticsStarvationResetReasonCode = 'device_no_longer_eligible';

export type StarvationEvaluation = {
  validObservation: boolean;
  // PELS is actively limiting the device (a real capacity/budget/shortfall
  // suppression) AND commanding it below its intended/mode target.
  counting: boolean;
  // Starvation may ENTER or keep ACCUMULATING: PELS holds the device below its
  // mode target right now. A device PELS commands in full (`keep`) never starves,
  // regardless of how far its physical temperature sits below target.
  entryQualified: boolean;
  // PELS no longer holds the device below its mode target — clear the episode.
  clearQualified: boolean;
  pauseReason: DeviceDiagnosticsStarvationPauseReason;
};

export type LiveStarvationState = {
  isStarved: boolean;
  pendingEntryStartedAt?: number;
  clearQualifiedStartedAt?: number;
  starvedAccumulatedMs: number;
  starvationEpisodeStartedAt?: number;
  starvationLastResumedAt?: number;
  starvationCause: DeviceDiagnosticsStarvationCountingCause | null;
  starvationPauseReason: DeviceDiagnosticsStarvationPauseReason | null;
};

/**
 * Home-level censoring evidence for one local day, read from persisted
 * per-device aggregates. Budget denial is integrated over every continuously
 * observed unmet-demand span while the configured budget is below sustainable
 * capacity; it does not depend on an instantaneous planner reason label.
 */
export type DeviceDiagnosticsDaySuppressionTotals = {
  targetDeficitMs: number;
  blockedByHeadroomMs: number;
  budgetUnservedKwh?: number;
  budgetDeniedKwh: number;
  budgetDeniedMs: number;
  /** True when the continuous budget-denial signal was actually observed. */
  budgetDenialObserved: boolean;
  // Set when a verdict-capable build rolled this day up WITHOUT a witnessed
  // verdict (restart or sample gap across its midnight). Blocks the legacy
  // hold-time fallback: an unwitnessed modern day is "unprovable, so not
  // damage", never "apply the pre-verdict semantics". Absent on records old
  // builds wrote — only those may use the legacy counters.
  budgetDeniedUnwitnessed?: true;
};

export type LiveDeviceDiagnostics = {
  name: string;
  lastObservedTs?: number;
  lastObservationBatchId?: number;
  lastObservation?: LiveDemandObservation;
  lastStarvationObservation?: LiveStarvationObservation;
  openShedTs?: number;
  openRestoreTs?: number;
  currentPenaltyLevel: number;
  starvation: LiveStarvationState;
};

export type DeviceDiagnosticsServiceDeps = {
  diagnosticsStateStore: DeviceDiagnosticsStateStore;
  getTimeZone: () => string;
  structuredLog: Pick<PinoLogger, 'info' | 'error'>;
};

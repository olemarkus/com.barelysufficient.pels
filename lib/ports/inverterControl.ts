import type { InverterDecision } from '../planContract/inverterDecision';
import type {
  InverterControlBinding, InverterWattObservation, InverterWattSurface, ZeroExportRestore,
} from '../../packages/contracts/src/inverterControl';
import type { InverterCurtailmentDevices } from '../../packages/shared-domain/src/settings/inverterCurtailment';

export type InverterControlPolicy = {
  read(): InverterCurtailmentDevices;
  isEnabled(deviceId: string): boolean;
  disable(deviceId: string): void;
};

export type InverterActuation = {
  apply(command: InverterCommand): Promise<{ requested: boolean }>;
};

export type InverterExecutionRead = {
  heldDeviceIds(): readonly string[];
  ready(deviceId: string): boolean;
  ownership(deviceId: string): InverterOwnership;
  notBeforeMs(deviceId: string): number;
};

/** Durable hand-back target, saved before the first production-cap write. */
export type InverterWattClaim = {
  kind: 'watts';
  previousLimitW: number;
  previousMode: InverterWattObservation['mode'];
  claimedAtMs: number;
  restoration: { kind: 'native'; binding: InverterControlBinding };
};

/**
 * Durable record of a zero-export mode PELS switched on, saved before the first
 * command. `engaging` until the mode is confirmed, then `engaged`, and
 * `releasing` from before the first hand-back command until that is confirmed.
 * The phase survives a restart, so PELS's own change is never read as the owner's.
 */
export type InverterZeroExportClaim = {
  kind: 'zero_export';
  restore: ZeroExportRestore;
  phase: 'engaging' | 'engaged' | 'releasing';
  claimedAtMs: number;
};

export type InverterClaim = InverterWattClaim | InverterZeroExportClaim;

type Ownership<Claim extends InverterClaim> = { kind: 'free' } | { kind: 'held'; claim: Claim; recovering: boolean };
export type InverterOwnership = Ownership<InverterClaim>;

/** Device, settings and executor facts resolved at the planner-input boundary. */
export type InverterControllableInput = {
  kind: 'controllable';
  deviceId: string;
  surface: InverterWattSurface;
  observation: InverterWattObservation;
  enabled: boolean;
  notBeforeMs: number;
  ownership: Ownership<InverterWattClaim>;
};

/**
 * An inverter whose own app holds export at zero. Its effect is already in the
 * meter reading, so it carries no production or ceiling.
 */
export type InverterZeroExportInput = {
  kind: 'zero_export';
  deviceId: string;
  enabled: boolean;
  /** `blocked`: free, but its setting or its setup does not allow PELS to take it. */
  state: 'free' | 'blocked' | 'held';
};

/** A held inverter remains a release candidate even without usable controls. */
export type InverterPlanInput = InverterControllableInput | InverterZeroExportInput
  | { kind: 'hand_back'; deviceId: string };

/** Channel-blind maximum production, or return to the pre-PELS posture. */
export type InverterReleaseTarget = { kind: 'watts_only'; limitW: number } | {
  kind: 'watts_and_mode'; limitW: number; binding: InverterControlBinding;
  mode: Exclude<InverterWattObservation['mode'], { kind: 'direct' }>;
};

export type InverterCommand = {
  kind: 'production_limit'; deviceId: string; limitW: number;
} | {
  kind: 'production_release'; deviceId: string; target: InverterReleaseTarget;
} | InverterZeroExportCommand;

/** Switch an inverter's own zero-export mode on, or put its earlier setting back. */
export type InverterZeroExportCommand = {
  kind: 'zero_export_start'; deviceId: string;
} | {
  kind: 'zero_export_stop'; deviceId: string; restore: ZeroExportRestore;
};

export type InverterPlanner = {
  /**
   * `phaseExportExcessW` is export past a phase's target the batteries did not
   * answer: it allows curtailment whatever the price says. `phaseExportRoomW` is
   * the lowest phase's export room less its clear band, `null` without phase
   * protection: a held inverter stays held until there is room for what it holds back.
   */
  decide(
    netImportW: number,
    nowMs: number,
    phaseExportExcessW: number,
    phaseExportRoomW: number | null,
  ): InverterDecision[];
  releaseAll(): InverterDecision[];
};

export type InverterExecution = {
  releaseRecoveryReady(): boolean;
  /** Retained claims whose devices are present and can still need hand-back. */
  pendingReleaseCount(decisions: readonly InverterDecision[]): number;
  hasWork(decisions: readonly InverterDecision[]): boolean;
  apply(decisions: readonly InverterDecision[], isCurrent?: () => boolean): Promise<{
    commandRequestCount: number; failureCount: number; pendingInverterReleaseCount: number;
  }>;
};

/**
 * A home's binding to inverter curtailment: Main's price-driven planner and
 * executor, or `NO_INVERTER_PLANNER` and `NO_INVERTER_EXECUTION` for a meter
 * area, which is capacity-only.
 */
export type InverterCurtailmentLane = { planner: InverterPlanner; executor: InverterExecution };

export const NO_INVERTER_PLANNER: InverterPlanner = {
  decide: () => [], releaseAll: () => [],
};
export const NO_INVERTER_EXECUTION: InverterExecution = {
  releaseRecoveryReady: () => true,
  pendingReleaseCount: () => 0,
  hasWork: () => false,
  apply: async () => ({ commandRequestCount: 0, failureCount: 0, pendingInverterReleaseCount: 0 }),
};

/** The mode action selected by the schedule owner, in Homey's local time. */
export type ModePreparationOccurrence = { scheduleId: string; mode: string; at: string; atMs: number };

/** A failed read can continue an accepted occurrence for devices already preparing. */
export type ModePreparationRead = ModePreparationOccurrence | 'unavailable' | undefined;

export type ModePreparationChainLink = ModePreparationOccurrence & { occurrenceKey: string; prepare: boolean };

/** An empty chain is a successful read with no matching occurrences. */
export type ModePreparationChainRead = readonly ModePreparationChainLink[] | 'unavailable';

export type ModePreparationReadiness = { ready: number; total: number };

/** Settled means consumed, regardless of whether the mode change succeeded. */
export type ModePreparationOccurrenceState = 'pending' | 'settled' | 'lapsed' | 'unavailable';

export type ModePreparationLeg = {
  link: ModePreparationChainLink;
  targetC: number;
  milestoneTargetC: number;
  atRisk?: boolean;
};

export type ModePreparationDevicePlan = {
  deviceId: string;
  deviceName: string;
  legs: readonly ModePreparationLeg[];
};

export type ModePreparationReadinessTarget = { deviceId: string; targetC: number };

export type ModePreparationPreviewParticipant = ModePreparationReadinessTarget & {
  deviceName: string;
  atRisk: boolean;
};

/** A pending occurrence may still run within this much time after its scheduled instant. */
export const SCHEDULE_CATCH_UP_MS = 120_000;

export const MAX_MODE_PREPARATION_LEAD_MS = 6 * 3_600_000;

import type { ModePreparationPlanDevice } from '../../packages/contracts/src/schedules';
import type { ModePreparationOccurrence } from '../../packages/planner-types/src/temperatureSetpoints';

export type { ModePreparationOccurrence };

/**
 * The devices a mode change would start early. `paused` means mode preparation
 * is paused with Smart tasks, so no device is planned to start early.
 */
export type ModePreparationPreview = readonly ModePreparationPlanDevice[] | 'paused';

/** Mode preparation is paused with Smart tasks; also the answer when no user goal owner runs. */
export const PAUSED_MODE_PREPARATION: ModePreparationPreview = 'paused';

export type ModePreparationFlowTransition = 'started' | 'finished';
export type NotifyModePreparation = (
  transition: ModePreparationFlowTransition, occurrence: ModePreparationOccurrence,
) => void;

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

export type ModePreparationReadinessTarget = { deviceId: string; targetC: number };

export type ModePreparationPreviewParticipant = ModePreparationReadinessTarget & {
  deviceName: string;
  atRisk: boolean;
  goalKey?: string;
};

/** A pending occurrence may still run within this much time after its scheduled instant. */
export const SCHEDULE_CATCH_UP_MS = 120_000;

export const MAX_MODE_PREPARATION_LEAD_MS = 6 * 3_600_000;

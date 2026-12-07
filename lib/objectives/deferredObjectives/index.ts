export { planDeferredObjectiveHorizon } from './horizonPlanner';
export { plannedDurationHours } from './plannedDuration';
export {
  buildDeferredObjectiveDiagnostics,
  buildTaskEvaluationSnapshot,
} from './diagnosticsBridge';
export { createDeferredObjectiveStatusBus } from './statusBus';
export { createDeferredObjectivePlanRevisionBus } from './planRevisionBus';
export type {
  DeferredObjectivePlanRevisionBus,
  DeferredObjectivePlanRevisionEvent,
  DeferredObjectivePlanRevisionWrittenEvent,
} from './planRevisionBus';
export { createDeferredObjectiveEndedBus } from './endedEventBus';
export type {
  DeferredObjectiveEndedBus,
  DeferredObjectiveEndedEvent,
} from './endedEventBus';
export { createDeferredObjectiveHoursRemainingBus } from './hoursRemainingBus';
export type {
  DeferredObjectiveHoursRemainingBus,
  DeferredObjectiveHoursRemainingEvent,
} from './hoursRemainingBus';
export { createDeferredObjectiveHoursRemainingTracker } from './hoursRemainingCrossings';
export type { DeferredObjectiveHoursRemainingTracker } from './hoursRemainingCrossings';
export {
  emitDeferredObjectiveLifecycleTransitions,
  emitDeferredObjectiveStatusTransitions,
} from './statusTransitions';
export type {
  DeferredObjectiveStatusBus,
} from './statusBus';
export {
  DeferredObjectivePlanHistoryRecorder,
  type DeferredObjectiveBackfillConfig,
} from './planHistory';
export {
  normalizeDeferredObjectivePlanHistory,
} from './planHistorySettings';
export { DeferredObjectiveActivePlanRecorder } from './activePlanRecorder';
export {
  applyDeferredObjectiveChange,
} from './objectiveChange';
export {
  upsertObjectiveForDevice,
  clearObjectiveForDevice,
  clearUserObjectiveForDevice,
  type DeferredObjectiveDeviceWriteDeps,
  type ObjectiveWriteOutcome,
} from './objectiveWrite';
export {
  createTrustedDeferredObjectiveSettingsReader,
  hasOpenDeferredObjective,
  readAllObjectives,
  readObjectiveForDevice,
  readSmartTaskInProgress,
  readSmartTaskOpen,
  writeObjectiveForDevice,
} from './objectiveStore';
export { buildSmartTaskCandidateDevices } from './smartTaskCandidateDevices';
export {
  isDeviceInSmartTaskMainHome,
  readCreateSmartTaskCandidates,
  resolveDeviceSmartTaskHomeScope,
} from './smartTaskHomeScope';
export { formatDeadlineLocalTime, resolveDeferredObjectiveDeadline } from './deadline';
export {
  buildValidSmartTaskCandidate,
  mapSmartTaskAppReason,
  parseSmartTaskCandidateRequest,
  parseSmartTaskQuickTargetsRequest,
} from './smartTaskCandidateRequest';
export { buildDeferredObjectivePolicyHorizon } from './policyHorizon';
export {
  previewDeferredObjectivePlan,
} from './planPreview';
export {
  estimateSmartTaskQuickTargets,
} from './smartTaskQuickTargets';
export type {
  DeferredObjectivePlanPreviewCandidate,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
export {
  ELIGIBILITY_ABANDON_GRACE_MS,
  TaskAllocationRoster,
} from './taskAllocationRoster';
export type {
  DeferredObjectiveDiagnostic,
  TaskEvaluationSource,
} from './diagnosticsBridge';
export type {
  DeferredObjectiveRescueMode,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
export type {
  DeferredObjective,
  DeferredObjectiveHorizonBucket,
  DeferredObjectiveHorizonPlan,
  DeferredObjectivePlannedBucket,
  DeferredObjectiveStep,
} from './types';
// Smart-task controller: the input-decoration stage the app wiring constructs
// and injects into the planner as `decorateDeferredObjectives`. The planner
// consumes the flat `DeferredDecorationBundle` it produces (see
// @pels/planner-types) and imports none of this subsystem. The admission
// appliers it owns stay internal (reached via ./admission directly).
export { DeferredObjectiveDecorationController } from './decorationController';
export { resolveModePreparationLeadMs } from './modePreparationLead';

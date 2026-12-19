/**
 * Change tracking for a plan rebuild. Extracted from `PlanService` (slice:
 * change detection) so the rebuild orchestration stays readable. Compares each
 * built plan with the previous one (`planChangeComparison.ts`), counts the
 * builds that changed anything as `changeGeneration`, and emits the deduped
 * structured plan-debug-summary event when it moves. It holds the previous
 * plan, which a published plan never mutates, so the comparison needs no copy
 * of it. Pure state holder: no actuation, no snapshot mutation.
 */
import { incPerfCounter } from '../utils/perfCounters';
import { getDebugEmitter, isDebugTopicEnabled } from '../logging/logger';
import {
  buildPlanDebugSummaryEvent,
  buildPlanDebugSummarySignatureFromEvent,
} from './planLogging';
import { planActionsEqual, planDetailsEqual } from './planChangeComparison';
import { normalizePlanMeta } from './planStatusHelpers';
import { jsonEquivalent } from '../utils/jsonEquivalent';
import type { DevicePlan, PlanChangeSet } from './planTypes';

const emitPlanDebug = getDebugEmitter('plan', 'plan');

type DebugSummaryState = {
  event: ReturnType<typeof buildPlanDebugSummaryEvent> | null;
  signature: string | null;
  changed: boolean;
  emitted: boolean;
};

function countPlanChanges(changes: PlanChangeSet): void {
  if (changes.actionChanged) {
    incPerfCounter('plan_rebuild_action_signature_changed_total');
  } else if (changes.detailChanged || changes.metaChanged) {
    incPerfCounter('plan_rebuild_reason_or_meta_only_changed_total');
    if (changes.detailChanged) {
      incPerfCounter('plan_rebuild_reason_or_state_only_changed_total');
    }
    if (changes.metaChanged) {
      incPerfCounter('plan_rebuild_meta_only_changed_total');
    }
  } else {
    incPerfCounter('plan_rebuild_no_change_total');
  }
}

export class PlanChangeTracker {
  private lastPlan: DevicePlan | null = null;
  // The meta as compared: its figures rounded to their status resolution.
  private lastNormalizedMeta: DevicePlan['meta'] | null = null;
  private changeGeneration = 0;
  private lastPlanDebugSummarySignature = '';

  track(plan: DevicePlan): PlanChangeSet {
    const last = this.lastPlan;
    const normalizedMeta = normalizePlanMeta(plan.meta);
    const actionChanged = last === null || !planActionsEqual(last, plan);
    const detailChanged = last === null || !planDetailsEqual(last, plan);
    const metaChanged = !jsonEquivalent(this.lastNormalizedMeta, normalizedMeta);
    const anyChanged = actionChanged || detailChanged || metaChanged;
    const debugSummaryState = this.resolveDebugSummaryState(plan, anyChanged);
    if (debugSummaryState.changed && debugSummaryState.event) {
      emitPlanDebug(debugSummaryState.event);
    }

    this.lastPlan = plan;
    this.lastNormalizedMeta = normalizedMeta;
    if (anyChanged) this.changeGeneration += 1;
    if (debugSummaryState.emitted && debugSummaryState.signature !== null) {
      this.lastPlanDebugSummarySignature = debugSummaryState.signature;
    }

    const changes = {
      changeGeneration: this.changeGeneration,
      actionChanged,
      detailChanged,
      metaChanged,
    };
    countPlanChanges(changes);
    return changes;
  }

  private resolveDebugSummaryState(plan: DevicePlan, anyChanged: boolean): DebugSummaryState {
    // Building the summary is the cost: skip it unless the topic is on.
    const shouldCheck = anyChanged && isDebugTopicEnabled('plan');
    if (!shouldCheck) {
      return { event: null, signature: null, changed: false, emitted: false };
    }
    const event = buildPlanDebugSummaryEvent(plan);
    const signature = buildPlanDebugSummarySignatureFromEvent(event);
    return {
      event,
      signature,
      changed: signature !== this.lastPlanDebugSummarySignature,
      emitted: true,
    };
  }
}

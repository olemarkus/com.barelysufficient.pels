/** Device-neutral facts recorded while a smart task owns delivery. */
export type TaskDeliveryCause =
  | 'capacity_limited' | 'budget_limited' | 'priority_limited'
  | 'device_not_accepting' | 'device_limit' | 'device_schedule' | 'control_pending'
  | 'control_failed' | 'uncontrolled' | 'observation_unavailable'
  | 'progress_unavailable' | 'rate_insufficient' | 'estimate_uncertain';

export type RecordedTaskDeliveryCause = TaskDeliveryCause | 'delivery_unfulfilled' | 'legacy_unrecorded';

export type TaskDeliveryControl =
  | { kind: 'permitted' }
  | { kind: 'restricted'; cause: TaskDeliveryCause }
  | { kind: 'pending' }
  | { kind: 'failed' }
  | { kind: 'uncontrolled' }
  | { kind: 'no_decision' };

export type TaskDeliveryBlocker<Cause = TaskDeliveryCause> = { kind: 'clear' } | { kind: 'blocked'; cause: Cause };
export type TaskDeliveryInterval = { fromMs: number; toMs: number; cause: RecordedTaskDeliveryCause };
export type TaskDeliveryExplanation =
  | { kind: 'legacy_unrecorded' }
  | {
    kind: 'recorded';
    primary: TaskDeliveryBlocker<RecordedTaskDeliveryCause>;
    contributors: RecordedTaskDeliveryCause[];
    intervals: TaskDeliveryInterval[];
  };

/** In-flight persistence carries evidence, never a restart-spanning power anchor. */
export type TaskDeliveryEvidence = {
  explanation: TaskDeliveryExplanation;
  energyIdle?: EnergyTaskIdleState;
  // `stopped` and `rechecking` keep a confirmed stop for the status without
  // freeing reservations; see `TaskNonDeliveryState` in lib/objectives.
  nonDelivery:
    | { kind: 'none' }
    | { kind: 'watching'; sinceMs: number }
    | { kind: 'confirmed'; sinceMs: number }
    | { kind: 'stopped'; sinceMs: number }
    | { kind: 'rechecking'; sinceMs: number };
};

/** An energy task's reversible response to an observed device-side stop. */
export type EnergyTaskIdleState =
  | { kind: 'accepted' }
  | { kind: 'uncertain' }
  | { kind: 'recovering'; startedKWh: number; previouslyAccepted: boolean }
  | { kind: 'reopened'; sinceMs: number };

/** Device-owned constraint independent of the task's unit or underlying control type. */
export type TaskDeviceConstraint =
  | { kind: 'none' }
  | { kind: 'limit_reached' }
  | { kind: 'self_stopped'; cause: 'device_not_accepting' | 'device_schedule' };

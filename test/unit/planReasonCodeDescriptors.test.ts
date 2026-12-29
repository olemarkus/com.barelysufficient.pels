import { PLAN_REASON_CODES, type PlanReasonCode } from '../../packages/shared-domain/src/planReasonSemantics';
import {
  PLAN_REASON_CODE_DESCRIPTORS,
  PLAN_REASON_CODES_BY_CLASS,
  PLAN_REASON_CODES_BY_PLANNED_STATE,
  type PlanReasonClass,
  type PlanReasonPlannedState,
} from '../../lib/planContract/planReasonCodeDescriptors';
import {
  allowsSteppedLoadKeepInvariantRestore,
  isCooldownBlockedReason,
  isDeferredRestoreBlockedReason,
  isRestoreAdmissionHoldReason,
  isSmartTaskHoldReason,
  resolveStarvationSuppressionSemantics,
} from '../../lib/planContract/planDecisionSemantics';
import type { DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';

// The classifications as the hand-kept tables held them before one descriptor
// per code replaced them, fixed here as literals: a change to any code's
// classification has to change this table too.
const EXPECTED_CLASSES: Record<PlanReasonClass, readonly string[]> = {
  restoreAdmissionHold: [
    'meter_settling', 'cooldown_restore', 'waiting_for_other_devices', 'reserved_for_start',
    'last_resort_above_limit',
  ],
  blocksDeferredRestore: [
    'activation_backoff', 'grid_import', 'phase_limit', 'capacity', 'meter_silent', 'meter_silent_hold',
    'cooldown_restore', 'cooldown_shedding', 'insufficient_headroom', 'end_of_hour_drain', 'meter_settling',
    'restore_pending', 'restore_throttled', 'shed_invariant', 'startup_stabilization', 'waiting_for_other_devices',
    'awaiting_solar_surplus', 'awaiting_pels_start', 'charge_target_reached', 'car_limit_reached', 'awaiting_battery_level',
    'car_current_range_unavailable', 'reserved_for_start', 'last_resort_above_limit',
  ],
  allowsSteppedKeepInvariantRestore: [
    'keep', 'restore_need',
  ],
  cooldownBlock: [
    'cooldown_shedding', 'cooldown_restore', 'meter_settling', 'restore_pending',
  ],
  smartTaskHold: [
    'deferred_objective_avoid', 'deferred_objective_departure', 'deferred_objective_satisfied',
    'deferred_objective_battery_discharge', 'deferred_objective_waiting_for_plan',
  ],
  waitingForPower: [
    'swap_pending', 'swapped_out', 'hourly_budget', 'daily_budget', 'end_of_hour_drain', 'shortfall',
    'cooldown_shedding', 'cooldown_restore', 'meter_settling', 'restore_pending', 'restore_throttled',
    'waiting_for_other_devices', 'insufficient_headroom', 'capacity', 'grid_import', 'phase_limit',
    'reserved_for_start',
  ],
  steppedFairnessExplainsOther: [
    'keep', 'shed_invariant', 'cooldown_shedding', 'meter_settling',
  ],
  steppedStepUpWait: [
    'keep', 'insufficient_headroom',
  ],
  steppedPowerHold: [
    'capacity', 'grid_import', 'phase_limit', 'daily_budget', 'insufficient_headroom', 'shortfall', 'swap_pending',
    'swapped_out',
  ],
};

const EXPECTED_PLANNED_STATES: Record<PlanReasonPlannedState, readonly string[]> = {
  keep: [
    'keep', 'meter_silent_hold', 'restore_need', 'cooldown_shedding', 'cooldown_restore', 'meter_settling',
    'restore_throttled', 'waiting_for_other_devices', 'activation_backoff', 'insufficient_headroom',
    'end_of_hour_drain', 'restore_pending', 'swap_pending', 'shed_invariant', 'reserved_for_start',
    'startup_stabilization', 'capacity_control_off', 'deferred_objective_waiting_for_plan',
  ],
  shed: [
    'grid_import', 'phase_limit', 'capacity', 'meter_silent', 'hourly_budget', 'daily_budget',
    'deferred_objective_avoid', 'deferred_objective_departure', 'deferred_objective_satisfied',
    'deferred_objective_battery_discharge', 'awaiting_solar_surplus', 'awaiting_pels_start', 'charge_target_reached', 'car_limit_reached',
    'awaiting_battery_level', 'car_current_range_unavailable', 'neutral_startup_hold', 'shortfall',
    'cooldown_shedding', 'cooldown_restore', 'meter_settling', 'restore_throttled', 'restore_pending',
    'waiting_for_other_devices', 'activation_backoff', 'insufficient_headroom', 'end_of_hour_drain', 'swap_pending',
    'swapped_out', 'reserved_for_start', 'last_resort_above_limit', 'startup_stabilization',
  ],
  inactive: [
    'inactive', 'meter_silent_hold', 'external_off_hold', 'awaiting_pels_start', 'charge_target_reached', 'car_limit_reached',
    'awaiting_battery_level', 'car_current_range_unavailable',
  ],
};

const EXPECTED_POSTURE_FLAGS: Record<string, readonly string[]> = {
  awaiting_solar_surplus: ['surplusOnly', 'surplusTracking'],
  external_off_hold: ['externalOffHoldActive'],
  awaiting_pels_start: ['startPolicyHoldActive'],
  charge_target_reached: ['chargeTargetHeld'],
  car_limit_reached: ['chargeTargetHeld'],
  awaiting_battery_level: ['chargeTargetHeld'],
  car_current_range_unavailable: ['carCurrentRangeHeld'],
};

const EXPECTED_STARVATION_PAUSE: Record<string, string> = {
  keep: 'keep',
  inactive: 'inactive',
  restore_need: 'restore',
  deferred_objective_avoid: 'deferred_objective_avoid',
  deferred_objective_departure: 'deferred_objective_departure',
  deferred_objective_satisfied: 'deferred_objective_satisfied',
  deferred_objective_battery_discharge: 'deferred_objective_battery_discharge',
  deferred_objective_waiting_for_plan: 'deferred_objective_waiting_for_plan',
  awaiting_solar_surplus: 'awaiting_solar_surplus',
  awaiting_pels_start: 'awaiting_pels_start',
};

const EXPECTED_STARVATION_COUNTING: Record<string, string> = {
  grid_import: 'capacity',
  phase_limit: 'capacity',
  capacity: 'capacity',
  daily_budget: 'daily_budget',
  hourly_budget: 'hourly_budget',
  shortfall: 'shortfall',
  swap_pending: 'swap_pending',
  swapped_out: 'swapped_out',
  insufficient_headroom: 'insufficient_headroom',
  end_of_hour_drain: 'insufficient_headroom',
  cooldown_shedding: 'cooldown',
  cooldown_restore: 'cooldown',
  meter_settling: 'cooldown',
  restore_pending: 'restore',
  waiting_for_other_devices: 'restore',
  restore_throttled: 'restore_throttled',
  activation_backoff: 'activation_backoff',
  reserved_for_start: 'reserved_for_start',
};

const ALL_CODES = Object.values(PLAN_REASON_CODES) as PlanReasonCode[];
const reasonWithCode = (code: PlanReasonCode): DeviceReason => ({ code } as DeviceReason);

describe('plan reason code descriptors', () => {
  it('classify all 41 codes', () => {
    expect(ALL_CODES).toHaveLength(41);
    expect(Object.keys(PLAN_REASON_CODE_DESCRIPTORS).sort()).toEqual([...ALL_CODES].sort());
  });

  const classes = Object.keys(EXPECTED_CLASSES) as PlanReasonClass[];
  it.each(classes)('derive the %s class the old table held', (reasonClass) => {
    for (const code of ALL_CODES) {
      expect({ code, member: PLAN_REASON_CODES_BY_CLASS[reasonClass].has(code) })
        .toEqual({ code, member: EXPECTED_CLASSES[reasonClass].includes(code) });
    }
  });

  it.each(['keep', 'shed', 'inactive'] as const)('derive the codes allowed in %s', (plannedState) => {
    expect([...PLAN_REASON_CODES_BY_PLANNED_STATE[plannedState]].sort())
      .toEqual([...EXPECTED_PLANNED_STATES[plannedState]].sort());
  });

  it('carry the posture flags and starvation the old tables held for every code', () => {
    for (const code of ALL_CODES) {
      const descriptor = PLAN_REASON_CODE_DESCRIPTORS[code];
      expect({ code, flags: descriptor.postureFlags }).toEqual({ code, flags: EXPECTED_POSTURE_FLAGS[code] ?? [] });
      const pauseReason = EXPECTED_STARVATION_PAUSE[code];
      const countingCause = EXPECTED_STARVATION_COUNTING[code];
      let expected: object = { state: 'none', countingCause: null, pauseReason: null };
      if (countingCause !== undefined) expected = { state: 'counting', countingCause, pauseReason: null };
      if (pauseReason !== undefined) expected = { state: 'paused', countingCause: null, pauseReason };
      expect({ code, semantics: resolveStarvationSuppressionSemantics(reasonWithCode(code)) })
        .toEqual({ code, semantics: expected });
    }
  });

  it('answer the decision predicates from the same classes', () => {
    for (const code of ALL_CODES) {
      const reason = reasonWithCode(code);
      expect({
        code,
        restoreAdmissionHold: isRestoreAdmissionHoldReason(reason),
        blocksDeferredRestore: isDeferredRestoreBlockedReason(reason),
        allowsSteppedKeepInvariantRestore: allowsSteppedLoadKeepInvariantRestore(reason),
        cooldownBlock: isCooldownBlockedReason(reason),
        smartTaskHold: isSmartTaskHoldReason(reason),
      }).toEqual({
        code,
        restoreAdmissionHold: EXPECTED_CLASSES.restoreAdmissionHold.includes(code),
        blocksDeferredRestore: EXPECTED_CLASSES.blocksDeferredRestore.includes(code),
        allowsSteppedKeepInvariantRestore: EXPECTED_CLASSES.allowsSteppedKeepInvariantRestore.includes(code),
        cooldownBlock: EXPECTED_CLASSES.cooldownBlock.includes(code),
        smartTaskHold: EXPECTED_CLASSES.smartTaskHold.includes(code),
      });
    }
  });
});

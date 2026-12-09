import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { PowerTrackerState } from '../../../packages/contracts/src/powerTrackerTypes';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import { isTemperatureControlDevice } from '../../../packages/shared-domain/src/temperatureDeviceKind';
import { resolveSustainableHeatingPowerKw } from '../sustainableHeatingPower';
import type { ObjectiveDeviceInput } from '../types';
import type { DeferredObjectiveKind } from './types';

const MATERIAL_RATE_CHANGE = 0.15;

export const isMaterialRateChange = (previous: number | null, current: number | null): boolean => (
  previous === null || current === null
    ? previous !== current : Math.abs(current - previous) / previous >= MATERIAL_RATE_CHANGE
);

const isNonSteppedHeatingTask = (
  device: ObjectiveDeviceInput | undefined, kind: DeferredObjectiveKind,
): device is ObjectiveDeviceInput => (
  kind === 'temperature' && device !== undefined && device.thermalDirection === 'heating'
  && isTemperatureControlDevice(device) && !isEvDevice(device) && !device.steppedLoadProfile
  && !device.steppedLadderMissing && !device.permittedChargingEnvelopes
);

/** A learned duty cycle can size an eligible temperature task's delivery only. */
export const resolveTaskHeatingPowerKw = (
  device: ObjectiveDeviceInput | undefined, kind: DeferredObjectiveKind, tracker: PowerTrackerState, nowMs: number,
): number | null => (
  isNonSteppedHeatingTask(device, kind) ? resolveSustainableHeatingPowerKw(tracker, device.id, nowMs) : null
);

/** The speed used when the heating booking was allocated, independent of live profile changes. */
export const bookedHeatingPowerKw = (
  device: ObjectiveDeviceInput | undefined, kind: DeferredObjectiveKind, planningSpeedKw: number | null | undefined,
): number | null => (
  isNonSteppedHeatingTask(device, kind) ? planningSpeedKw ?? null : null
);

/** A saved booking sized below its peak carries evidence of derated delivery. */
export const bookedBelowPeak = (revision: DeferredObjectiveActivePlanRevisionV1 | undefined): boolean => {
  const speed = revision?.planningSpeedKw;
  return speed !== undefined && revision?.hours.some((hour) => (hour.plannedAdmissionPowerKw ?? 0) > speed) === true;
};

/** A material delivery change needs a revision even within the same booked hours. */
export const hasHeatingDeliveryRateChanged = (
  current: DeferredObjectiveActivePlanRevisionV1 | undefined,
  currentHeatingPowerKw: number | null,
  planningSpeedKw: number | null,
): boolean => {
  const previousSpeed = current?.planningSpeedKw;
  if (previousSpeed === undefined || planningSpeedKw === null) return false;
  const usedLearnedPower = currentHeatingPowerKw === planningSpeedKw || bookedBelowPeak(current);
  return usedLearnedPower && isMaterialRateChange(previousSpeed, planningSpeedKw);
};

/** Compare the delivery each learned limit would give the allocator. */
export const isMaterialHeatingPowerChange = (
  device: ObjectiveDeviceInput | undefined, previous: number | null, current: number | null,
): boolean => {
  if (device === undefined || previous === current) return false;
  const baseline = device.planningPowerKw ?? resolveObjectiveRunningPowerKw(device);
  return isMaterialRateChange(Math.min(previous ?? baseline, baseline), Math.min(current ?? baseline, baseline));
};

/**
 * Resolves the calibrated power for a stepped-load device's step, falling back
 * to the step's nameplate power when the calibration store has no confident
 * observation for the pair. The bucket
 * allocator consumes this value via {@link DeferredObjectiveStep.usefulPowerKw},
 * so capping at nameplate prevents an over-delivering observation from
 * making horizon plans optimistic; flooring at zero keeps malformed input
 * from corrupting the allocator.
 *
 * Delivery only. Fitting the rung into capacity room reads
 * {@link DeferredObjectiveStep.admissionPowerKw}, which is the nameplate
 * (`objectiveSteps.ts`): a learned figure can sit well below what the rung draws.
 */
export function resolveStepDeliveryUsefulKw(
  device: ObjectiveDeviceInput,
  stepId: string,
  nameplateKw: number,
  sustainableHeatingPowerKw: number | null = null,
): number {
  // The producer (`lib/planInput.buildStepPowerCalibrationView`) already capped each
  // entry at nameplate, so callers here only fall back to nameplate when no
  // calibration entry exists or the stored value is unusable.
  const calibrated = device.stepPowerCalibration?.[stepId];
  const usefulPowerKw = typeof calibrated === 'number' && Number.isFinite(calibrated) && calibrated >= 0
    ? calibrated : Math.max(0, nameplateKw);
  return Math.min(usefulPowerKw, sustainableHeatingPowerKw ?? usefulPowerKw);
}

/**
 * Running power uses live draw while the device is actively drawing.
 *
 * A thermal device's planning speed is "how fast can this thing deliver energy",
 * and its live draw only answers that mid-cycle. An idle panel heater reporting a
 * few watts of standby would otherwise win the candidate ladder outright and give
 * a planning speed of 0.003 kW — turning a schedulable task into one that needs
 * hundreds of hours.
 *
 * This used to be handled upstream, by the resolver dropping any reading at or
 * below `MIN_SIGNIFICANT_POWER_W`. That floor is gone (it made a real 3 W draw
 * indistinguishable from "no meter", which is what licensed rated-power
 * substitution), so the question "is it drawing enough to time against?" is asked
 * here instead — where it is actually being asked — using the same
 * actively-drawing threshold the admission path uses.
 */
// Duplicated from `MIN_ACTIVE_MEASURED_POWER_KW` in `lib/observer/observedPower.ts`
// rather than imported: `lib/objectives` may not depend on `lib/observer`
// (`no-objectives-to-peer-except-power`). Keep the two in step — they answer the
// same question, "is this device drawing or merely idling".
//
// Distinct from `MIN_CREDIBLE_DEVICE_POWER_KW` (5 W) in `lib/objectives/samples.ts`,
// which asks a different question — "is this reading real enough to learn from" —
// and is deliberately an order of magnitude lower.
const ACTIVELY_DRAWING_MIN_KW = 0.05;

export const resolveObjectiveRunningPowerKw = (device: ObjectiveDeviceInput): number => (
  device.currentDrawKw > ACTIVELY_DRAWING_MIN_KW ? device.currentDrawKw : device.expectedPowerKw
);

import type { BucketRoom, DeferredObjectiveStep } from './types';
import { compareTextByCodeUnits } from '../../../packages/shared-domain/src/textOrder';

// Sanitise a rung's grid draw. Not a resolution — `DeferredObjectiveStep` requires
// the field and both producers set it — but this is a normalizer, and it already
// declines to trust `usefulPowerKw`'s type either (see the finiteness filter below).
// A junk value falls back to useful power, the right reading for a resistive load
// where draw and delivery are the same thing. Deliberately not exported: consumers
// read the field flat, and re-running this downstream is what made a value the
// producer had already decided look like every caller's problem.
const sanitizeStepAdmissionPowerKw = (step: DeferredObjectiveStep): number => (
  Number.isFinite(step.admissionPowerKw) && step.admissionPowerKw >= 0
    ? step.admissionPowerKw
    : step.usefulPowerKw
);

export const normalizeObjectiveSteps = (
  steps: readonly DeferredObjectiveStep[],
): DeferredObjectiveStep[] => (
  steps
    .filter((step) => (
      typeof step.id === 'string'
      && step.id.trim() !== ''
      && Number.isFinite(step.usefulPowerKw)
      && step.usefulPowerKw >= 0
    ))
    .map((step) => ({
      id: step.id.trim(),
      usefulPowerKw: step.usefulPowerKw,
      admissionPowerKw: sanitizeStepAdmissionPowerKw(step),
    }))
    .sort((left, right) => left.usefulPowerKw - right.usefulPowerKw || compareTextByCodeUnits(left.id, right.id))
);

// A forecast limits both commitment and feasibility. Without one, a commitment
// stays at the floor while a feasibility probe may try the top rung. The
// bucket energy bound still applies when even the floor exceeds the forecast.
export const resolveHighestStepWithinHeadroom = (
  activeSteps: readonly [DeferredObjectiveStep, ...DeferredObjectiveStep[]],
  room: BucketRoom,
  withoutForecast: DeferredObjectiveStep,
  reserveKw = 0,
): DeferredObjectiveStep => {
  if (room.kind !== 'forecast') return withoutForecast;
  const forecastKw = Math.max(0, room.kw - reserveKw);
  let fitting: DeferredObjectiveStep = activeSteps[0];
  for (const step of activeSteps) {
    if (step.admissionPowerKw <= forecastKw) fitting = step;
  }
  return fitting;
};

export const getActiveObjectiveSteps = (
  steps: DeferredObjectiveStep[],
): DeferredObjectiveStep[] => (
  steps.filter((step) => step.usefulPowerKw > 0)
);

export const selectMinimumStepForEnergy = (
  steps: DeferredObjectiveStep[],
  energyKWh: number,
  durationHours: number,
  epsilonKWh: number,
): DeferredObjectiveStep | null => {
  // Positive booked energy always needs an active step, even in the last
  // seconds of a bucket. Epsilon only tolerates a small delivery shortfall.
  if (energyKWh <= 0 || durationHours <= 0) return null;
  const activeSteps = getActiveObjectiveSteps(steps);
  for (const step of activeSteps) {
    if ((step.usefulPowerKw * durationHours) + epsilonKWh >= energyKWh) {
      return step;
    }
  }
  return activeSteps.at(-1) ?? null;
};

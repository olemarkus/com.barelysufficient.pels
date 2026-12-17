import type { SteppedLoadProfile, SteppedLoadStep } from '../../packages/contracts/src/types';
import type { PlanInputDevice } from './planTypes';
import {
  getSteppedLoadHighestStep, getSteppedLoadStep, isSteppedLoadOffStep, sortSteppedLoadSteps,
} from '../../packages/shared-domain/src/deviceControlProfiles';

/**
 * Step-axis "is this device parked at its off step?" — eligibility-free, kind-free.
 * For a step-only stepper (no binary handle, so no `currentOn`), this is the
 * authoritative off-state. Returns false when there is no profile or no resolved
 * step (the step axis can't answer), so callers treat "unknown step" as not-off.
 */
export const isSteppedDeviceAtOffStep = (
  device: { steppedLoadProfile?: SteppedLoadProfile; selectedStepId?: string },
): boolean => {
  const { steppedLoadProfile: profile, selectedStepId } = device;
  if (!profile || selectedStepId === undefined) return false;
  const step = getSteppedLoadStep(profile, selectedStepId);
  return step ? isSteppedLoadOffStep(profile, step.id) : false;
};

/**
 * Step-axis "is this device parked at an ACTIVE step?" — the exact mirror of
 * {@link isSteppedDeviceAtOffStep}. An unknown/invalid step answers false to
 * BOTH (the step axis can't decide — old `isObservedOn`/`isObservedOff` returned
 * neither), so the two partition cleanly: off / active / unknown.
 */
export const isSteppedDeviceAtActiveStep = (
  device: { steppedLoadProfile?: SteppedLoadProfile; selectedStepId?: string },
): boolean => {
  const { steppedLoadProfile: profile, selectedStepId } = device;
  if (!profile || selectedStepId === undefined) return false;
  const step = getSteppedLoadStep(profile, selectedStepId);
  return step ? !isSteppedLoadOffStep(profile, step.id) : false;
};

export type MaximumStep = Pick<PlanInputDevice, 'maximumStepId' | 'maximumStepPowerW'>;

export const hasMaximumStep = (device: MaximumStep): boolean => (
  device.maximumStepId !== undefined || device.maximumStepPowerW !== undefined
);

/** The highest available rung within the accepted ID and physical power ceiling. */
export function resolveHighestPermittedStep(
  device: { steppedLoadProfile: SteppedLoadProfile } & MaximumStep,
): SteppedLoadStep | null {
  const { steppedLoadProfile: profile, maximumStepId, maximumStepPowerW } = device;
  if (!hasMaximumStep(device)) return getSteppedLoadHighestStep(profile);
  const known = maximumStepId === undefined ? null : getSteppedLoadStep(profile, maximumStepId);
  if (known && known.planningPowerW <= (maximumStepPowerW ?? Infinity)) return known;
  // A missing ID supplies no power bound. Without a physical bound, stop.
  const permittedW = maximumStepPowerW ?? 0;
  return sortSteppedLoadSteps(profile.steps).filter((step) => step.planningPowerW <= permittedW).at(-1) ?? null;
}

import { MAX_MODE_PREPARATION_LEAD_MS } from '../../ports/modePreparation';
import type { ObjectiveProfiles, ObjectiveProfileSubject } from '../profileLadder';
import type { ObjectiveDeviceSource } from '../types';
import { resolveObjectiveDeviceInputs } from '../types';
import { resolvePlanningSpeedKw } from './planningSpeed';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { resolveProfileEnergy, selectLearnedRate } from './profileEnergyResolution';

const HOUR_MS = 3_600_000;

export const MODE_PREPARATION_FALLBACK_LEAD_MS = 2 * HOUR_MS;

export const readModePreparationHeatingRate = (
  profiles: ObjectiveProfiles, subject: ObjectiveProfileSubject,
): number | null => selectLearnedRate(profiles, subject, 'increasing')?.kwhPerUnit.mean ?? null;

/** The heating profile and delivery speed shared with Smart tasks. */
export function resolveModePreparationLeadMs(
  tracker: ObjectiveProfiles,
  device: ObjectiveDeviceSource,
  fromC: number,
  targetC: number,
  nowMs: number,
): number {
  const [objectiveDevice] = resolveObjectiveDeviceInputs([device], () => 'heating');
  const speedKw = resolvePlanningSpeedKw(
    objectiveDevice, resolveTaskHeatingPowerKw(objectiveDevice, 'temperature', tracker, nowMs),
  );
  if (speedKw === null) return MODE_PREPARATION_FALLBACK_LEAD_MS;
  const { energyNeededKWh } = resolveProfileEnergy(
    tracker, { deviceId: device.id, carId: null }, 'temperature', 'soft',
    targetC - fromC, 'increasing', fromC,
  );
  if (energyNeededKWh === null) return MODE_PREPARATION_FALLBACK_LEAD_MS;
  return Math.min(MAX_MODE_PREPARATION_LEAD_MS, (energyNeededKWh / speedKw + 0.5) * HOUR_MS);
}

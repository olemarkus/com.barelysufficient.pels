import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';

const NONE: SettingsUiPhaseLoad = { state: 'none' };

type MeasuredCurrent = NonNullable<Extract<SettingsUiPhaseLoad, { state: 'none' }>['measuredCurrent']>;

const classifyMeasuredCurrent = (value: unknown): MeasuredCurrent | null => {
  if (!isUnknownRecord(value)) return null;
  const { phase, amps, atMs } = value;
  if (phase !== 'L1' && phase !== 'L2' && phase !== 'L3') return null;
  return typeof amps === 'number' && Number.isFinite(amps) && amps >= 0
    && typeof atMs === 'number' && Number.isFinite(atMs)
    ? { phase, amps, atMs } : null;
};

const classifyNoPhases = (value: Record<string, unknown>): SettingsUiPhaseLoad => {
  if (!Array.isArray(value.meterCapabilityIds)) return NONE;
  const measuredCurrent = value.phasesRecognised === true ? classifyMeasuredCurrent(value.measuredCurrent) : null;
  return {
    state: 'none',
    meterCapabilityIds: value.meterCapabilityIds.filter((id): id is string => typeof id === 'string'),
    ...(value.phasesRecognised === true ? { phasesRecognised: true } : {}),
    ...(measuredCurrent === null ? {} : { measuredCurrent }),
    ...(value.powerOnly === true ? { powerOnly: true } : {}),
  };
};

/** Re-validate the runtime's phase load at the browser boundary; anything else shows no phases. */
export const classifyPhaseLoad = (value: unknown): SettingsUiPhaseLoad => {
  if (isUnknownRecord(value) && value.state === 'none') return classifyNoPhases(value);
  if (!isUnknownRecord(value) || value.state !== 'phases' || !Array.isArray(value.phases)) return NONE;
  const { fuseAmps } = value;
  if (typeof fuseAmps !== 'number' || !Number.isFinite(fuseAmps) || fuseAmps <= 0) return NONE;
  const phases = value.phases.flatMap((entry: unknown) => (
    isUnknownRecord(entry) && typeof entry.phase === 'string'
    && typeof entry.amps === 'number' && Number.isFinite(entry.amps)
      ? [{
        phase: entry.phase,
        amps: entry.amps,
        ...(entry.exporting === true ? { exporting: true as const } : {}),
      }] : []
  ));
  if (phases.length !== 3) return NONE;
  const ids = Array.isArray(value.meterCapabilityIds)
    ? value.meterCapabilityIds.filter((id): id is string => typeof id === 'string') : [];
  const powerOnly = value.powerOnly === true ? { powerOnly: true as const } : {};
  return { state: 'phases', fuseAmps, phases, ...powerOnly, ...(ids.length > 0 ? { meterCapabilityIds: ids } : {}) };
};

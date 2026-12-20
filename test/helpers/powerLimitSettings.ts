import type { GridImportCeiling, PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import type { DeferredObjectivePowerLimit } from '../../lib/objectives/deferredObjectives/types';

/** The whole-home grid ceiling a Grid import limit sets alone, with no Main fuse: on at `limitKw`, or off. */
export const gridLimitCeiling = (limitKw: number | null): GridImportCeiling => (
  limitKw === null ? { kind: 'off' } : { kind: 'on', limitKw, source: 'grid_import_limit' }
);

/** `settings` with the Grid import limit changed, and the ceiling it sets with no Main fuse. */
export const withGridImportLimit = <T extends PowerLimitSettings>(settings: T, limitKw: number | null): T => ({
  ...settings, gridImportLimitKw: limitKw, gridImportCeiling: gridLimitCeiling(limitKw),
});

/**
 * Capacity limit on, grid import limit off, hourly period: every install before
 * the grid import limit existed. Its planning ceiling is `limitKw - marginKw`.
 */
export const capacityOnlyPowerLimits = (limitKw: number, marginKw = 0): PowerLimitSettings => ({
  capacityEnabled: true,
  gridImportLimitKw: null,
  gridImportCeiling: { kind: 'off' },
  limitKw,
  marginKw,
  periodMinutes: 60,
});

/**
 * The same capacity scalars with the switches set explicitly, for specs that
 * cover Capacity limit off and the grid import limit. The scalars stay
 * persisted while Capacity limit is off, so they are still supplied.
 */
export const powerLimits = (
  capacity: { enabled: boolean; limitKw: number; marginKw: number },
  gridImportLimitKw: number | null,
): PowerLimitSettings => ({
  capacityEnabled: capacity.enabled,
  gridImportLimitKw,
  gridImportCeiling: gridLimitCeiling(gridImportLimitKw),
  limitKw: capacity.limitKw,
  marginKw: capacity.marginKw,
  periodMinutes: 60,
});

/**
 * A smart-task horizon under Capacity limit alone: limited, with no instantaneous
 * admission ceiling. The horizon every planner spec ran under before the grid
 * import limit existed.
 */
export const CAPACITY_ONLY_HORIZON_LIMIT: DeferredObjectivePowerLimit = { kind: 'limited', admissionCeilingKw: null };

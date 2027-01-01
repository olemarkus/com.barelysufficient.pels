import type { ActiveGridImportCeiling } from '../../../contracts/src/capacitySettings.ts';
import { POWER_LIMIT_NAME } from '../../../shared-domain/src/powerLimitNames.ts';
import { gridImportCeilingAxis } from '../../../shared-domain/src/settings/powerLimits.ts';

/** The setting that holds the whole-home import ceiling, inside a sentence: `main fuse` or `grid import limit`. */
export const gridImportCeilingName = (ceiling: ActiveGridImportCeiling): string => (
  POWER_LIMIT_NAME[gridImportCeilingAxis(ceiling)]
);

/** The same name as a label: `Main fuse` or `Grid import limit`. */
export const gridImportCeilingLabel = (ceiling: ActiveGridImportCeiling): string => {
  const name = gridImportCeilingName(ceiling);
  return name.charAt(0).toUpperCase() + name.slice(1);
};

import type { ActiveGridImportCeiling, PowerLimitAxis } from '../../contracts/src/capacitySettings';
import { gridImportCeilingAxis } from './settings/powerLimits';

/**
 * A power limit by the name the owner set it under, for use inside a sentence
 * (`notes/ui-terminology.md`): copy that blames a limit names the one that sets
 * the ceiling, Main fuse included.
 */
export const POWER_LIMIT_NAME: Record<PowerLimitAxis, string> = {
  capacity: 'peak demand target',
  grid: 'grid import limit',
  main_fuse: 'main fuse',
};

/** The setting that holds the whole-home import ceiling, inside a sentence: `main fuse` or `grid import limit`. */
export const gridImportCeilingName = (ceiling: ActiveGridImportCeiling): string => (
  POWER_LIMIT_NAME[gridImportCeilingAxis(ceiling)]
);

/** The same name as a label: `Main fuse` or `Grid import limit`. */
export const gridImportCeilingLabel = (ceiling: ActiveGridImportCeiling): string => {
  const name = gridImportCeilingName(ceiling);
  return name.charAt(0).toUpperCase() + name.slice(1);
};

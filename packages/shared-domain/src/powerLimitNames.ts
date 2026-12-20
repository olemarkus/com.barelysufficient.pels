import type { PowerLimitAxis } from '../../contracts/src/capacitySettings';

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

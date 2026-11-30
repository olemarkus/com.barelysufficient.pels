import type { MainFuse } from '../../packages/contracts/src/capacitySettings';
import { mainFuseTotalKw } from '../../packages/shared-domain/src/settings/mainFuse';

export type ActiveGridImportCeiling = {
  kind: 'on';
  limitKw: number;
  source: 'grid_import_limit' | 'main_fuse' | 'both';
};

export type GridImportCeiling = { kind: 'off' } | ActiveGridImportCeiling;

/** The lower enabled whole-home ceiling. Both settings bind when they are equal. */
export function resolveGridImportCeiling(configuredKw: number | null, fuse: MainFuse): GridImportCeiling {
  if (fuse.kind === 'off') {
    return configuredKw === null
      ? { kind: 'off' }
      : { kind: 'on', limitKw: configuredKw, source: 'grid_import_limit' };
  }
  const fuseKw = mainFuseTotalKw(fuse);
  if (configuredKw === null || fuseKw < configuredKw) {
    return { kind: 'on', limitKw: fuseKw, source: 'main_fuse' };
  }
  return { kind: 'on', limitKw: configuredKw, source: configuredKw === fuseKw ? 'both' : 'grid_import_limit' };
}

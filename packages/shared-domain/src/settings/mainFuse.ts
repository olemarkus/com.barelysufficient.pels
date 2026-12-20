import type { GridImportCeiling, MainFuse, MainFuseSupply } from '../../../contracts/src/capacitySettings';
import { isFiniteNumber } from '../numberGuards';
import type { PowerLimitControlRead } from './powerLimits';

const NOMINAL_PHASE_VOLTAGE_V = 230;
const MIN_MAIN_FUSE_AMPS = 6;
const MAX_MAIN_FUSE_AMPS = 250;
export const MAIN_FUSE_OFF = 'off';

const WIRE_FACTOR: Record<MainFuseSupply, number> = {
  one_phase: 1,
  three_phase_neutral: 3,
  // Three wires at 230 V between them: line current flows at sqrt(3) x 230 V.
  three_phase_no_neutral: Math.sqrt(3),
};

export const isMainFuseSupply = (value: unknown): value is MainFuseSupply => (
  value === 'one_phase' || value === 'three_phase_neutral' || value === 'three_phase_no_neutral'
);

export const isValidMainFuseAmps = (value: unknown): value is number => (
  isFiniteNumber(value) && value >= MIN_MAIN_FUSE_AMPS && value <= MAX_MAIN_FUSE_AMPS
);

/**
 * The main fuse pair, resolved together because a supply is only usable with a
 * valid size. Off keeps whatever size is stored without using it. Malformed is
 * a fact about the read: the reader decides what it means.
 */
export function resolveMainFuseSetting(supply: unknown, amps: unknown): PowerLimitControlRead<MainFuse> {
  if (supply === MAIN_FUSE_OFF) return { state: 'resolved', value: { kind: 'off' } };
  if (!isMainFuseSupply(supply) || !isValidMainFuseAmps(amps)) return { state: 'malformed' };
  return { state: 'resolved', value: { kind: 'on', supply, amps } };
}

/** What the whole connection carries at this fuse, kW. */
export const mainFuseTotalKw = (fuse: Extract<MainFuse, { kind: 'on' }>): number => (
  WIRE_FACTOR[fuse.supply] * NOMINAL_PHASE_VOLTAGE_V * fuse.amps / 1000
);

/**
 * The lower enabled whole-home ceiling on grid import, from the owner's Grid
 * import limit (`null` while off) and Main fuse. Both bind when they are equal.
 */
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

/** Share of the fuse a phase is held to: closer with measured current, since power alone understates it. */
const PHASE_TARGET_SHARE_WITH_CURRENT = 0.95;
const PHASE_TARGET_SHARE_POWER_ONLY = 0.90;

/** What PELS holds one phase to, kW. */
export const mainFusePhaseTargetKw = (amps: number, reportsCurrent: boolean): number => (
  amps * NOMINAL_PHASE_VOLTAGE_V
    * (reportsCurrent ? PHASE_TARGET_SHARE_WITH_CURRENT : PHASE_TARGET_SHARE_POWER_ONLY) / 1000
);

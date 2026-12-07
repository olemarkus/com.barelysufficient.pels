import type { CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { resolveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';

type GoteborgStatus = Extract<CapacityTariffStatus, { kind: 'goteborg' }>;

const isEpochMs = (value: unknown): value is number => isFiniteNumber(value) && Math.abs(value) <= 8.64e15;

const classifyTransition = (value: unknown): GoteborgStatus['nextTransition'] | undefined => {
  if (value === null) return null;
  if (!isUnknownRecord(value) || !isEpochMs(value.atMs)
    || !isFiniteNumber(value.limitKw) || value.limitKw <= 0) return undefined;
  return { atMs: value.atMs, limitKw: value.limitKw };
};

const classifyCoverage = (value: unknown): GoteborgStatus['coverage'] | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  if (value.kind === 'uncovered') return { kind: 'uncovered' };
  if (value.kind === 'covered' && isEpochMs(value.endsAtMs)) return { kind: 'covered', endsAtMs: value.endsAtMs };
  return undefined;
};

/** Classify the runtime's tariff read at the transport boundary. */
export const classifyCapacityTariffStatus = (value: unknown): CapacityTariffStatus | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  if (value.kind === 'none') return { kind: 'none' };
  if (value.kind !== 'goteborg' || !isFiniteNumber(value.currentLimitKw) || value.currentLimitKw <= 0) return undefined;
  const selection = resolveCapacityTariffSelection(value.selection);
  const nextTransition = classifyTransition(value.nextTransition);
  const coverage = classifyCoverage(value.coverage);
  if (selection?.kind !== 'goteborg' || nextTransition === undefined || coverage === undefined) return undefined;
  return { kind: 'goteborg', selection, currentLimitKw: value.currentLimitKw, nextTransition, coverage };
};

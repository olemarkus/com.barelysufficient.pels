import type { SteppedLoadStep } from '../../packages/contracts/src/types';

/** Let the physical charger hold a car's charging limit at an already decided step. */
export type ChargerCurrentHandoff = {
  kind: 'charger_current_handoff';
  deviceId: string;
  step: SteppedLoadStep;
  /** Draw already included in the plan's meter sample. The plan admitted the rest of the rung. */
  accountedDrawKw: number;
};

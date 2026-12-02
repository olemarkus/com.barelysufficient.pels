import type { EvDischargeHoldLane } from '../ports/evDischargeHold';

export type MainDischargeHold = EvDischargeHoldLane & { start(): void; stop(): void };

export function bindMainDischargeHold(
  lane: MainDischargeHold,
  isPlanFenced: () => boolean,
  hasLiveMeter: () => boolean,
): EvDischargeHoldLane {
  return {
    hasWork: (hold) => (!hold || !isPlanFenced()) && lane.hasWork(hold),
    apply: (hold, canHold) => {
      if (hold && isPlanFenced()) return;
      // The accepted intent outlives the reconcile that produced it. Keep its
      // authorization live between reconciles and through the cloud request.
      lane.apply(hold, () => canHold() && hasLiveMeter());
    },
  };
}

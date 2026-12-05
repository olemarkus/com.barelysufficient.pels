import type { PriceOptimizationConfig } from '../../../contracts/src/priceOptimizationSettings.ts';
import { DEFAULT_SURPLUS_LIFT_C } from '../../../shared-domain/src/settings/priceOptimization.ts';

// A small, lopsided default: a little warmer in cheap hours stores heat and is
// hardly noticed, while a cooler room in expensive hours is what owners feel.
export const DEFAULT_PRICE_OPTIMIZATION_CONFIG: PriceOptimizationConfig = {
  enabled: false,
  cheapDelta: 3,
  expensiveDelta: -1,
  priceConfigured: false,
  surplusWilling: false,
  surplusDelta: DEFAULT_SURPLUS_LIFT_C,
  gridWhenPanelsStop: false,
};

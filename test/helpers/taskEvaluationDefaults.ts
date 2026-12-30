// Baseline household for hand-built evaluation sources. Tests override the
// readers relevant to their scenario, just as runtime supplies all of them.
export const taskReaderDefaults = {
  getPlanPriceCostDisplay: () => ({ unit: '', divisor: 1 }),
  getEnergyIdleState: () => undefined,
  hasClaimedPeriod: () => false,
  getDeviceConstraint: () => ({ kind: 'none' as const }),
  // No history: a lower-ranked device keeps its maximum step.
  deviceHourlyEnergy: { read: () => ({ kind: 'insufficient_history' as const }) },
};

export const taskSourceDefaults = {
  ...taskReaderDefaults,
  taskAddsModeDemand: () => false,
  isCurrentPreparation: () => true,
  readPreparationGoals: () => undefined,
  getOperatingMode: () => ({ mode: 'metered' as const, generation: 0 }),
  getNativeTaskPriceRevision: () => 'initial',
  getChargingPhaseControl: () => ({ kind: 'unsupported' as const }),
};

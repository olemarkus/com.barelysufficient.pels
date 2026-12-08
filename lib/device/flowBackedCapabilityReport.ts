/** Outcome of accepting a Flow capability report. Transport owns publication. */
export type FlowBackedCapabilityReportOutcome = {
  kind: 'state_changed' | 'freshness_only' | 'noop';
  valueChanged: boolean;
  freshnessAdvanced: boolean;
};

import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import type { DeviceCapabilityMap } from '../managerControl';
import { EV_SOC_CAPABILITY_ID } from './stateOfCharge';

/** The car battery level a Flow last reported for a charger ("Report EV charger battery level"). */
export type FlowBatteryReport = { percent: number; reportedAt: number };

/** The last report of each charger a Flow has reported for. */
export type FlowBatteryReportsByCharger = Readonly<Record<string, FlowBatteryReport>>;

/** Reads the stored reports. An entry that is not a dated percentage is left out. */
export function parseFlowBatteryReports(stored: Record<string, unknown>): FlowBatteryReportsByCharger {
  return Object.fromEntries(Object.entries(stored).flatMap(([chargerId, entry]) => {
    const report = isUnknownRecord(entry) ? parseFlowBatteryReport(entry[EV_SOC_CAPABILITY_ID]) : undefined;
    return report ? [[chargerId, report]] : [];
  }));
}

/** The stored shape of the reports: by device, then by the capability reported. */
export function toStoredFlowBatteryReports(reports: FlowBatteryReportsByCharger): Record<string, unknown> {
  return Object.fromEntries(Object.entries(reports).map(([chargerId, { percent, reportedAt }]) => (
    [chargerId, { [EV_SOC_CAPABILITY_ID]: { value: percent, reportedAt, source: 'flow' } }]
  )));
}

/** Adds the reported level to a charger that has no battery level of its own. */
export function withFlowBatteryLevel(
  capabilities: readonly string[],
  capabilityObj: DeviceCapabilityMap,
  report: FlowBatteryReport | undefined,
): { capabilities: string[]; capabilityObj: DeviceCapabilityMap } {
  if (!report || capabilities.includes(EV_SOC_CAPABILITY_ID)) {
    return { capabilities: [...capabilities], capabilityObj: { ...capabilityObj } };
  }
  return {
    capabilities: [...capabilities, EV_SOC_CAPABILITY_ID],
    capabilityObj: {
      ...capabilityObj,
      [EV_SOC_CAPABILITY_ID]: { value: report.percent, lastUpdated: report.reportedAt },
    },
  };
}

function parseFlowBatteryReport(entry: unknown): FlowBatteryReport | undefined {
  if (!isUnknownRecord(entry) || entry.source !== 'flow') return undefined;
  const { value } = entry;
  const reportedAt = Number(entry.reportedAt);
  if (!Number.isFinite(reportedAt) || reportedAt <= 0) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return { percent: value, reportedAt };
}

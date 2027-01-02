import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getComponentLogger } from '../logging/logger';
import { isAbsentSetting } from '../utils/settingsKeyList';
import { FLOW_REPORTED_DEVICE_CAPABILITIES } from '../utils/settingsKeys';
import type { SettingsPort } from '../ports/homeyRuntime';
import {
  parseFlowBatteryReports,
  toStoredFlowBatteryReports,
  type FlowBatteryReport,
  type FlowBatteryReportsByCharger,
} from './transport/flowBatteryReport';

const logger = getComponentLogger('devices');

/**
 * The car battery levels Flows report for chargers that publish none, kept
 * across a restart. This store is the setting's only reader and writer. It
 * reads the key once and holds it; a key listed but unreadable is read again on
 * the next use and never overwritten meanwhile.
 */
export class FlowBatteryReports {
  private reports: FlowBatteryReportsByCharger = {};
  private storedRead = false;

  constructor(private readonly settings: Pick<SettingsPort, 'get' | 'getKeys' | 'set'>) {}

  /** The level a Flow last reported for a charger, or nothing when none has. */
  lastReport(chargerId: string): FlowBatteryReport | undefined {
    this.readStored();
    return this.reports[chargerId];
  }

  report(chargerId: string, percent: number, now: number): FlowBatteryReport {
    const report = { percent, reportedAt: Math.max(this.lastReport(chargerId)?.reportedAt ?? 0, now) };
    this.reports = { ...this.reports, [chargerId]: report };
    if (this.storedRead) this.save();
    return report;
  }

  /** A failed write costs the report at the next restart, not the level now. */
  private save(): void {
    try {
      this.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, toStoredFlowBatteryReports(this.reports));
    } catch (error) {
      logger.error({ event: 'flow_battery_reports_write_failed', err: error });
    }
  }

  /** A report made while the setting was unreadable is newer than the stored one. */
  private readStored(): void {
    if (this.storedRead) return;
    const stored = readStoredReports(this.settings);
    if (!stored) return;
    this.reports = { ...stored, ...this.reports };
    this.storedRead = true;
  }
}

function readStoredReports(settings: Pick<SettingsPort, 'get' | 'getKeys'>): FlowBatteryReportsByCharger | null {
  try {
    const raw = settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES);
    if (isUnknownRecord(raw)) return parseFlowBatteryReports(raw);
    return isAbsentSetting(settings, FLOW_REPORTED_DEVICE_CAPABILITIES, raw) ? {} : null;
  } catch {
    return null;
  }
}

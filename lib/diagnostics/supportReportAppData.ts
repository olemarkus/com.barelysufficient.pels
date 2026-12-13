import type { SupportReportSection, SupportReportValue } from '../../packages/contracts/src/supportReport';
import type { RetainedRawDevices } from '../device/transport/transportSnapshotStore';
import type { UserdataTableSizes } from '../store/userdataTableSizes';
import type { SettingsSizes } from './settingsSizes';
import type { StartupHeapStep } from './startupHeapSteps';

export const APP_DATA_SIZES_REPORT_TITLE = 'App data sizes';

/** The owner reads behind the section; each throws when its owner cannot be read. */
export type AppDataSizeReads = {
  readUserdataTableSizes(): UserdataTableSizes;
  readSettingsSizes(): SettingsSizes;
  readRetainedRawDevices(): RetainedRawDevices;
  readStartupHeapSteps(): readonly StartupHeapStep[];
};

type Part = { name: string; label: string; read: () => SupportReportValue };

/**
 * What the app keeps, so reports from many homes can be compared where the
 * app's memory differs: the stored tables, the settings Homey holds in the
 * app's memory, the raw devices kept from Homey's reads, and the heap each
 * startup step left in use. A part that cannot be read is named in
 * `unavailable` and the rest still report.
 */
export const reportAppDataSizes = (reads: AppDataSizeReads): SupportReportSection => {
  const parts: Part[] = [
    { name: 'storedTables', label: 'stored tables', read: () => reads.readUserdataTableSizes() },
    { name: 'settings', label: 'settings', read: () => reads.readSettingsSizes() },
    { name: 'retainedRawDevices', label: 'retained raw devices', read: () => reads.readRetainedRawDevices() },
    { name: 'startupSteps', label: 'startup steps', read: () => [...reads.readStartupHeapSteps()] },
  ];
  const read = (part: Part): { part: Part; value?: SupportReportValue } => {
    try {
      return { part, value: part.read() };
    } catch {
      return { part };
    }
  };
  const results = parts.map(read);
  const values = Object.fromEntries(
    results.flatMap(({ part, value }) => (value === undefined ? [] : [[part.name, value]])),
  );
  const unavailable = results.filter(({ value }) => value === undefined).map(({ part }) => part.label);
  return { title: APP_DATA_SIZES_REPORT_TITLE, values: unavailable.length > 0 ? { ...values, unavailable } : values };
};

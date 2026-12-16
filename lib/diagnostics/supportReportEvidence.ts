import type { EvChargingSessionSmoothingPreference }
  from '../../packages/shared-domain/src/settings/evChargingSessionSmoothing';
import type { PowerFigureCheckEntry } from '../device/powerFigureCheck';
import type { ExportPriceSetupRead } from '../price/exportPriceSetupRead';
import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
import { reportBatteryPlan } from './batteryPlanReport';
import { reportHomeCarLinks, type CarLinkReportReads } from './supportReportCarLinks';
import type { WriteAnswerTimesEntry } from '../device/transport/writeAnswerTimes';
import type { MeterResponseTimingSummary } from '../device/meterResponseTimings';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { DailyBudgetUiRead } from '../../packages/contracts/src/dailyBudgetTypes';
import type { MainMeterSelection } from '../../packages/contracts/src/mainMeterSelection';
import type { PriceOptimizationConfigMapRead } from '../../packages/contracts/src/priceOptimizationSettings';
import type { PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import type {
  SettingsUiDeviceActivityEntry,
  SettingsUiDeviceLogPayload,
} from '../../packages/contracts/src/settingsUi/devices';
import type { SettingsUiPlanSnapshot } from '../../packages/contracts/src/settingsUi/plan';
import type { PriceSetupRead } from '../../packages/contracts/src/settingsUi/prices';
import type { SchedulesSnapshot } from '../../packages/contracts/src/schedules';
import type {
  SupportReportDeviceEvent, SupportReportDeviceEvents, SupportReportEvidence, SupportReportLog,
  SupportReportLogSelection, SupportReportRequest, SupportReportSection, SupportReportSubject, SupportReportTrigger,
} from '../../packages/contracts/src/supportReport';
import type { CarLinkDiagnostics } from '../ports/carLinkDiagnostics';
import type { EvChargingCurrentDiagnostics } from '../ports/evChargingCurrentDiagnostics';
import type { TargetPowerReachabilityDescription } from '../ports/targetPowerReachabilityOwner';
import type { DeviceObjectiveProfile } from '../../packages/contracts/src/objectiveProfileTypes';
import {
  readHomeyDeviceInventory, reportHomeyDevices, resolveDeviceSupportSubject,
  type CollectHomeyDeviceInventory, type DeviceSupportSubject, type HomeyDeviceInventoryRead,
} from './homeyDeviceSupportSection';
import {
  readAppMemorySection, readInstalledAppVersionsSection, type InstalledAppVersions,
} from './supportReportHomeyApps';
import { DEVICE_EVENT_MAX_ENTRIES_PER_DEVICE, DEVICE_EVENT_RETENTION_DAYS } from './deviceEventStore';
import {
  captureDeviceDiagnosticConfiguration, captureDevicePriceSettings,
  type DeviceDiagnosticConfiguration, type DeviceDiagnosticConfigurationRead,
} from './deviceDiagnosticConfiguration';
import type { LogTailRead } from './logTailStore';
import { foldSupportReportLog, supportReportLogSelection } from './supportReportLog';
import type { AppMemorySnapshot } from './appMemoryFootprint';
import { MAIN_HOME_ID } from '../home/homeConfig';
import type { HomeRuntimeReadPort, HomeRuntimeReading } from '../home/homeRuntimeRead';
import type { DevicePlan } from '../plan/planTypes';
import type { PowerSourceChoiceRead } from '../power/powerSource';
import { selectSupportReportActivity, supportReportWindow } from './supportReportHistory';
import { SupportReportInputError } from './supportReportInput';
import { LEARNED_RATES_REPORT_TITLE, reportLearnedRates } from './supportReportLearnedRates';
import { type AppDataSizeReads, reportAppDataSizes } from './supportReportAppData';
import { reportAreaPowerSource, reportMainPowerSource } from './supportReportPowerSource';
import {
  reportCapacitySettings, reportEvChargers, reportPhaseReading, type PhaseReadingEvidence,
  reportCarLink, reportDailyBudget, reportDeviceDecision, reportDevicePresentation,
  reportDeviceSnapshot, reportHomePlan, reportEvChargingCurrent, type SupportReportDeviceSnapshot,
} from './supportReportProjection';
import {
  reportSmartTask, reportSmartTaskRuns, reportSmartTasks, reportSmartTaskSchedules,
  SUPPORT_REPORT_MAX_DEVICE_SMART_TASK_RUNS, SUPPORT_REPORT_MAX_SMART_TASK_RUNS,
  type SupportReportDeviceSmartTask, type SupportReportSmartTask, type SupportReportSmartTaskRun,
} from './supportReportSmartTasks';

/** Metadata from the running Homey installation. */
export type SupportReportHomey = {
  readonly manifest: { readonly version: string };
  readonly version: string;
};

/**
 * The owner reads a report captures, made at capture time. A read whose owner is
 * not running yet throws; capture records that read as unavailable.
 */
export type SupportReportReads = AppDataSizeReads & CarLinkReportReads & {
  readDeviceDiagnosticConfiguration(deviceId: string): DeviceDiagnosticConfiguration;
  readPriceOptimizationSettings(): PriceOptimizationConfigMapRead;
  /** `undefined` when device transport does not hold the device. */
  getDeviceSnapshot(deviceId: string): SupportReportDeviceSnapshot | undefined;
  /** No section for devices without current-based EV control; throws when the owner cannot be read. */
  getEvChargingCurrentDiagnostics(deviceId: string, nowMs: number): EvChargingCurrentDiagnostics | undefined;
  /** The charger's learned maximum as the reachability owner holds it. */
  describeTargetPowerReachability(deviceId: string): TargetPowerReachabilityDescription;
  /** The charger's "Avoid charging breaks" choice as the planner reads it; `false` when off. */
  readChargingBreaksPreference(deviceId: string): EvChargingSessionSmoothingPreference | false;
  /** Every device on the Homey, whether or not PELS lists it. Rejects when Homey cannot be read. */
  readHomeyDevices: CollectHomeyDeviceInventory;
  /** Installed versions from Homey's app manager. Rejects when Homey cannot be read. */
  readInstalledAppVersions(): Promise<InstalledAppVersions>;
  /** Main's latest plan decisions; `null` before the first plan. */
  getLatestDevicePlan(): DevicePlan | null;
  readHome: HomeRuntimeReadPort['readHome'];
  getDeviceLogUiPayload(): SettingsUiDeviceLogPayload;
  getLatestPlanSnapshotForUi(): SettingsUiPlanSnapshot | null;
  getCapacityScalars(): CapacityScalarSettings;
  readOperatingMode(): import('../../packages/contracts/src/homeOperatingMode').HomeOperatingMode | null;
  readPowerSourceChoice(): PowerSourceChoiceRead;
  readMainMeterSelection(): MainMeterSelection;
  getPhaseReadingEvidence(): PhaseReadingEvidence;
  getDailyBudgetUiPayload(): DailyBudgetUiRead;
  readPriceSetup(): PriceSetupRead;
  readExportPriceSetup(): ExportPriceSetupRead;
  readContinuousBatteryPlan(deviceId: string): ContinuousBatteryPlanRead;
  getPriceTimelineForUi(): PriceTimelineRead;
  /** The device's smart task and its plan. Throws when the task store cannot say whether one exists. */
  readSmartTask(deviceId: string): SupportReportSmartTask;
  /** The devices with a saved smart task. Throws when the task store cannot say which. */
  readSmartTaskDeviceIds(): readonly string[];
  /** The finalized runs the history keeps. Throws while the history recorder is not running. */
  readSmartTaskRuns(): readonly SupportReportSmartTaskRun[];
  /** Throws while schedules are starting or cannot be read. */
  readSchedules(): SchedulesSnapshot;
  /** Main's learned device profiles; `undefined` before any device has one. */
  readObjectiveProfiles(): Readonly<Record<string, DeviceObjectiveProfile>> | undefined;
  /** Kept device events about any of `deviceIds` in the window, oldest first; every device without ids. */
  readDeviceEvents(deviceIds: readonly string[] | 'all', fromMs: number, toMs: number): SupportReportDeviceEvent[];
  /** PELS's kept log lines in the window that `selection` keeps (`logTailStore.ts`). */
  readLogTail(fromMs: number, toMs: number, maxBytes: number, selection: SupportReportLogSelection): LogTailRead;
  /** Retained passive completed-day evidence; no sampling or refresh. */
  readHeatingShadowDaily(capturedAtMs: number): SupportReportSection | undefined;
  /** The app's memory now: Homey's fresh reading (or the last one, with its age) and V8's. */
  readAppMemory(): Promise<AppMemorySnapshot>;
  /** Managed devices PELS sees draw well above the figure it plans them with (`lib/device/powerFigureCheck.ts`). */
  readPowerFigureChecks(nowMs: number): readonly PowerFigureCheckEntry[];
  /** How fast Homey answers PELS's writes to each device (`lib/device/transport/writeAnswerTimes.ts`). */
  readWriteAnswerTimes(nowMs: number): readonly WriteAnswerTimesEntry[];
  /** How long devices' lone switches took to show on the home meter (`lib/device/meterResponseTimings.ts`). */
  readMeterResponseTimings(nowMs: number): readonly MeterResponseTimingSummary[];
};

type ReportSubject = {
  name: string;
  currentDevice: SupportReportDeviceSnapshot | null;
  omissions: readonly string[];
};

type SectionRead = { state: 'available'; section: SupportReportSection }
  | { state: 'unavailable'; reason: string };

const readOptional = <T>(read: () => T): T | undefined => {
  try { return read(); } catch { return undefined; }
};

const readSection = (title: string, read: () => SupportReportSection | null): SectionRead => {
  const section = readOptional(read);
  return section ? { state: 'available', section } : { state: 'unavailable', reason: `${title} is unavailable.` };
};

const readInventoryConfiguration = (
  host: SupportReportReads, subject: SupportReportSubject, deviceId: string,
  priceSettings: PriceOptimizationConfigMapRead,
): DeviceDiagnosticConfigurationRead | undefined => {
  if (subject.kind !== 'app'
    || readOptional(() => host.getDeviceSnapshot(deviceId)?.managed) !== true) return undefined;
  try {
    const membership = host.getHomeMembership();
    if (!membership.isOwnershipReady() || membership.hasPendingOwnershipGeneration()) return { state: 'unavailable' };
    if (membership.getHomeIdForDevice(deviceId) !== subject.homeId) return undefined;
    return captureDeviceDiagnosticConfiguration(host.readDeviceDiagnosticConfiguration, deviceId, priceSettings);
  } catch {
    return { state: 'unavailable' };
  }
};

const readHomeyDevicesSection = (
  host: SupportReportReads, subject: SupportReportSubject, inventory: HomeyDeviceInventoryRead, capturedAtMs: number,
  priceSettings: PriceOptimizationConfigMapRead,
): SectionRead => readSection('Current Homey devices', () => (
  inventory.state === 'available' ? reportHomeyDevices(
    inventory, (deviceId) => readOptional(() => host.getDeviceSnapshot(deviceId)?.managed),
    (deviceId) => readInventoryConfiguration(host, subject, deviceId, priceSettings),
    (deviceId) => readOptional(() => reportBatteryPlan(host.readContinuousBatteryPlan(deviceId), capturedAtMs)),
  ) : null
));

/** The device's latest retained activity row at or before `atMs`. */
const latestActivity = (
  history: SettingsUiDeviceLogPayload | undefined,
  deviceId: string,
  atMs: number,
): SettingsUiDeviceActivityEntry | undefined => history?.entries.filter((entry) => (
  entry.deviceId === deviceId && entry.atMs <= atMs
)).reduce<SettingsUiDeviceActivityEntry | undefined>((latest, entry) => (
  !latest || entry.atMs > latest.atMs ? entry : latest
), undefined);

const resolveSubject = (
  host: SupportReportReads,
  subject: SupportReportSubject,
  history: SettingsUiDeviceLogPayload | undefined,
  capturedAtMs: number,
  supportSubject: DeviceSupportSubject | null,
): ReportSubject => {
  if (supportSubject) return { name: supportSubject.name, currentDevice: null, omissions: [] };
  if (subject.kind !== 'device') return { name: 'PELS', currentDevice: null, omissions: [] };
  const recorded = latestActivity(history, subject.deviceId, capturedAtMs);
  let device: SupportReportDeviceSnapshot | undefined;
  try {
    device = host.getDeviceSnapshot(subject.deviceId);
  } catch {
    // A failed read is not evidence that the device is unknown; ask for another try.
    if (!recorded) throw new SupportReportInputError('capture_failed');
  }
  if (!device) {
    if (!recorded) throw new SupportReportInputError('invalid_subject');
    return {
      name: recorded.deviceName, currentDevice: null,
      omissions: ['Current device state is unavailable; its name comes from retained activity.'],
    };
  }
  const homeId = readOptional(() => {
    const membership = host.getHomeMembership();
    return membership.isOwnershipReady() && !membership.hasPendingOwnershipGeneration()
      ? membership.getHomeIdForDevice(device.id) : null;
  });
  if (!homeId) {
    return {
      name: device.name, currentDevice: null,
      omissions: ['Current device home ownership is unavailable; current device details are omitted.'],
    };
  }
  if (homeId !== subject.homeId) {
    if (!recorded) throw new SupportReportInputError('invalid_subject');
    return {
      name: recorded.deviceName, currentDevice: null,
      omissions: ['The device now belongs to another home; its current device details are omitted.'],
    };
  }
  return { name: device.name, currentDevice: device, omissions: [] };
};

const readArea = (host: SupportReportReads, homeId: string): HomeRuntimeReading | null => {
  if (homeId === MAIN_HOME_ID) return null;
  const result = readOptional(() => host.readHome(homeId));
  return result?.state === 'resolved' ? result.reading : null;
};

const readHomeSections = (
  host: SupportReportReads,
  homeId: string,
  plan: SettingsUiPlanSnapshot | null | undefined,
  area: HomeRuntimeReading | null,
): SectionRead[] => [
  readSection('Current home plan', () => plan ? reportHomePlan(plan) : null),
  readSection('Current limits settings', () => {
    const settings = homeId === MAIN_HOME_ID ? host.getCapacityScalars() : area?.diagnostics.capacityScalars;
    return settings ? reportCapacitySettings(settings) : null;
  }),
  readSection('Current meter phases', () => (homeId === MAIN_HOME_ID
    ? reportPhaseReading(host.getPhaseReadingEvidence()) : null)),
  readSection('Current EV chargers', () => {
    // Main's committed plan is the only one that says which chargers follow solar.
    const committed = homeId === MAIN_HOME_ID ? host.getLatestDevicePlan() : null;
    return committed ? reportEvChargers(committed, (deviceId) => host.getDeviceSnapshot(deviceId),
      (deviceId) => host.describeTargetPowerReachability(deviceId),
      (deviceId) => host.readChargingBreaksPreference(deviceId)) : null;
  }),
  readSection('Current daily budget', () => {
    // The current budget owner publishes Main only. Never substitute it for an area's budget.
    if (homeId !== MAIN_HOME_ID) return null;
    const read = host.getDailyBudgetUiPayload();
    if (read.kind !== 'budget') return null;
    const day = read.payload.days[read.payload.todayKey];
    return day ? reportDailyBudget(day) : null;
  }),
];

const readPriceSections = (host: SupportReportReads, capturedAtMs: number): SectionRead[] => [
  readSection('Current app-wide price source', () => {
    const read = host.readPriceSetup();
    if (read.state !== 'resolved') return null;
    const exportPrice = readOptional(() => host.readExportPriceSetup()); // a missed read keeps the source
    const exported = exportPrice?.state === 'resolved' ? exportPrice.setup : 'unavailable';
    const { scheme, basis } = read.setup.source;
    return { title: 'Current app-wide price source', values: { scheme, selection: basis.kind, export: exported } };
  }),
  readSection('Current app-wide prices', () => {
    const read = host.getPriceTimelineForUi();
    if (read.state !== 'ready') return null;
    const period = read.periods.find((candidate) => {
      const startMs = Date.parse(candidate.startsAt);
      return startMs <= capturedAtMs && capturedAtMs < startMs + candidate.durationMinutes * 60_000;
    });
    return {
      title: 'Current app-wide prices',
      values: {
        unit: read.priceUnit,
        average: read.lines.average, cheapAtOrBelow: read.lines.cheapAtOrBelow,
        expensiveFrom: read.lines.expensiveFrom,
        ...(period ? {
          periodStartsAt: period.startsAt, periodDurationMinutes: period.durationMinutes,
          importPrice: period.importPrice, level: period.level,
          ...(period.exportPrice === undefined ? {} : { exportPrice: period.exportPrice }),
        } : {}),
      },
    };
  }),
];

/** An inapplicable range has no section; an unread owner is an explicit omission. */
const readCurrentEvRangeSections = (
  host: SupportReportReads,
  deviceId: string,
  capturedAtMs: number,
): SectionRead[] => {
  try {
    const current = host.getEvChargingCurrentDiagnostics(deviceId, capturedAtMs);
    return current ? [{ state: 'available', section: reportEvChargingCurrent(current) }] : [];
  } catch {
    return [{ state: 'unavailable', reason: 'Current EV charging range is unavailable.' }];
  }
};

const readDeviceSections = (
  host: SupportReportReads,
  subject: SupportReportSubject,
  device: SupportReportDeviceSnapshot | null,
  plan: SettingsUiPlanSnapshot | null | undefined,
  capturedAtMs: number,
  priceSettings: PriceOptimizationConfigMapRead,
): SectionRead[] => {
  if (!device || subject.kind !== 'device') return [];
  return [
    readSection('Current device observation and configuration', () => reportDeviceSnapshot(device)),
    readSection('Current PELS device configuration', () => {
      const read = captureDeviceDiagnosticConfiguration(
        host.readDeviceDiagnosticConfiguration, device.id, priceSettings,
      );
      return read.state === 'available' ? { title: 'Current PELS device configuration', values: read } : null;
    }),
    ...(device.isEvCharger ? readCurrentEvRangeSections(host, device.id, capturedAtMs) : []),
    readSection('Current device status', () => {
      const presentation = plan?.devices?.find((entry) => entry.id === device.id);
      return presentation ? reportDevicePresentation(presentation) : null;
    }),
    ...(subject.homeId !== MAIN_HOME_ID
      ? [{ state: 'unavailable' as const, reason: 'Current device plan is available for Main only.' }]
      : [readSection('Current device plan', () => {
        const committed = host.getLatestDevicePlan();
        const decision = committed?.devices.find((entry) => entry.id === device.id);
        if (!decision) return null;
        const section = reportDeviceDecision(decision);
        return { ...section, values: { ...section.values, planGeneratedAtMs: committed?.generatedAtMs ?? null } };
      })]),
    // Smart tasks are Main-home only, like the device plan above.
    readSection('Current smart task', () => (
      subject.homeId === MAIN_HOME_ID ? reportSmartTask(host.readSmartTask(device.id), capturedAtMs) : null
    )),
    readSection('Smart task runs', () => (
      subject.homeId === MAIN_HOME_ID ? reportSmartTaskRuns(
        host.readSmartTaskRuns().filter((run) => run.record.deviceId === device.id),
        SUPPORT_REPORT_MAX_DEVICE_SMART_TASK_RUNS, () => device.name, null,
      ) : null
    )),
    readSection('Smart task schedules', () => (
      subject.homeId === MAIN_HOME_ID ? reportSmartTaskSchedules(host.readSchedules(), device.id) : null
    )),
  ];
};

/**
 * A report about the whole app states every smart task: what each asks for and
 * may override, how its hours are booked, the runs that ended in the window and
 * the schedules that create them. Smart tasks are Main-home only.
 */
const readAppSmartTaskSections = (
  host: SupportReportReads,
  request: SupportReportRequest,
  deviceName: (deviceId: string) => string | undefined,
  capturedAtMs: number,
): SectionRead[] => {
  if (request.subject.kind !== 'app' || request.subject.homeId !== MAIN_HOME_ID) return [];
  const window = supportReportWindow(request, capturedAtMs);
  return [
    readSection('Current smart tasks', () => reportSmartTasks(
      host.readSmartTaskDeviceIds().flatMap((deviceId): SupportReportDeviceSmartTask[] => {
        // A task ended between the two reads is no longer current.
        const task = host.readSmartTask(deviceId);
        return task.state === 'present' ? [{ deviceId, task }] : [];
      }),
      deviceName, capturedAtMs,
    )),
    readSection('Smart task runs', () => reportSmartTaskRuns(
      host.readSmartTaskRuns().filter((run) => (
        run.record.finalizedAtMs >= window.fromMs && run.record.finalizedAtMs <= window.toMs
      )),
      SUPPORT_REPORT_MAX_SMART_TASK_RUNS, deviceName, window,
    )),
    readSection('Smart task schedules', () => reportSmartTaskSchedules(host.readSchedules(), null)),
    readSection(LEARNED_RATES_REPORT_TITLE, () => reportLearnedRates(host.readObjectiveProfiles(), deviceName)),
  ];
};

/** A device's current name, or the latest its retained activity recorded. */
const deviceNames = (
  host: SupportReportReads,
  history: SettingsUiDeviceLogPayload | undefined,
  capturedAtMs: number,
): (deviceId: string) => string | undefined => (deviceId) => (
  readOptional(() => host.getDeviceSnapshot(deviceId)?.name)
  ?? latestActivity(history, deviceId, capturedAtMs)?.deviceName
);

type CarLinkRead = { state: 'read'; link: CarLinkDiagnostics | undefined } | { state: 'failed' };

const readCarLink = (host: SupportReportReads, subject: SupportReportSubject, capturedAtMs: number): CarLinkRead => {
  if (subject.kind !== 'device') return { state: 'read', link: undefined };
  try {
    return { state: 'read', link: host.getCarLinkDiagnostics(subject.deviceId, capturedAtMs) };
  } catch {
    return { state: 'failed' };
  }
};

/** The devices whose events explain the subject's: the cars that may pair with a charger, a car's chargers. */
const relatedDeviceIds = (deviceId: string, link: CarLinkDiagnostics | undefined): string[] => {
  if (!link) return [deviceId];
  const related = link.role === 'charger' ? link.cars.map((car) => car.carId) : link.chargerIds;
  return [...new Set([deviceId, ...related])];
};

/**
 * At most this many kept events in one report, about 150 KiB. Each device keeps
 * up to 200, and a charger with several cars could otherwise outgrow the report.
 */
export const SUPPORT_REPORT_MAX_DEVICE_EVENTS = 300;

/** The events nearest the incident, in their original order. */
const nearestToIncident = (
  entries: readonly SupportReportDeviceEvent[],
  occurredAtMs: number,
): readonly SupportReportDeviceEvent[] => {
  if (entries.length <= SUPPORT_REPORT_MAX_DEVICE_EVENTS) return entries;
  const kept = new Set(entries.map((entry, index) => ({ index, distance: Math.abs(entry.atMs - occurredAtMs) }))
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .slice(0, SUPPORT_REPORT_MAX_DEVICE_EVENTS)
    .map((entry) => entry.index));
  return entries.filter((_, index) => kept.has(index));
};

/**
 * A device report reads every event kept about the device and the devices
 * related to it, whatever the report window: a missed car link is explained by
 * a plug-in and a timeout that may lie hours before the reported time. A
 * report about the whole app, such as the daily report, reads every device's
 * events in its window.
 */
const readDeviceEvents = (
  host: SupportReportReads,
  request: SupportReportRequest,
  carLink: CarLinkRead,
  capturedAtMs: number,
): SupportReportDeviceEvents => {
  const { subject } = request;
  const deviceIds = subject.kind === 'device'
    ? relatedDeviceIds(subject.deviceId, carLink.state === 'read' ? carLink.link : undefined) : 'all';
  // A report about the whole app keeps to its window; a device report reads everything kept.
  const fromMs = deviceIds === 'all'
    ? supportReportWindow(request, capturedAtMs).fromMs
    : Math.max(0, capturedAtMs - DEVICE_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const toMs = capturedAtMs;
  const read = readOptional(() => host.readDeviceEvents(deviceIds, fromMs, toMs));
  if (!read) return { state: 'unavailable', reason: 'Kept device events could not be read.' };
  const entries = nearestToIncident(read, request.occurredAtMs);
  return {
    state: 'available', entries, deviceIds, fromMs, toMs, leftOut: read.length - entries.length,
    retentionDays: DEVICE_EVENT_RETENTION_DAYS, maxEntriesPerDevice: DEVICE_EVENT_MAX_ENTRIES_PER_DEVICE,
  };
};

/**
 * The most kept log one report reads, newest first, so the app never builds more
 * in memory than this. A busy home's day is about 1 MiB, and compressed it fits
 * the report's size limit with the rest of the evidence.
 */
export const SUPPORT_REPORT_LOG_BUDGET_BYTES = 2 * 1024 * 1024;

/** The kept log, within the log budget. */
const readLog = (
  host: SupportReportReads, request: SupportReportRequest, capturedAtMs: number,
): SupportReportLog => {
  const { fromMs, toMs } = supportReportWindow(request, capturedAtMs);
  const selection = supportReportLogSelection(request);
  const read = readOptional(() => host.readLogTail(fromMs, toMs, SUPPORT_REPORT_LOG_BUDGET_BYTES, selection));
  return read ? {
    state: 'available', lines: foldSupportReportLog(read.lines), overflow: read.overflow,
    fromMs, toMs, leftOutForSize: read.leftOut,
    ...selection,
  } : { state: 'unavailable', reason: 'The kept log could not be read.' };
};

const readCarLinkSection = (carLink: CarLinkRead): SectionRead[] => {
  if (carLink.state === 'failed') return [{ state: 'unavailable', reason: 'Current car link is unavailable.' }];
  return carLink.link ? [{ state: 'available', section: reportCarLink(carLink.link) }] : [];
};

const readHeatingShadowSection = (
  host: SupportReportReads, request: SupportReportRequest, capturedAtMs: number, trigger: SupportReportTrigger,
): SectionRead[] => {
  if (trigger !== 'daily' || request.subject.kind !== 'app' || request.subject.homeId !== MAIN_HOME_ID) return [];
  try {
    const section = host.readHeatingShadowDaily(capturedAtMs);
    return section ? [{ state: 'available', section }] : [];
  } catch {
    return [{ state: 'unavailable', reason: 'Daily heating observations is unavailable.' }];
  }
};

export const POWER_FIGURE_CHECKS_REPORT_TITLE = 'Power figure checks';


/**
 * An app report lists the devices of one readout, none when it names none:
 * the devices whose figure PELS doubts, how fast Homey answered PELS's writes
 * to each device since the app started, and how long devices' lone switches
 * took to show on the home meter.
 */
const readAppDevicesSection = (
  request: SupportReportRequest, title: string, readDevices: () => readonly SupportReportSection['values'][],
): SectionRead[] => (request.subject.kind === 'app'
  ? [readSection(title, () => ({ title, values: { devices: [...readDevices()] } }))]
  : []);

/** Captures Homey and existing owner readouts without changing runtime state. */
export class SupportReportEvidenceSource {
  constructor(private readonly host: SupportReportReads, private readonly homey: SupportReportHomey) {}

  async capture(
    request: SupportReportRequest, capturedAtMs: number, trigger: SupportReportTrigger = 'owner',
  ): Promise<SupportReportEvidence> {
    const { host } = this;
    const history = request.subject.homeId === MAIN_HOME_ID
      ? readOptional(() => host.getDeviceLogUiPayload()) : undefined;
    const inventoryRead = readHomeyDeviceInventory((collect) => host.readHomeyDevices(collect), request.subject);
    const supportSubject = request.subject.kind === 'device_support'
      ? resolveDeviceSupportSubject(await inventoryRead) : null;
    const subject = resolveSubject(host, request.subject, history, capturedAtMs, supportSubject);
    const area = readArea(host, request.subject.homeId);
    const plan = request.subject.homeId === MAIN_HOME_ID
      ? readOptional(() => host.getLatestPlanSnapshotForUi()) : area?.plan;
    // Read before the log, which gives up the room these take.
    const heating = readHeatingShadowSection(host, request, capturedAtMs, trigger);
    const [inventory, installedApps, appMemory] = await Promise.all([
      inventoryRead,
      readInstalledAppVersionsSection(() => host.readInstalledAppVersions()),
      readAppMemorySection(() => host.readAppMemory()),
    ]);
    const priceSettings: PriceOptimizationConfigMapRead = request.subject.kind === 'device_support'
      ? { state: 'unavailable' }
      : captureDevicePriceSettings(host.readPriceOptimizationSettings);
    // The subject and whole-home car-link reads use the same capture time.
    const carLink: CarLinkRead = subject.currentDevice
      ? readCarLink(host, request.subject, capturedAtMs) : { state: 'read', link: undefined };
    const at = capturedAtMs;
    const sectionReads: SectionRead[] = [
      ...(supportSubject ? [{ state: 'available' as const, section: supportSubject.section }] : []),
      ...readDeviceSections(host, request.subject, subject.currentDevice, plan, capturedAtMs, priceSettings),
      ...readAppSmartTaskSections(host, request, deviceNames(host, history, capturedAtMs), capturedAtMs),
      ...readCarLinkSection(carLink),
      readSection('Car settings and links', () => reportHomeCarLinks(
        host, request.subject.homeId, inventory, capturedAtMs,
        (id) => plan?.devices?.find((device) => device.id === id)?.status.reason,
      )),
      ...heating,
      ...readAppDevicesSection(request, POWER_FIGURE_CHECKS_REPORT_TITLE, () => host.readPowerFigureChecks(at)),
      ...readAppDevicesSection(request, 'Device write answer times', () => host.readWriteAnswerTimes(at)),
      ...readAppDevicesSection(request, 'Meter response times', () => host.readMeterResponseTimings(at)),
      ...readHomeSections(host, request.subject.homeId, plan, area),
      readSection('Current power source', () => request.subject.homeId === MAIN_HOME_ID
        ? reportMainPowerSource(
          host.readOperatingMode(), host.readPowerSourceChoice(), host.readMainMeterSelection, inventory,
        )
        : reportAreaPowerSource(area, inventory)),
      ...readPriceSections(host, capturedAtMs),
      readHomeyDevicesSection(host, request.subject, inventory, capturedAtMs, priceSettings),
      installedApps,
      ...appMemory,
      // Reads every stored row once: kept to app reports, the daily one among them.
      ...(request.subject.kind === 'app' ? [{ state: 'available' as const, section: reportAppDataSizes(host) }] : []),
    ];
    return {
      subjectName: subject.name,
      appVersion: this.homey.manifest.version,
      homeyVersion: this.homey.version,
      activity: history ? selectSupportReportActivity(history, request, capturedAtMs) : {
        state: 'unavailable',
        reason: request.subject.homeId === MAIN_HOME_ID
          ? 'Retained device activity could not be read.' : 'Retained device activity is available only for Main.',
      },
      deviceEvents: readDeviceEvents(host, request, carLink, capturedAtMs),
      log: readLog(host, request, capturedAtMs),
      sections: sectionReads.flatMap((read) => read.state === 'available' ? [read.section] : []),
      omissions: [
        ...subject.omissions,
        ...sectionReads.flatMap((read) => read.state === 'unavailable' ? [read.reason] : []),
      ],
    };
  }
}

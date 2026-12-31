import { findMeteringSocket, meteringSocketState } from '../../packages/shared-domain/src/meteringSocketSetup';
import { createPowerFigureChecks, type PowerFigureChecks } from './powerFigureCheck';
import type { UserdataDatabase } from '../store/userdataDatabase';
import type { LearnedPeaksByDeviceId } from './devicePowerPeak';
import type { LearnedPowerPeakRepository } from './learnedPowerPeakStore';
import {
  createLearnedPowerPeakState,
  type LearnedPowerPeakState,
  type MeterHistoryPeak,
} from './learnedPowerPeakState';
import { hasTypedPowerFigures, resolveTypedPowerFigureGrants } from './typedPowerFigureConversion';
import {
  applyExpectedPowerOverrides,
  EXPECTED_OVERRIDE_EQUALS_EPSILON_KW,
  type ExpectedOverrideAuthority,
} from './expectedPowerOverrideState';
import {
  collectFlowInventory,
  type FlowInventoryDevice,
  getFlowRefreshRequestedDeviceIds,
  getFlowReportedDeviceIds,
  isFlowReportedObservationCapabilityId,
  readFlowReportedCapabilitiesForDevice,
  upsertFlowReportedCapability,
  type FlowReportedCapabilityId,
  type FlowReportedCapabilitiesByDevice,
  type FlowReportedCapabilitiesForDevice,
  type FlowReportedCapabilityUpdateResult,
} from './transport/flowReportedCapabilities';
import {
  EV_SOC_CAPABILITY_ID,
  updateStateOfChargeObservationFreshness,
} from './transport/stateOfCharge';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import { normalizeError } from '../utils/errorUtils';
import { withoutEntries } from '../utils/settingsHolder';
import { DEVICE_EXPECTED_POWER_OVERRIDES } from '../utils/settingsKeys';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { Logger as PinoLogger } from '../logging/logger';
import type { DeviceTransport } from './deviceTransport';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import type { SoleSwitchOffFallRecording } from '../ports/soleSwitchOffFalls';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { DevicePersistencePort } from './devicePersistencePort';
import type { DeviceControlSettings } from './deviceControlSettings';
import type { FlowBackedRefreshTrigger } from './flowBackedRefreshTrigger';
import type {
  DeviceExpectedPowerOverrides,
  StateOfChargeObservedProbe,
  TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import type { FlowBackedCapabilityReportOutcome } from './flowBackedCapabilityReport';

const FLOW_DEVICE_AUTOCOMPLETE_CACHE_MS = 15 * 1000;

function resolveFlowBackedCapabilityReportOutcome(
  update: FlowReportedCapabilityUpdateResult,
): FlowBackedCapabilityReportOutcome {
  if (update.stateChanged) {
    return {
      kind: 'state_changed',
      valueChanged: update.valueChanged,
      freshnessAdvanced: update.freshnessAdvanced,
    };
  }
  if (update.freshnessAdvanced) {
    return {
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    };
  }
  return {
    kind: 'noop',
    valueChanged: false,
    freshnessAdvanced: false,
  };
}

/**
 * Dependencies for {@link FlowBackedDeviceState}. Flow-reported capability state stays
 * on `PelsApp` (read by the snapshot/UI seams) and flows in via getter/setter;
 * `expectedPowerKwOverrides` is shared with `DeviceTransport`, so the helper
 * mutates the same object via the getter.
 */
export type FlowBackedDeviceStateDeps = {
  persistence: DevicePersistencePort;
  /**
   * Whether a Flow card this state depends on exists in THIS Homey
   * environment. The wiring layer owns the SDK lookup and its failure modes
   * (an absent `homey.flow`, an absent method, a throwing call); a missing card
   * is an ordinary environment fact, so it arrives as a plain boolean.
   */
  isFlowCardAvailable: (kind: 'action' | 'trigger', cardId: string) => boolean;
  /** The refresh-request trigger card, resolved: `available` carries the call. */
  getFlowBackedRefreshTrigger: () => FlowBackedRefreshTrigger;
  getStructuredLogger: (component: string) => PinoLogger;
  getFlowReportedCapabilities: () => FlowReportedCapabilitiesByDevice;
  setFlowReportedCapabilities: (state: FlowReportedCapabilitiesByDevice) => void;
  getDeviceManager: () => DeviceTransport | undefined;
  getDeviceConfiguration: () => DeviceConfigurationRead[];
  getSteppedLoadProfile: (deviceId: string) => unknown;
  getExpectedPowerKwOverrides: () => DeviceExpectedPowerOverrides;
  getLearnedPowerPeaks: () => LearnedPeaksByDeviceId;
  /** Rebuild the device snapshot once a learned peak moved outside a device read. */
  refreshSnapshotAfterLearnedPeak: () => Promise<void>;
  deviceControl: Pick<DeviceControlSettings,
    | 'savedDevicePowerSources' | 'hasSavedPowerSource' | 'managedDevices' | 'controllableDevices' | 'lastResortDevices'
    | 'grantLastResortDevices'>;
  /** The learned peaks' store; reached once the userdata database is open. */
  getLearnedPowerPeakStore: () => LearnedPowerPeakRepository;
  /** The app's userdata database, where the power-figure check keeps the home meter's falls; reached once open. */
  getUserdataDatabase: () => UserdataDatabase;
  /** Owns the learned peaks' legacy-import retry registered by `learnedPowerPeakState`. */
  timers: TimerRegistry;
  syncHeadroomUsageObservation: (deviceId: string, usageKw: number) => void;
}

export class FlowBackedDeviceState {
  private flowBackedCardsAvailable?: boolean;
  private flowDeviceAutocompleteCache?: { devices: FlowInventoryDevice[]; fetchedAtMs: number };
  private flowDeviceAutocompleteRequest?: Promise<FlowInventoryDevice[]>;

  /** True until a settings read has told us which figures are already stored. */
  private expectedPowerOverridesUnread = true;

  /** Whether this boot has looked at the typed figures (`convertTypedPowerFigures`). */
  private typedPowerFiguresChecked = false;

  /**
   * Devices whose in-memory figure has NOT reached settings. Held so a retry of
   * the same value is not mistaken for "nothing changed" — that equality return
   * is what turned one failed write into a permanently unpersisted override.
   */
  private readonly unpersistedExpectedOverrideDeviceIds = new Set<string>();

  private readonly learnedPowerPeakState: LearnedPowerPeakState;

  /**
   * Whether a device draws well above the figure PELS plans it with, judged
   * against the manual figures and learned peaks this state keeps: every home's
   * plan builder records its lone switch-offs here, and the settings UI's
   * device list reads it (`powerFigureCheck.ts`).
   */
  readonly powerFigureChecks: PowerFigureChecks;

  /**
   * Every home's plan builder hands its lone switch-offs here: the power
   * figure check keeps them, and a device reading the fall agrees with becomes
   * that device's learned peak at once.
   */
  readonly soleSwitchOffFalls: SoleSwitchOffFallRecording = {
    recordSoleSwitchOffFall: (fall) => {
      this.powerFigureChecks.recordSoleSwitchOffFall(fall);
      const learned = this.learnedPowerPeakState.learnFromWitnessedSwitchOff(
        fall, this.readPowerSourceDeviceId(fall.deviceId),
      );
      // The device's planned figure is set when its snapshot is built: rebuild it
      // now, or a device that stays quiet once off is restored at the old figure.
      if (!learned) return;
      void this.deps.refreshSnapshotAfterLearnedPeak().catch((error: unknown) => {
        this.deps.getStructuredLogger('devices').warn({
          event: 'learned_peak_refresh_failed', deviceId: fall.deviceId, err: normalizeError(error),
        });
      });
    },
  };

  constructor(private readonly deps: FlowBackedDeviceStateDeps) {
    this.learnedPowerPeakState = createLearnedPowerPeakState({
      getStore: () => deps.getLearnedPowerPeakStore(),
      getPeaks: () => deps.getLearnedPowerPeaks(),
      deviceControl: deps.deviceControl,
      timers: deps.timers,
      getStructuredLogger: () => deps.getStructuredLogger('devices'),
    });
    this.powerFigureChecks = createPowerFigureChecks(
      () => deps.getUserdataDatabase(),
      () => ({
        expectedPowerKwOverrides: deps.getExpectedPowerKwOverrides(),
        lastKnownPowerKw: deps.getLearnedPowerPeaks(),
      }),
      (deviceId) => deps.getDeviceManager()?.getSnapshotByDeviceId(deviceId)?.externalPowerSocket?.id,
    );
  }

  /** The figures this state keeps for a device, as clearable per-device data: typed, learned and measured. */
  get dataHolders(): readonly DeviceDataHolder[] {
    return [
      {
        name: DEVICE_EXPECTED_POWER_OVERRIDES,
        deviceIds: () => (
          this.hasReadExpectedPowerOverrides() ? Object.keys(this.deps.getExpectedPowerKwOverrides()) : null
        ),
        clear: (ids) => this.forgetExpectedPowerOverrides(ids),
      },
      this.learnedPowerPeakState.dataHolder,
      this.powerFigureChecks.dataHolder,
    ];
  }

  private hasReadExpectedPowerOverrides(): boolean {
    return !this.expectedPowerOverridesUnread
      || this.loadExpectedPowerOverrides({ authority: 'held', onOverrideChanged: () => {} });
  }

  private forgetExpectedPowerOverrides(ids: ReadonlySet<string>): boolean {
    if (!this.hasReadExpectedPowerOverrides()) return false;
    const overrides = this.deps.getExpectedPowerKwOverrides();
    const kept = withoutEntries(overrides, (deviceId) => ids.has(deviceId));
    if (kept === overrides) return true;
    // Settings first: a failed write keeps the figures held, so the clear is tried again.
    this.deps.persistence.saveExpectedPowerOverrides({ ...kept });
    for (const deviceId of ids) {
      // The shared live map is the record every reader holds.
      delete overrides[deviceId];
      this.unpersistedExpectedOverrideDeviceIds.delete(deviceId);
    }
    return true;
  }

  /** The capability values Flow cards reported for one device. */
  getFlowReportedCapabilitiesForDevice(deviceId: string): FlowReportedCapabilitiesForDevice {
    return readFlowReportedCapabilitiesForDevice(this.deps.getFlowReportedCapabilities(), deviceId);
  }

  /** Every device a Flow card has reported a capability for. */
  getFlowReportedDeviceIds(): string[] {
    return getFlowReportedDeviceIds(this.deps.getFlowReportedCapabilities());
  }

  /** Where a device's power reading comes from: its assigned socket, or the device itself. */
  private readPowerSourceDeviceId(deviceId: string): string {
    return this.deps.getDeviceManager()?.getSnapshotByDeviceId(deviceId)?.externalPowerSocket?.id ?? deviceId;
  }

  readPowerHistorySource(deviceId: string): string | undefined {
    const manager = this.deps.getDeviceManager();
    const assigned = manager?.getSnapshotByDeviceId(deviceId)?.externalPowerSocket?.id;
    if (!assigned || !this.deps.deviceControl.hasSavedPowerSource(deviceId, assigned)) return undefined;
    const setup = manager?.readDevicePowerSetup();
    const target = setup?.devices.find((entry) => entry.id === deviceId);
    if (!setup || target?.sourceId !== assigned) return undefined;
    const socket = findMeteringSocket(target, setup.meteringSockets, assigned);
    return socket && meteringSocketState(target, socket) === 'selectable' ? assigned : undefined;
  }

  saveLearnedPowerFromHistory(deviceId: string, peak: MeterHistoryPeak) {
    return this.learnedPowerPeakState.saveFromHistory(deviceId, peak);
  }

  /** Write-through of the learned measured peaks. */
  persistLearnedPeaks(): void {
    this.learnedPowerPeakState.persist();
  }

  setExpectedOverride(deviceId: string, kw: number): boolean {
    if (this.deps.getSteppedLoadProfile(deviceId)) {
      throw new Error(
        'Stepped load devices use configured planning power per step; '
        + 'expected power override is not supported.',
      );
    }
    const overrides = this.deps.getExpectedPowerKwOverrides();
    const existing = overrides[deviceId];
    if (
      !this.unpersistedExpectedOverrideDeviceIds.has(deviceId)
      && typeof existing?.kw === 'number'
      && Math.abs(existing.kw - kw) <= EXPECTED_OVERRIDE_EQUALS_EPSILON_KW
    ) {
      // The same figure, now the Flow's: record who sets it, so the owner is
      // sent to the Flow rather than offered a figure the Flow would overwrite.
      if (existing.origin !== 'flow') {
        overrides[deviceId] = { ...existing, origin: 'flow' };
        this.persistExpectedPowerOverrides(deviceId, overrides);
      }
      return false;
    }
    overrides[deviceId] = { kw, ts: Date.now(), origin: 'flow' };
    // Persist immediately. This is the owner's own figure for a device, entered
    // deliberately; losing it to a restart is how it used to silently revert to
    // whatever PELS could infer.
    this.persistExpectedPowerOverrides(deviceId, overrides);
    this.deps.syncHeadroomUsageObservation(deviceId, kw);
    return true;
  }

  /**
   * Write the manual figures, keeping the in-memory record and settings honest
   * about each other.
   *
   * The in-memory mutation stands either way — the run must honour what the
   * owner typed — but a device whose write did not land stays marked, so the
   * equality short-circuit above lets the same value through again instead of
   * reporting "unchanged" for a figure that never reached settings.
   */
  private persistExpectedPowerOverrides(
    deviceId: string,
    overrides: DeviceExpectedPowerOverrides,
  ): void {
    // Never write over a record nobody has read. The boot read classifies an
    // unreadable key as `unavailable`, and writing the map we happen to hold
    // would erase every figure the owner typed on an earlier run.
    if (this.expectedPowerOverridesUnread && !this.loadExpectedPowerOverrides({
      // The figure being persisted is already in the map and is the newest
      // instruction there is, so this late read may only fill in the devices it
      // does not carry. Nothing to notify: `setExpectedOverride` syncs the
      // headroom observation for the device it just changed.
      authority: 'held',
      onOverrideChanged: () => {},
    })) {
      this.unpersistedExpectedOverrideDeviceIds.add(deviceId);
      return;
    }
    try {
      this.deps.persistence.saveExpectedPowerOverrides(overrides);
      this.unpersistedExpectedOverrideDeviceIds.delete(deviceId);
    } catch (error) {
      this.unpersistedExpectedOverrideDeviceIds.add(deviceId);
      this.deps.getStructuredLogger('devices').error({
        event: 'expected_power_override_write_failed',
        deviceId,
        err: normalizeError(error),
      });
    }
  }

  /**
   * Read the owner's manual expected-power figures out of settings and adopt
   * them into the live map, answering whether the read RESOLVED.
   *
   * `unavailable` is an unreadable key, not an empty record, so the in-memory
   * map is left alone and the write path stays fenced until a read succeeds
   * (`feedback_homey_sdk_unreliable`, `notes/persisted-settings-state.md`). A
   * resolved-empty record is a real answer and adopts normally.
   *
   * The caller states the authority because the readers genuinely disagree about
   * which side is newer — see {@link ExpectedOverrideAuthority}.
   */
  private loadExpectedPowerOverrides(params: {
    authority: ExpectedOverrideAuthority;
    onOverrideChanged: (deviceId: string, kw: number) => void;
  }): boolean {
    const resolved = applyExpectedPowerOverrides(
      this.deps.persistence.loadExpectedPowerOverrides(),
      this.deps.getExpectedPowerKwOverrides(),
      params.authority,
      params.onOverrideChanged,
    );
    // Any read that resolved — a stored record or a confirmed-empty one — is
    // proof the key is legible, which is all the write fence was waiting for.
    if (resolved) this.expectedPowerOverridesUnread = false;
    return resolved;
  }

  /**
   * Adopt a persisted CHANGE to the manual figures into the running app — the
   * settings-UI write path, dispatched by the settings handler for
   * `DEVICE_EXPECTED_POWER_OVERRIDES`.
   *
   * The runtime resolves expected power from the in-memory map, not from the
   * settings key (which is otherwise read only at boot), so without this an
   * owner's new figure would sit in storage until the next restart. The record
   * has the authority here: it is what the owner just wrote, down to the device
   * they cleared out of it. The headroom sync is the same seam
   * `setExpectedOverride` uses, so the settings-UI writer and the Flow writer
   * leave the app in the same state.
   */
  reloadExpectedPowerOverrides(): void {
    void this.loadExpectedPowerOverrides({
      authority: 'persisted',
      onOverrideChanged: (deviceId, kw) => this.deps.syncHeadroomUsageObservation(deviceId, kw),
    });
  }

  /**
   * Turn typed figures on unmetered relays PELS limits into last-resort grants
   * (`typedPowerFigureConversion.ts`). Called on each accepted device read; it
   * looks once per boot. Most installs have no typed figure, and the call ends
   * there. A failed write leaves the figures for the next boot.
   */
  convertTypedPowerFigures(): void {
    if (this.typedPowerFiguresChecked || this.expectedPowerOverridesUnread) return;
    const overrides = this.deps.getExpectedPowerKwOverrides();
    if (!hasTypedPowerFigures(overrides)) {
      this.typedPowerFiguresChecked = true;
      return;
    }
    const setup = this.deps.getDeviceManager()?.readDevicePowerSetup();
    if (!setup) return;
    this.typedPowerFiguresChecked = true;
    const grants = resolveTypedPowerFigureGrants(overrides, setup.devices, this.deps.deviceControl);
    const deviceIds = Object.keys(grants);
    if (deviceIds.length === 0) return;
    const logger = this.deps.getStructuredLogger('devices');
    if (!this.deps.deviceControl.grantLastResortDevices(grants)) {
      logger.warn({ event: 'typed_power_figure_conversion_failed', deviceIds });
      return;
    }
    // The shared live map is the record every reader holds.
    for (const deviceId of deviceIds) delete overrides[deviceId];
    try {
      this.deps.persistence.saveExpectedPowerOverrides(overrides);
    } catch (error) {
      // The grants stand; the next boot finds the figures again and only removes them.
      logger.error({ event: 'expected_power_override_write_failed', deviceIds, err: normalizeError(error) });
    }
    for (const deviceId of deviceIds) {
      logger.info({ event: 'typed_power_figure_converted_to_last_resort', deviceId, maximumW: grants[deviceId] });
    }
  }

  /**
   * Restore every persisted record this helper owns: flow-reported capabilities,
   * the owner's manual expected-power figures, and the peaks PELS observed for
   * itself. One entry point because they are all restored in the same startup
   * step, each keeping its own transient-miss rule.
   */
  loadPersistedState(): void {
    this.loadFlowReportedCapabilities();
    void this.loadExpectedPowerOverrides({
      authority: 'held',
      onOverrideChanged: () => {
        // Nothing to notify at boot: the plan engine does not exist yet, and the
        // first plan build reads the restored map anyway.
      },
    });
    this.learnedPowerPeakState.load();
  }

  private loadFlowReportedCapabilities(): void {
    const read = this.deps.persistence.loadFlowReportedCapabilities();
    if (read.state === 'unavailable') return;
    const parsed = read.capabilities;
    const filtered = this.filterAvailableFlowReportedCapabilities(parsed);
    this.deps.setFlowReportedCapabilities(filtered);
    if (JSON.stringify(parsed) === JSON.stringify(filtered)) {
      return;
    }
    this.deps.persistence.saveFlowReportedCapabilities(filtered);
    this.deps.getStructuredLogger('devices').info({
      event: 'flow_backed_state_cleared',
      reasonCode: 'cards_unavailable',
      previousDeviceCount: Object.keys(parsed).length,
      remainingDeviceCount: Object.keys(filtered).length,
    });
  }

  reportFlowBackedCapability(
    deviceId: string,
    capabilityId: FlowReportedCapabilityId,
    value: boolean | number | string,
    reportedAt?: number,
  ): FlowBackedCapabilityReportOutcome {
    if (!this.isFlowReportedCapabilityAvailable(capabilityId)) {
      return {
        kind: 'noop',
        valueChanged: false,
        freshnessAdvanced: false,
      };
    }
    const update = upsertFlowReportedCapability(
      this.deps.getFlowReportedCapabilities(), deviceId, capabilityId, value, reportedAt ?? Date.now(),
    );
    if (update.stateChanged || (capabilityId === EV_SOC_CAPABILITY_ID && update.freshnessAdvanced)) {
      this.deps.persistence.saveFlowReportedCapabilities(this.deps.getFlowReportedCapabilities());
    }
    if (update.stateChanged) {
      this.deps.getDeviceManager()?.reprojectFlowReport(deviceId, capabilityId, update.entry);
    } else if (update.freshnessAdvanced) {
      this.syncFlowBackedObservationFreshness(deviceId, capabilityId, update.entry.reportedAt);
    }
    return resolveFlowBackedCapabilityReportOutcome(update);
  }

  private syncFlowBackedObservationFreshness(
    deviceId: string,
    capabilityId: FlowReportedCapabilityId,
    reportedAt: number,
  ): void {
    // Resolved once. Every use below was `getDeviceManager()?.…`, and each of
    // those optional chains is a branch this method is charged for.
    const transport = this.deps.getDeviceManager();
    const snapshot = transport?.getSnapshot();
    if (!transport || !snapshot) return;
    // Probe-widened: the stored snapshot physically carries the observed SoC bag
    // the base type omits, and this seam mutates its freshness in place.
    const device: (TargetDeviceSnapshot & StateOfChargeObservedProbe) | undefined = snapshot
      .find((entry) => entry.id === deviceId);
    if (!device || device.flowBacked !== true) return;
    if (!isFlowReportedObservationCapabilityId(capabilityId)) {
      return;
    }
    if (capabilityId === EV_SOC_CAPABILITY_ID) {
      if (transport.isFlowBackedCapability(deviceId, capabilityId) !== true) return;
      // A car-sourced level is NOT the flow card's to keep alive. This helper
      // spreads the previous reading forward, so without this guard a flow card
      // that keeps firing would re-stamp the CAR's percentage as this charger's
      // own observation — laundering one device's reading into another's, and
      // outliving the association that justified adopting it.
      if (hasObservedStateOfCharge(device) && device.stateOfCharge.source.kind === 'car') return;
      updateStateOfChargeObservationFreshness(device, reportedAt);
      // Dispatched since stage 6 of the snapshot decomposition. This branch
      // advances `stateOfCharge` freshness AND re-resolves `level`
      // (`withLevel`), so a heartbeat can give a charger a level it did
      // not have. The reader an earlier comment here said did not exist is
      // `toPlanDevice`, which reads `stateOfCharge` off the observer's record
      // now — and the objectives layer behind it, which drops samples whose
      // `level.observedAtMs` is older than 30 minutes and reports
      // `objective_progress_stale` for a level that never became `known`.
      //
      // The plan rebuild that non-dispatch avoided is no longer reachable: an
      // observation never rebuilds the plan (root `AGENTS.md` § Control Flow),
      // and the realtime EV-SoC rebuild gate it named is gone.
      transport.dispatchObservedStateForDevice(deviceId, capabilityId);
      return;
    }
    const nextFreshDataMs = Math.max(device.lastFreshDataMs ?? 0, reportedAt);
    if (nextFreshDataMs <= (device.lastFreshDataMs ?? 0)) return;
    device.lastFreshDataMs = nextFreshDataMs;
    device.lastUpdated = nextFreshDataMs;
    // Steady (no value change) flow-backed reports only advance freshness in
    // place; dispatch so the projection-fed freshness reader stays faithful
    // instead of marking the device stale until the next value change/refresh.
    transport.dispatchObservedStateForDevice(deviceId, capabilityId);
  }

  async getHomeyDeviceForFlow(deviceId: string): Promise<FlowInventoryDevice | undefined> {
    return this.deps.getDeviceManager()?.readFlowInventoryDevice(deviceId);
  }

  async getHomeyDevicesForFlow(): Promise<FlowInventoryDevice[]> {
    const nowMs = Date.now();
    const cached = this.flowDeviceAutocompleteCache;
    if (cached && nowMs - cached.fetchedAtMs < FLOW_DEVICE_AUTOCOMPLETE_CACHE_MS) {
      return cached.devices;
    }
    if (this.flowDeviceAutocompleteRequest) {
      return this.flowDeviceAutocompleteRequest;
    }
    this.flowDeviceAutocompleteRequest = (async () => {
      const devices = await (this.deps.getDeviceManager()?.readDeviceInventory(collectFlowInventory) ?? []);
      this.flowDeviceAutocompleteCache = {
        devices,
        fetchedAtMs: Date.now(),
      };
      return this.flowDeviceAutocompleteCache.devices;
    })().finally(() => {
      this.flowDeviceAutocompleteRequest = undefined;
    });
    return this.flowDeviceAutocompleteRequest;
  }

  async emitFlowBackedRefreshRequests(deviceIds: string[]): Promise<void> {
    if (deviceIds.length === 0) return;
    if (!this.areFlowBackedCardsAvailable()) return;
    const refreshTrigger = this.deps.getFlowBackedRefreshTrigger();
    if (refreshTrigger.state === 'unavailable') return;
    const devices = await this.getHomeyDevicesForFlow();
    const deviceById = new Map(devices.map((device) => [device.id, device]));
    const flowReportedCapabilities = this.deps.getFlowReportedCapabilities();
    const ignoredNativeEvFlowIds = new Set(
      this.deps.getDeviceConfiguration()
        .filter((device) => (
          device.controlAdapter !== undefined && !flowReportedCapabilities[device.id]?.measure_battery
        ))
        .map((device) => device.id),
    );
    const eligibleDeviceIds = getFlowRefreshRequestedDeviceIds(flowReportedCapabilities, devices, deviceIds)
      .filter((deviceId) => !ignoredNativeEvFlowIds.has(deviceId));
    if (eligibleDeviceIds.length === 0) return;
    const seen = new Set<string>();
    const triggers: Array<{ deviceId: string; trigger: Promise<unknown> }> = [];
    for (const rawDeviceId of eligibleDeviceIds) {
      const deviceId = rawDeviceId.trim();
      if (!deviceId || seen.has(deviceId)) continue;
      seen.add(deviceId);
      const device = deviceById.get(deviceId);
      this.deps.getStructuredLogger('devices').info({
        event: 'flow_backed_refresh_requested',
        deviceId,
        deviceName: device?.name,
      });
      triggers.push({
        deviceId,
        trigger: refreshTrigger.trigger({ deviceId }),
      });
    }
    if (triggers.length > 0) {
      const results = await Promise.allSettled(triggers.map(({ trigger }) => trigger));
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') continue;
        this.deps.getStructuredLogger('devices').warn({
          event: 'flow_backed_refresh_request_failed',
          deviceId: triggers[index]?.deviceId,
          err: normalizeError(result.reason),
        });
      }
    }
  }

  areFlowBackedCardsAvailable(): boolean {
    if (typeof this.flowBackedCardsAvailable === 'boolean') {
      return this.flowBackedCardsAvailable;
    }
    this.flowBackedCardsAvailable = this.deps.isFlowCardAvailable('action', 'report_flow_backed_device_onoff')
      && this.deps.isFlowCardAvailable('trigger', 'flow_backed_device_refresh_requested');
    return this.flowBackedCardsAvailable;
  }

  private isFlowReportedCapabilityAvailable(capabilityId: FlowReportedCapabilityId): boolean {
    if (capabilityId === EV_SOC_CAPABILITY_ID) {
      return this.deps.isFlowCardAvailable('action', 'report_evcharger_battery_level');
    }
    return this.areFlowBackedCardsAvailable();
  }

  private filterAvailableFlowReportedCapabilities(
    state: FlowReportedCapabilitiesByDevice,
  ): FlowReportedCapabilitiesByDevice {
    const next: FlowReportedCapabilitiesByDevice = {};
    for (const [deviceId, entries] of Object.entries(state)) {
      const filteredEntries = Object.fromEntries(
        Object.entries(entries).filter(([capabilityId]) => (
          this.isFlowReportedCapabilityAvailable(capabilityId as FlowReportedCapabilityId)
        )),
      ) as FlowReportedCapabilitiesForDevice;
      if (Object.keys(filteredEntries).length > 0) {
        next[deviceId] = filteredEntries;
      }
    }
    return next;
  }
}

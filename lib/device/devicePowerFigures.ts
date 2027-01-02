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
import { normalizeError } from '../utils/errorUtils';
import { withoutEntries } from '../utils/settingsHolder';
import { DEVICE_EXPECTED_POWER_OVERRIDES } from '../utils/settingsKeys';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { Logger as PinoLogger } from '../logging/logger';
import type { DeviceTransport } from './deviceTransport';
import type { SoleSwitchOffFallRecording } from '../ports/soleSwitchOffFalls';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { DevicePersistencePort } from './devicePersistencePort';
import type { DeviceControlSettings } from './deviceControlSettings';
import type { DeviceExpectedPowerOverrides } from '../../packages/contracts/src/types';

/**
 * Dependencies for {@link DevicePowerFigures}. `expectedPowerKwOverrides` is
 * shared with `DeviceTransport`, so the helper mutates the same object via the
 * getter.
 */
export type DevicePowerFiguresDeps = {
  persistence: Pick<DevicePersistencePort, 'loadExpectedPowerOverrides' | 'saveExpectedPowerOverrides'>;
  getStructuredLogger: (component: string) => PinoLogger;
  getDeviceManager: () => DeviceTransport | undefined;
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

export class DevicePowerFigures {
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

  constructor(private readonly deps: DevicePowerFiguresDeps) {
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
   * Restore both persisted records this helper owns: the owner's manual
   * expected-power figures and the peaks PELS observed for itself. Each keeps
   * its own transient-miss rule.
   */
  loadPersistedState(): void {
    void this.loadExpectedPowerOverrides({
      authority: 'held',
      onOverrideChanged: () => {
        // Nothing to notify at boot: the plan engine does not exist yet, and the
        // first plan build reads the restored map anyway.
      },
    });
    this.learnedPowerPeakState.load();
  }
}

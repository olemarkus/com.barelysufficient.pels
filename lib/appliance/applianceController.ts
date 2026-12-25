import type { SettingsUiAppliance } from '../../packages/contracts/src/settingsUi/appliances';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  APPLIANCE_SETTINGS, DEFAULT_APPLIANCE_SETTINGS, readApplianceSettings, type ApplianceSettingsMap,
} from '../../packages/shared-domain/src/settings/applianceSettings';
import { getLogger } from '../logging/logger';
import type {
  ApplianceAdmission, ApplianceAdmissionRequest, ApplianceCommandSink, ApplianceDeviceRead, ApplianceProgramAction,
  ApplianceSource, ApplianceUiRead,
} from '../ports/appliance';
import type { SettingsPort } from '../ports/homeyRuntime';
import { normalizeError } from '../utils/errorUtils';
import { getHourStartInTimeZone } from '../utils/hourBuckets';
import {
  applyApplianceDelivery, decideApplianceTick, type ApplianceDelivery, type ApplianceDeviceState,
  type ApplianceSessionEvent, type ApplianceTickDecision, type ApplianceTickInput,
} from './applianceSession';
import { ApplianceSessionStore } from './applianceSessionStore';
import { describeApplianceForUi, describeApplianceShown } from './applianceStatus';
import { nextApplianceTimeOfDay } from './applianceTime';

const logger = getLogger('appliance');
/** The price horizon each tick reads: ready-by is never more than a day and a half ahead. */
const PRICE_HORIZON_MS = 48 * 60 * 60_000;
/**
 * Runs each appliance's program sessions on a clock (`notes/appliance-programs.md`).
 * Each tick reads the appliances from the device layer, their settings, the
 * latest plan's room verdicts and last-resort read for the tick's time, and
 * the price horizon, and sends at most one command per appliance. It ends by
 * handing the planner the start and resume requests it stands on, the whole
 * set, also when it fails or stops early, and records each start or resume
 * that left PELS. A device observation never triggers a tick or a plan
 * rebuild. In Simulation mode it decides and logs alike and sends nothing,
 * but for the resume of a pause that was real. A tick that changes what the
 * settings UI shows of an appliance (its status, or the need its reading
 * gives) says so once.
 */
export class ApplianceController implements ApplianceUiRead {
  private readonly store: ApplianceSessionStore;
  private ticking = false;
  private readonly unavailableLogged = new Set<string>();
  /** The setup need last logged per appliance, so a blocked command logs once until it changes. */
  private readonly blockedLogged = new Map<string, string>();
  /** The last settings read that could be read, so a failed read never looks like every appliance switched off. */
  private acceptedSettings: ApplianceSettingsMap | null = null;
  /** What the settings UI showed of the appliances after the last tick (`describeApplianceShown`). */
  private shown: string | null = null;

  // eslint-disable-next-line max-params -- Direct owner collaborators, not an argument bag.
  constructor(
    private readonly source: ApplianceSource,
    private readonly settings: SettingsPort,
    private readonly admission: ApplianceAdmission,
    private readonly buildPriceHorizon: (startMs: number, endMs: number) => readonly PriceHorizonEntry[],
    private readonly sink: ApplianceCommandSink,
    private readonly isSimulation: () => boolean,
    private readonly getTimeZone: () => string,
    /** A tick changed what the settings UI shows of an appliance: an open page should read it again. */
    private readonly onUiReadChanged: () => void,
  ) {
    this.store = new ApplianceSessionStore(settings);
  }

  /** Each appliance PELS reads, with its status from this owner's own record, for the settings UI. */
  readForUi(nowMs: number): SettingsUiAppliance[] {
    return this.source.devices().map((device) => describeApplianceForUi(
      device, this.store.read(device.id), this.source.readiness(device.id, 'start'), nowMs,
    ));
  }

  async tick(nowMs: number): Promise<void> {
    if (this.ticking) {
      // Dropped: nothing stands on this tick, and the one still running hands over its set when it ends.
      this.admission.submit([], nowMs);
      return;
    }
    this.ticking = true;
    const requests: ApplianceAdmissionRequest[] = [];
    try {
      const before = this.shown ?? this.readShown(nowMs);
      await this.runTick(nowMs, requests);
      this.shown = this.readShown(nowMs);
      if (this.shown !== before) this.onUiReadChanged();
    } catch (error) {
      logger.error({ event: 'appliance_tick_failed', err: normalizeError(error) });
    } finally {
      // Every exit replaces the set: what this tick did not reach stands on nothing.
      this.admission.submit(requests, nowMs);
      this.ticking = false;
    }
  }

  /** What the settings UI shows now, without asking a command's readiness. */
  private readShown(nowMs: number): string {
    return JSON.stringify(this.source.devices().map((device) => (
      describeApplianceShown(device, this.store.read(device.id), nowMs)
    )));
  }

  private async runTick(nowMs: number, requests: ApplianceAdmissionRequest[]): Promise<void> {
    const devices = this.source.devices();
    if (devices.length === 0) return;
    const settings = this.readSettings();
    if (settings === null) return;
    const grid = this.admission.read(nowMs);
    const prices = this.buildPriceHorizon(nowMs, nowMs + PRICE_HORIZON_MS);
    const timeZone = this.getTimeZone();
    const hourStartMs = getHourStartInTimeZone(new Date(nowMs), timeZone);
    for (const device of devices) {
      const deviceSettings = settings[device.id] ?? DEFAULT_APPLIANCE_SETTINGS;
      const request = await this.tickDevice(device, {
        nowMs, hourStartMs, device, settings: deviceSettings, grid, prices,
        readyByMs: nextApplianceTimeOfDay(deviceSettings.readyBy, nowMs, timeZone),
      });
      if (request !== null) requests.push(request);
    }
  }

  /** `appliance_settings` as last read; `null` until a read succeeds, and nothing ticks before one. */
  private readSettings(): ApplianceSettingsMap | null {
    try {
      const raw = this.settings.get(APPLIANCE_SETTINGS);
      if (isUnknownRecord(raw)) this.acceptedSettings = readApplianceSettings(raw);
      else if ((raw === null || raw === undefined) && !this.settings.getKeys().includes(APPLIANCE_SETTINGS)) {
        this.acceptedSettings = {};
      }
    } catch (error) {
      logger.warn({ event: 'appliance_settings_unreadable', err: normalizeError(error) });
    }
    return this.acceptedSettings;
  }

  /** One appliance's tick; the request it stands on for the planner afterwards, if any. */
  private async tickDevice(
    device: ApplianceDeviceRead, input: ApplianceTickInput,
  ): Promise<ApplianceAdmissionRequest | null> {
    const { id: deviceId } = device;
    const read = this.store.read(deviceId);
    if (read.kind === 'unavailable') {
      if (!this.unavailableLogged.has(deviceId)) {
        logger.warn({ event: 'appliance_sessions_unavailable', deviceId });
        this.unavailableLogged.add(deviceId);
      }
      return null;
    }
    this.unavailableLogged.delete(deviceId);
    const decision = decideApplianceTick(read.state, input);
    this.logEvents(deviceId, decision.events);
    if (decision.kind === 'hold') {
      this.persist(deviceId, read.state, decision.state);
      const { request } = decision;
      // Only a command that could leave PELS now may ask the planner to keep room for it.
      return request !== null && this.canLeave(deviceId, request.action) ? request : null;
    }
    await this.dispatch(deviceId, read.state, decision, input);
    // A command that was let go asks for nothing more, whatever came of it.
    return null;
  }

  private canLeave(deviceId: string, command: ApplianceProgramAction): boolean {
    return this.simulates(command) || this.source.readiness(deviceId, command) === 'ready';
  }

  /** A resume always goes out: the pause it undoes was real, even when Simulation mode came on since. */
  private simulates(command: ApplianceProgramAction): boolean {
    return this.isSimulation() && command !== 'resume';
  }

  /** Send a command the session spent, or hold it while the owner must set something up first. */
  private async dispatch(
    deviceId: string, before: ApplianceDeviceState, decision: Extract<ApplianceTickDecision, { kind: 'send' }>,
    input: ApplianceTickInput,
  ): Promise<void> {
    const { nowMs } = input;
    const { command, state: decided, unspent } = decision;
    const simulated = this.simulates(command);
    const readiness = this.source.readiness(deviceId, command);
    if (!simulated && readiness !== 'ready') {
      // Not spent: nothing can leave PELS until the owner sets it up.
      this.logBlocked(deviceId, command, readiness, 'appliance_command_blocked');
      this.persist(deviceId, before, unspent);
      return;
    }
    // Spent before it is sent: a restart or a missing answer never sends it twice.
    this.persist(deviceId, before, decided);
    const delivery = simulated ? 'simulated' : await this.send(deviceId, command);
    if (delivery === 'unsent') {
      // Nothing left PELS: the command goes back unspent, exactly as it was decided on.
      this.logBlocked(deviceId, command, delivery, 'appliance_command_unsent');
      this.persist(deviceId, decided, unspent);
      return;
    }
    this.blockedLogged.delete(deviceId);
    logger.info({ event: `appliance_${command}_sent`, deviceId, delivery, simulated, reason: decision.reason });
    this.recordStart(deviceId, command, delivery, input);
    const after = applyApplianceDelivery(decided, command, delivery, nowMs);
    this.logEvents(deviceId, after.events);
    this.persist(deviceId, decided, after.state);
  }

  /**
   * A start or resume that may have reached the machine, on an appliance with
   * a Maximum power that the planner judges: the planner keeps room for it as
   * for a last-resort start, also when the latest start or the hour limit
   * sent it regardless.
   */
  private recordStart(
    deviceId: string, command: ApplianceProgramAction, delivery: ApplianceDelivery, input: ApplianceTickInput,
  ): void {
    const { maximumW } = input.settings;
    if (command === 'pause' || maximumW === undefined || input.grid.room.kind === 'no_limit') return;
    if (delivery !== 'sent' && delivery !== 'unknown') return;
    this.admission.recordStart({ deviceId, maximumW, atMs: input.nowMs });
  }

  private logBlocked(deviceId: string, command: ApplianceProgramAction, why: string, event: string): void {
    if (this.blockedLogged.get(deviceId) === `${command}:${why}`) return;
    logger.info({ event, deviceId, command, setupNeed: why });
    this.blockedLogged.set(deviceId, `${command}:${why}`);
  }

  private async send(deviceId: string, action: ApplianceProgramAction): Promise<ApplianceDelivery | 'unsent'> {
    try {
      return await this.sink.applyApplianceProgram({ deviceId, action });
    } catch (error) {
      logger.warn({ event: 'appliance_command_unanswered', deviceId, command: action, err: normalizeError(error) });
      return 'unknown';
    }
  }

  private persist(deviceId: string, before: ApplianceDeviceState, after: ApplianceDeviceState): void {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.store.write(deviceId, after);
  }

  private logEvents(deviceId: string, events: readonly ApplianceSessionEvent[]): void {
    for (const payload of events) logger.info({ ...payload, deviceId });
  }
}

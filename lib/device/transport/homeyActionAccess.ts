import { assertDeviceWriteCurrent } from '../../utils/deviceWriteFence';
import { httpRequest, type HttpResponse } from '../../utils/httpRequest';
import { HomeyActionAccessError } from './homeyActionAccessError';
import { HomeyActionRunError } from './homeyActionRunError';
import type { ChargingAccessStatus } from '../../../packages/contracts/src/chargingControl';
import type { Logger } from '../../utils/types';
import type { SettingsPort } from '../../ports/homeyRuntime';
import { HomeyRequestTimeoutError } from '../../utils/errorUtils';
import { HomeyRequestInFlightError } from '../../utils/homeyRequestInFlightError';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import type { WriteAnswerTimes } from './writeAnswerTimes';

/** An adapter-resolved Homey Flow action card run, never supplied by the settings UI. */
export type HomeyFlowAction = {
  ownerUri: string;
  cardId: string;
  args: Readonly<Record<string, unknown>>;
};

/**
 * What an action is run for: a charger's current (`chargingCurrentControl.ts`),
 * waking a car (`carWakeHost.ts`), an inverter's own zero export (`inverterAppActions.ts`),
 * a home battery's command or hand-back (`homeBatteryAppActions.ts`), or an
 * appliance's program start, pause or resume (`applianceAppActions.ts`). It
 * names the failure event and whether the action is a write or a mode observation.
 */
export type HomeyActionPurpose = 'charging_current' | 'home_battery' | 'charging_phase'
  | 'home_battery_mode_observation' | 'car_wake' | 'inverter' | 'appliance';

const ACTION_FAILED_EVENT: Record<HomeyActionPurpose, string> = {
  charging_current: 'charging_current_action_failed',
  home_battery: 'home_battery_action_failed',
  charging_phase: 'charging_phase_action_failed',
  home_battery_mode_observation: 'home_battery_mode_observation_failed',
  car_wake: 'car_wake_action_failed',
  inverter: 'inverter_action_failed',
  appliance: 'appliance_action_failed',
};

/** Configuration, not a cache. Only this backend owner reads or writes it. */
export const HOMEY_FLOW_API_KEY = '_homey_flow_api_key';
const READ_TIMEOUT_MS = 10_000;
const DENIED_ACCESS_RETRY_MS = 60_000;
const WRITE_TIMEOUT_MS = 15_000;
const MODE_OBSERVATION_TIMEOUT_MS = 5_000;
const LATE_RESPONSE_TIMEOUT_MS = 120_000;

export type HomeyActionAccessHomey = {
  settings: SettingsPort;
  api: { getLocalUrl(): Promise<string> };
  cloud: { getHomeyId(): Promise<string> };
};

function readKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || /\s/u.test(value)) {
    throw new HomeyActionAccessError('unavailable');
  }
  return value;
}

/**
 * Owns one Homey's optional user key, the owner's Homey API key with Flow
 * permission, and runs the device-owned Flow action cards that only it may run:
 * a charger's current and a home battery's command, whichever integration
 * resolved them. One key, one generation and one in-flight guard per device
 * serve both. App credentials continue to own ordinary reads and capability
 * writes. Checking or saving access sends no device command.
 */
export class HomeyActionAccess {
  private key = '';
  private generation = 0;
  private accessState: ChargingAccessStatus['state'] = 'not_configured';
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private deniedRetryAtMs = 0;
  private deniedCheck: Promise<void> | undefined;

  constructor(
    private readonly homey: HomeyActionAccessHomey,
    private readonly logger: Pick<Logger, 'structuredLog'>,
    private readonly answerTimes: Pick<WriteAnswerTimes, 'timeWrite'>,
  ) {}

  status(): ChargingAccessStatus {
    this.sync();
    return { configured: this.key.length > 0, state: this.accessState };
  }

  async check(): Promise<ChargingAccessStatus> {
    this.sync();
    if (!this.key) return this.status();
    const generation = this.generation;
    try {
      await this.verify(this.key);
      if (generation === this.generation) this.accessState = 'ready';
    } catch (error) {
      if (generation === this.generation) this.noteFailure(error);
    }
    return this.status();
  }

  /** Full device observations recover denied access even when no command can be admitted. */
  retryDeniedAccess(nowMs: number): Promise<void> {
    if (this.deniedCheck !== undefined) return this.deniedCheck;
    if (this.status().state !== 'permission_denied' || nowMs < this.deniedRetryAtMs) return Promise.resolve();
    this.deniedRetryAtMs = nowMs + DENIED_ACCESS_RETRY_MS;
    this.deniedCheck = this.check().then(() => undefined).finally(() => { this.deniedCheck = undefined; });
    return this.deniedCheck;
  }

  async save(body: unknown): Promise<ChargingAccessStatus> {
    if (!isUnknownRecord(body) || typeof body.key !== 'string') throw new HomeyActionAccessError('unavailable');
    const candidate = readKey(body.key.trim());
    this.sync();
    const generation = ++this.generation;
    await this.verify(candidate);
    // Removal or replacement while validation was outstanding wins.
    if (generation !== this.generation) throw new HomeyActionAccessError('unavailable');
    this.homey.settings.set(HOMEY_FLOW_API_KEY, candidate);
    this.key = candidate;
    this.accessState = 'ready';
    return this.status();
  }

  remove(): ChargingAccessStatus {
    this.homey.settings.unset(HOMEY_FLOW_API_KEY);
    this.generation++;
    this.key = '';
    this.accessState = 'not_configured';
    return this.status();
  }

  /** Whether an action for `deviceId` is still outstanding, even past its caller's timeout. */
  isActionInFlight(deviceId: string): boolean {
    return this.inFlight.has(deviceId);
  }

  /**
   * Run one action card for `deviceId`. Called only by device transport under
   * the actuator's current command. One action per device runs at a time: a
   * second while one is outstanding (even past its caller's timeout) is
   * refused unsent with `HomeyRequestInFlightError`, never queued. `assertAuthorized` is checked again just before the
   * POST, after the Homey target resolved.
   */
  async runAction(
    deviceId: string,
    action: HomeyFlowAction,
    purpose: HomeyActionPurpose,
    assertAuthorized: () => void,
  ): Promise<void> {
    this.sync();
    // A transient scope-check failure must not require a settings visit to
    // recover. Recheck on the next planned command; never retry its POST.
    if (this.key && this.accessState !== 'ready') await this.check();
    if (!this.key || this.accessState !== 'ready') {
      throw new HomeyActionAccessError(this.accessState === 'permission_denied' ? 'permission_denied' : 'unavailable');
    }
    // Busy, not an access failure: the key is fine and the earlier action may still land.
    if (this.inFlight.has(deviceId)) throw new HomeyRequestInFlightError();
    const generation = this.generation;
    const path = `manager/flow/flowcardaction/${encodeURIComponent(action.ownerUri)}`
      + `/${encodeURIComponent(action.cardId)}/run`;
    const observeMode = purpose === 'home_battery_mode_observation';
    const run = () => this.request(
      this.key, path, 'POST', { args: action.args }, generation, assertAuthorized,
    ).then((result) => {
      if (!isUnknownRecord(result)) throw new HomeyActionRunError('unreadable_answer');
      if (result.error !== null) throw new HomeyActionRunError('action_error');
    });
    // Both actions retain the device's lane through a late answer, so a mode
    // read cannot publish an old value across a later command. Only writes
    // contribute write-answer timings.
    const operation = observeMode ? run() : this.answerTimes.timeWrite(deviceId, 'other', run);
    this.inFlight.set(deviceId, operation);
    // Keep the device busy after a caller timeout: the remote action may still
    // be executing. A new key must not make an outstanding write replayable.
    void operation.catch((error: unknown) => {
      // A vendor command failure says nothing about this Homey's verified key.
      // Keep other devices and normal executor retries usable; only an actual
      // authorization rejection invalidates shared access.
      if (generation === this.generation && error instanceof HomeyActionAccessError
        && error.reason === 'permission_denied') this.noteFailure(error);
      this.logger.structuredLog.warn({
        event: ACTION_FAILED_EVENT[purpose], deviceId, ...describeActionFailure(error),
      });
    }).finally(() => {
      if (this.inFlight.get(deviceId) === operation) this.inFlight.delete(deviceId);
    }).catch(() => {});
    const timeoutMs = observeMode ? MODE_OBSERVATION_TIMEOUT_MS : WRITE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HomeyRequestTimeoutError('POST', path)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private sync(): void {
    try {
      const listed = this.homey.settings.getKeys().includes(HOMEY_FLOW_API_KEY);
      const raw: unknown = this.homey.settings.get(HOMEY_FLOW_API_KEY);
      if (!listed && (raw === null || raw === undefined)) {
        if (this.key) this.generation++;
        this.key = '';
        this.accessState = 'not_configured';
        return;
      }
      const key = readKey(raw);
      if (key === this.key) return;
      this.key = key;
      this.generation++;
      this.accessState = 'not_checked';
    } catch {
      // A failed settings read does not erase a previously accepted key.
      if (!this.key) this.accessState = 'unavailable';
    }
  }

  private noteFailure(error: unknown): void {
    this.accessState = error instanceof HomeyActionAccessError ? error.reason : 'unavailable';
  }

  private async verify(key: string): Promise<void> {
    // A key that could not be confirmed is an access answer, whatever stopped the check.
    const session = await this.request(key, 'manager/sessions/session/me', 'GET').catch((error: unknown) => {
      throw error instanceof HomeyActionAccessError ? error : new HomeyActionAccessError('unavailable');
    });
    if (!isUnknownRecord(session) || !Array.isArray(session.intersectedScopes)) {
      throw new HomeyActionAccessError('unavailable');
    }
    if (!session.intersectedScopes.some((scope) => scope === 'homey.flow' || scope === 'homey')) {
      throw new HomeyActionAccessError('permission_denied');
    }
  }

  private async resolveHomeyTarget(): Promise<[string, string]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all([this.homey.api.getLocalUrl(), this.homey.cloud.getHomeyId()]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HomeyActionRunError('homey_address_unavailable')), READ_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (error instanceof HomeyActionRunError) throw error;
      throw new HomeyActionRunError('homey_address_unavailable');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Throws `HomeyActionAccessError` only for the key itself; the write fence
   * and `assertAuthorized` throw their own errors, and every other failure is
   * a `HomeyActionRunError` naming what went wrong.
   */
  private async request(
    key: string, path: string, method: 'GET' | 'POST',
    body?: unknown, generation?: number, assertAuthorized?: () => void,
  ): Promise<unknown> {
    const [address, homeyId] = await this.resolveHomeyTarget();
    const url = readHomeyUrl(address, homeyId);
    if (method === 'POST') {
      assertDeviceWriteCurrent();
      this.sync();
      if (generation !== this.generation || key !== this.key || this.accessState !== 'ready') {
        throw new HomeyActionAccessError('unavailable');
      }
    }
    assertAuthorized?.();
    let response: HttpResponse;
    try {
      response = await httpRequest(new URL(`/api/${path}`, url), {
        method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        rejectRedirects: true,
        signal: AbortSignal.timeout(method === 'GET' ? READ_TIMEOUT_MS : LATE_RESPONSE_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new HomeyActionRunError(timedOut ? 'no_answer' : 'request_failed');
    }
    return readResponse(response, homeyId);
  }
}

function readHomeyUrl(address: string, homeyId: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new HomeyActionRunError('homey_address_unavailable');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !homeyId) {
    throw new HomeyActionRunError('homey_address_unavailable');
  }
  return url;
}

async function readResponse(response: HttpResponse, homeyId: string): Promise<unknown> {
  if (response.headers.get('X-Homey-ID') !== homeyId) throw new HomeyActionRunError('wrong_homey');
  if (response.status === 401 || response.status === 403) throw new HomeyActionAccessError('permission_denied');
  if (!response.ok) throw new HomeyActionRunError('http_status', response.status);
  try {
    return await response.json();
  } catch {
    throw new HomeyActionRunError('unreadable_answer');
  }
}

/**
 * The failure event's reason. A command that never left PELS, because its
 * write was superseded or it was no longer authorized, is `withdrawn`.
 */
function describeActionFailure(error: unknown): { reasonCode: string; statusCode?: number } {
  if (error instanceof HomeyActionAccessError) return { reasonCode: error.reason };
  if (error instanceof HomeyActionRunError) {
    return error.statusCode === undefined
      ? { reasonCode: error.failure }
      : { reasonCode: error.failure, statusCode: error.statusCode };
  }
  return { reasonCode: 'withdrawn' };
}

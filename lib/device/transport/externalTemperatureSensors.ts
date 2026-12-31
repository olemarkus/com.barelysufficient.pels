import type { DevicePowerSetupRead, DeviceTemperatureSensor } from '../../../packages/contracts/src/settingsUi/devices';
import { assertDeviceWriteCurrent } from '../../utils/deviceWriteFence';
import { randomUUID } from 'node:crypto';
import type { HomeyDeviceLike } from '../../utils/types';
import type { Logger as PinoLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import { resolveHomeyHttpStatusCode } from '../../utils/homeyHttpStatusError';
import type { DeviceControlSettings } from '../deviceControlSettings';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { VirtualThermostatState, VirtualThermostatStore } from '../virtualThermostatStore';
import type { CapabilityUpdateCallback } from '../liveFeed';
import type { PowerSourceHome } from './externalDevicePower';
import { isControllableDeviceClass, resolveZoneId } from './managerHelpers';
import { applyDeviceDriverOverride } from './managerParseIdentity';
import { toCapabilityTimestampMs } from '../managerControl';
import { setRawCapabilityValue } from './managerHomeyApi';
import type { DeviceTransportOptions } from './transportTypes';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import { compareTextForDisplay } from '../../../packages/shared-domain/src/textOrder';

/** The relay turns on below the target by this much and off at the target. */
export const VIRTUAL_THERMOSTAT_BAND_C = 0.5;
/** The target a new thermostat starts at, until the plan writes the mode target. */
export const VIRTUAL_THERMOSTAT_DEFAULT_TARGET_C = 21;
const TARGET_RANGE = { min: 5, max: 95, step: 0.5 } as const;
export const SENSOR_UNAVAILABLE_MESSAGE = 'Temperature sensor unavailable';
/** How long a relay switch waits for Homey's echo, as transport's own writes do. */
const ECHO_WAIT_MS = 10 * 60 * 1000;
/** When a failed relay switch is tried again if nothing else has re-evaluated it. */
const RELAY_RETRY_MS = 60 * 1000;
/** A full read this soon after the owner's own switch may have been taken before it. */
const READ_AFTER_SWITCH_MS = 2 * 60 * 1000;

/** The relay's own capabilities the thermostat keeps: its power readings. */
const KEPT_RELAY_CAPABILITIES = ['measure_power', 'meter_power'] as const;
const VIRTUAL_CAPABILITIES = ['onoff', 'target_temperature', 'measure_temperature'] as const;

type SensorRead = { available: boolean; reading?: { value: number; lastUpdated: string | number | Date } };

type RelayRead = { device: HomeyDeviceLike; on: boolean | undefined };

export type ExternalTemperatureSettings = Pick<DeviceControlSettings,
  'deviceTemperatureSources' | 'getDeviceDriverIdOverride' | 'isRoomSensorInUse'>;

/**
 * How Homey answered one relay switch. `refused`: the relay's app answered with
 * an error, so the switch did not happen. `unanswered`: no answer came (a
 * timeout or a lost connection), so the switch may still land and echo.
 */
type RelaySwitchAnswer =
  | { kind: 'taken' }
  | { kind: 'refused'; error: unknown }
  | { kind: 'unanswered'; error: unknown };

type RelaySwitch = { on: boolean; transactionId: string; answer: Promise<RelaySwitchAnswer> };

/** A thermostat write whose relay switch went unanswered: it takes effect if that switch echoes. */
type LandingWrite = { deviceId: string; capabilityId: string; value: unknown; transactionId: string };

/** How the relay is switched: a plain Homey write carrying PELS's transaction id. */
export type RelayWrite = (deviceId: string, on: boolean, transactionId: string) => Promise<void>;

/**
 * Owner: transport, at the Homey edge. An on/off load the owner gave a room
 * sensor (`device_temperature_sources`) is read by the rest of PELS as an
 * ordinary thermostat, and this class is that thermostat:
 *
 * - it keeps the relay's own Homey class when PELS controls that class (a
 *   socket stays a socket), and is class `thermostat` otherwise (a `light` relay);
 * - its `measure_temperature` is the sensor's reading, with the sensor's date;
 * - its `onoff` and `target_temperature` are values PELS holds
 *   (`virtualThermostatStore.ts`). A write to them lands here, and Homey's echo
 *   of it is sent back with the write's transaction id, as a real device's is;
 * - the relay's own `onoff` is hidden. It is switched here: on below the target
 *   by {@link VIRTUAL_THERMOSTAT_BAND_C}, off at the target, and off while the
 *   thermostat is off or the sensor is unavailable (owner ruling 2026-11-29).
 *   A switch of the relay from anywhere else (Homey, a Flow, the wall) turns the
 *   thermostat on or off with it;
 * - the device is unavailable while the relay or the sensor is.
 *
 * Every device read, realtime event and write passes through here, so nothing
 * above the edge knows the thermostat is not a Homey device.
 */
export class ExternalTemperatureSensors {
  private readonly states: Map<string, VirtualThermostatState>;
  private readonly sensors = new Map<string, SensorRead>();
  private readonly relays = new Map<string, RelayRead>();
  /** The relay switch this owner sent and has not seen answered, by device, with its answer. */
  private readonly relayWrites = new Map<string, RelaySwitch>();
  /**
   * Every relay switch this owner sent that Homey has not echoed yet, by
   * device. Writes can overlap, and an echo can come after the answer; none of
   * them is a switch from elsewhere.
   */
  private readonly unechoedWrites = new Map<string, { transactionId: string; sentAtMs: number }[]>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** When this owner last switched each relay. */
  private readonly lastSwitchAtMs = new Map<string, number>();
  /** Thermostat writes whose unanswered relay switch may still land, by that switch's transaction id. */
  private readonly landingWrites = new Map<string, LandingWrite>();
  /** Thermostat writes waiting for their relay switch, by device; the last to finish evaluates the loop. */
  private readonly thermostatWrites = new Map<string, number>();
  private forward: { device: (device: HomeyDeviceLike) => void; capability: CapabilityUpdateCallback } | undefined;

  constructor(
    private readonly settings: ExternalTemperatureSettings,
    private readonly store: VirtualThermostatStore,
    private readonly writeRelay: RelayWrite,
    private readonly resolveHome: PowerSourceHome | undefined,
    private readonly logger: PinoLogger,
  ) {
    this.states = loadStates(store, logger);
  }

  /** Where the rewritten reads and events go: the transport's realtime handlers. */
  connect(device: (device: HomeyDeviceLike) => void, capability: CapabilityUpdateCallback): void {
    this.forward = { device, capability };
  }

  sensorFor(deviceId: string): string | undefined {
    const sources = this.settings.deviceTemperatureSources;
    return Object.hasOwn(sources, deviceId) ? sources[deviceId] : undefined;
  }

  private devicesForSensor(sensorId: string): string[] {
    return Object.entries(this.settings.deviceTemperatureSources)
      .flatMap(([deviceId, id]) => id === sensorId ? [deviceId] : []);
  }

  /** The live feed must report the sensors of the devices it reports. */
  withSensors(deviceIds: readonly string[]): string[] {
    const sensors = deviceIds.flatMap((id) => this.sensorFor(id) ?? []);
    return sensors.length === 0 ? [...deviceIds] : Array.from(new Set([...deviceIds, ...sensors]));
  }

  /** A full device list, its sensors read first so each thermostat carries their reading. */
  readDevices(devices: readonly HomeyDeviceLike[]): HomeyDeviceLike[] {
    this.forgetUnbound();
    for (const device of devices) this.noteSensor(device);
    return devices.map((device) => this.readBoundDevice(device));
  }

  /** One device read: a sensor is noted, a bound relay becomes its thermostat. */
  readDevice(device: HomeyDeviceLike): HomeyDeviceLike {
    const changed = this.noteSensor(device);
    for (const deviceId of changed) this.republish(deviceId);
    return this.readBoundDevice(device);
  }

  /** A device as an inventory listing shows it: a bound relay as its thermostat, nothing noted. */
  present(device: HomeyDeviceLike): HomeyDeviceLike {
    return this.hasRelayBinding(device) ? this.toThermostat(device) : device;
  }

  private hasRelayBinding(device: HomeyDeviceLike): boolean {
    // A saved sensor assignment cannot create control for a telemetry-only device.
    if (this.sensorFor(device.id) === undefined) return false;
    const identified = applyDeviceDriverOverride(device, this.settings);
    return getDeviceAdapter(identified).projectRead(identified).length > 0;
  }

  /**
   * Add each setup entry's room sensor choice: offered to an on/off device with
   * no setpoint of its own, and to one that already has a sensor. A sensor is
   * any other device in the same home that reads a temperature and is not
   * itself run on a sensor.
   */
  withSetup(
    inventory: Pick<TransportSnapshotStore, 'externalPower' | 'getLastAcceptedRawDevicesById'>,
  ): DevicePowerSetupRead | undefined {
    const read = inventory.externalPower?.readSetup();
    if (!read) return undefined;
    const { resolveHome } = this;
    if (!resolveHome) return { ...read, temperatureSensorsByHome: {} };
    const devices = inventory.getLastAcceptedRawDevicesById();
    return {
      ...read,
      temperatureSensorsByHome: this.readSensorsByHome(devices.values(), resolveHome),
      devices: read.devices.map((entry) => {
        const device = devices.get(entry.id);
        const sourceId = this.sensorFor(entry.id) ?? null;
        // A device whose on/off goes through another switch it chose is not offered: the loop switches `onoff`.
        const offered = sourceId !== null || (device !== undefined && device.capabilities.includes('onoff')
          && !device.capabilities.includes('target_temperature') && !entry.binarySwitchId);
        const usedAsSensor = this.settings.isRoomSensorInUse(entry.id);
        return offered ? { ...entry, temperatureSource: { sourceId, usedAsSensor } } : entry;
      }),
    };
  }

  private readSensorsByHome(
    devices: Iterable<HomeyDeviceLike>, resolveHome: PowerSourceHome,
  ): DevicePowerSetupRead['temperatureSensorsByHome'] {
    const sensorsByHome = new Map<string, DeviceTemperatureSensor[]>();
    const now = Date.now();
    for (const device of devices) {
      const reading = device.capabilitiesObj.measure_temperature;
      const value = reading?.value;
      if (this.sensorFor(device.id) !== undefined || !device.capabilities.includes('measure_temperature')
        || typeof value !== 'number' || !Number.isFinite(value)) continue;
      const homeId = resolveHome(device.id, resolveZoneId(device) ?? null);
      if (homeId === undefined) continue;
      const changedAt = toCapabilityTimestampMs(reading?.lastUpdated);
      const temperatureChangedAtMs = changedAt !== undefined && changedAt <= now ? changedAt : undefined;
      const sensor: DeviceTemperatureSensor = {
        id: device.id, name: device.name, available: device.available, temperatureC: value, temperatureChangedAtMs,
      };
      const homeSensors = sensorsByHome.get(homeId);
      if (homeSensors) homeSensors.push(sensor);
      else sensorsByHome.set(homeId, [sensor]);
    }
    for (const sensors of sensorsByHome.values()) sensors.sort((a, b) => compareTextForDisplay(a.name, b.name));
    return Object.fromEntries(sensorsByHome);
  }

  /** A device update from Homey's live feed. */
  handleDeviceUpdate(device: HomeyDeviceLike): void {
    this.forward?.device(this.readDevice(device));
  }

  /** A capability event from Homey's live feed, forwarded as the rest of PELS should read it. */
  handleCapabilityUpdate(
    deviceId: string, capabilityId: string, value: unknown, transactionId: string | undefined,
  ): void {
    const forward = this.forward?.capability;
    if (!forward) return;
    if (this.sensorFor(deviceId) !== undefined && this.relays.has(deviceId)) {
      this.handleRelayReport(deviceId, capabilityId, value, transactionId, forward);
      return;
    }
    forward(deviceId, capabilityId, value, transactionId);
    if (capabilityId !== 'measure_temperature' || typeof value !== 'number' || !Number.isFinite(value)) return;
    const bound = this.devicesForSensor(deviceId);
    if (bound.length === 0) return;
    const sensor = this.sensors.get(deviceId);
    this.sensors.set(deviceId, {
      available: sensor?.available ?? true, reading: { value, lastUpdated: new Date().toISOString() },
    });
    for (const deviceIdOfThermostat of bound) {
      if (!this.relays.has(deviceIdOfThermostat)) continue;
      // A thermostat that had no reading yet gains the capability: it is read again whole.
      if (sensor?.reading === undefined) {
        this.republish(deviceIdOfThermostat);
        continue;
      }
      forward(deviceIdOfThermostat, 'measure_temperature', value, undefined);
      this.evaluate(deviceIdOfThermostat);
    }
  }

  /** Whether a write to this capability is the thermostat's own, taken by {@link write}. */
  takesWrite(deviceId: string, capabilityId: string): boolean {
    return this.sensorFor(deviceId) !== undefined && this.relays.has(deviceId)
      && (capabilityId === 'onoff' || capabilityId === 'target_temperature');
  }

  /**
   * A write to a thermostat's `onoff` or `target_temperature`, echoed with its
   * transaction id once taken. A write that changes what the relay must be
   * answers with the relay's answer, as a real thermostat's write answers with
   * its device's. A refused switch fails the write and the thermostat keeps what
   * it held. An unanswered switch fails the write too, and the write takes effect
   * with its own echo if that switch lands later, as a late Homey echo would.
   */
  async write(deviceId: string, capabilityId: string, value: unknown, transactionId: string): Promise<void> {
    assertDeviceWriteCurrent();
    const next = writtenState(this.stateFor(deviceId), capabilityId, value, Date.now());
    const relaySwitch = this.relaySwitchFor(deviceId, next);
    // A switch already on its way to what this write needs carries the write's answer too.
    const carrier = relaySwitch === undefined
      ? this.relayWrites.get(deviceId) : this.switchRelay(deviceId, relaySwitch);
    if (carrier) {
      const answer = await this.awaitRelayAnswer(deviceId, carrier.answer);
      if (answer.kind === 'unanswered') {
        this.landingWrites.set(carrier.transactionId, { deviceId, capabilityId, value, transactionId });
        throw answer.error;
      }
      if (answer.kind === 'refused') {
        // A switch this write started: the loop follows the readings that came during the wait.
        // A switch the loop started already has its own retry.
        if (relaySwitch !== undefined) this.evaluate(deviceId);
        throw answer.error;
      }
    }
    // Homey echoes a write before it answers it, and the echo is how transport confirms it.
    await Promise.resolve();
    assertDeviceWriteCurrent();
    this.applyWrite(deviceId, capabilityId, value, transactionId);
    this.evaluate(deviceId);
  }

  /** Only what was written changes: a switch from elsewhere while the relay answered stands. */
  private applyWrite(deviceId: string, capabilityId: string, value: unknown, transactionId: string): void {
    const written = writtenState(this.stateFor(deviceId), capabilityId, value, Date.now());
    this.save(deviceId, written);
    this.forward?.capability(deviceId, capabilityId, capabilityId === 'onoff' ? written.on : written.targetC,
      transactionId);
  }

  /** Wait for the relay switch a thermostat write depends on; the loop leaves the relay to the write meanwhile. */
  private async awaitRelayAnswer(deviceId: string, answer: Promise<RelaySwitchAnswer>): Promise<RelaySwitchAnswer> {
    this.thermostatWrites.set(deviceId, (this.thermostatWrites.get(deviceId) ?? 0) + 1);
    const answered = await answer;
    const waiting = (this.thermostatWrites.get(deviceId) ?? 1) - 1;
    if (waiting > 0) this.thermostatWrites.set(deviceId, waiting);
    else this.thermostatWrites.delete(deviceId);
    return answered;
  }

  private handleRelayReport(
    deviceId: string, capabilityId: string, value: unknown, transactionId: string | undefined,
    forward: CapabilityUpdateCallback,
  ): void {
    if (capabilityId !== 'onoff') {
      if ((KEPT_RELAY_CAPABILITIES as readonly string[]).includes(capabilityId)) {
        forward(deviceId, capabilityId, value, transactionId);
      }
      return;
    }
    if (typeof value !== 'boolean') return;
    const relay = this.relays.get(deviceId);
    const expected = this.relayWrites.get(deviceId)?.on ?? relay?.on;
    if (relay) this.relays.set(deviceId, { ...relay, on: value });
    if (transactionId !== undefined && this.takeEcho(deviceId, transactionId)) {
      this.landLateWrite(transactionId);
      return;
    }
    // A relay that reports the state it already has, or the one this owner just
    // switched it to (many devices report again after a command, without PELS's
    // transaction id), was not switched elsewhere.
    if (value === expected) return;
    this.followOutsideSwitch(deviceId, value, transactionId);
  }

  /** A thermostat write whose unanswered relay switch has now landed takes effect, with its own echo. */
  private landLateWrite(relayTransactionId: string): void {
    const landing = this.landingWrites.get(relayTransactionId);
    if (landing === undefined) return;
    this.landingWrites.delete(relayTransactionId);
    this.applyWrite(landing.deviceId, landing.capabilityId, landing.value, landing.transactionId);
    this.evaluate(landing.deviceId);
  }

  /** Whether this report is Homey's echo of one of this owner's relay switches, consumed. */
  private takeEcho(deviceId: string, transactionId: string): boolean {
    const unechoed = this.unechoedWrites.get(deviceId) ?? [];
    if (!unechoed.some((write) => write.transactionId === transactionId)) return false;
    this.unechoedWrites.set(deviceId, unechoed.filter((write) => write.transactionId !== transactionId));
    if (this.relayWrites.get(deviceId)?.transactionId === transactionId) this.relayWrites.delete(deviceId);
    return true;
  }

  /** The relay was switched elsewhere: the thermostat turns on or off with it. */
  private followOutsideSwitch(deviceId: string, on: boolean, transactionId: string | undefined): void {
    const state = this.stateFor(deviceId);
    if (state.on !== on) {
      this.save(deviceId, { ...state, on, onAtMs: Date.now() });
      this.forward?.capability(deviceId, 'onoff', on, transactionId);
    }
    this.evaluate(deviceId);
  }

  /** Drop what is held for devices that no longer have a sensor. */
  private forgetUnbound(): void {
    const unbound = [...this.states.keys()].filter((deviceId) => this.sensorFor(deviceId) === undefined);
    for (const deviceId of unbound) {
      this.states.delete(deviceId);
      this.relays.delete(deviceId);
      this.relayWrites.delete(deviceId);
      this.unechoedWrites.delete(deviceId);
      this.dropLandingWrites(deviceId, new Set());
      this.lastSwitchAtMs.delete(deviceId);
      clearTimeout(this.retries.get(deviceId));
      this.retries.delete(deviceId);
      try {
        this.store.remove(deviceId);
      } catch (error) {
        this.logger.error({ event: 'virtual_thermostat_remove_failed', deviceId, err: normalizeError(error) });
      }
    }
  }

  /** Remember a sensor's reading and availability; the thermostats it changed. */
  private noteSensor(device: HomeyDeviceLike): string[] {
    const bound = this.devicesForSensor(device.id);
    if (bound.length === 0) return [];
    const previous = this.sensors.get(device.id);
    const reading = readTemperature(device) ?? previous?.reading;
    this.sensors.set(device.id, { available: device.available, ...(reading ? { reading } : {}) });
    const changed = previous?.available !== device.available || previous?.reading?.value !== reading?.value;
    return changed ? bound : [];
  }

  /** Send a thermostat's read again after a change it did not report itself. */
  private republish(deviceId: string): void {
    const relay = this.relays.get(deviceId);
    if (!relay) return;
    this.forward?.device(this.toThermostat(relay.device));
    this.evaluate(deviceId);
  }

  private readBoundDevice(device: HomeyDeviceLike): HomeyDeviceLike {
    if (!this.hasRelayBinding(device)) {
      this.relays.delete(device.id);
      return device;
    }
    const on = readRelayOn(device);
    const previous = this.relays.get(device.id);
    const pending = this.relayWrites.get(device.id);
    this.relays.set(device.id, { device, on: pending?.on ?? on });
    if (!this.states.has(device.id)) this.save(device.id, initialState(on));
    // A switch elsewhere the live feed missed shows on the next full read. While
    // a switch of this owner's is unanswered or unechoed, the read may predate it.
    const quiet = pending === undefined && (this.unechoedWrites.get(device.id) ?? []).length === 0
      && Date.now() - (this.lastSwitchAtMs.get(device.id) ?? 0) > READ_AFTER_SWITCH_MS;
    if (quiet && on !== undefined && previous?.on !== undefined && on !== previous.on) {
      this.followOutsideSwitch(device.id, on, undefined);
    }
    const thermostat = this.toThermostat(device);
    this.evaluate(device.id);
    return thermostat;
  }

  private toThermostat(relay: HomeyDeviceLike): HomeyDeviceLike {
    const sensorId = this.sensorFor(relay.id);
    const sensor = sensorId === undefined ? undefined : this.sensors.get(sensorId);
    const state = this.states.get(relay.id) ?? initialState(readRelayOn(relay));
    const kept = KEPT_RELAY_CAPABILITIES.filter((id) => relay.capabilities.includes(id));
    const reading = sensor?.reading;
    const sensorAvailable = sensor?.available === true;
    return {
      ...relay,
      ...(isControllableDeviceClass(relay.class) ? {} : { class: 'thermostat', virtualClass: null }),
      available: relay.available && sensorAvailable,
      unavailableMessage: relay.available && !sensorAvailable ? SENSOR_UNAVAILABLE_MESSAGE : relay.unavailableMessage,
      capabilities: [...kept, ...VIRTUAL_CAPABILITIES.filter((id) => id !== 'measure_temperature' || reading)],
      capabilitiesObj: {
        ...Object.fromEntries(kept.map((id) => [id, relay.capabilitiesObj[id]])),
        onoff: {
          id: 'onoff', value: state.on, setable: true, getable: true, lastUpdated: new Date(state.onAtMs).toISOString(),
        },
        target_temperature: {
          id: 'target_temperature', value: state.targetC, setable: true, getable: true, units: '°C',
          ...TARGET_RANGE, lastUpdated: new Date(state.targetAtMs).toISOString(),
        },
        ...(reading ? {
          measure_temperature: {
            id: 'measure_temperature', value: reading.value, units: '°C', setable: false, getable: true,
            lastUpdated: reading.lastUpdated,
          },
        } : {}),
      },
    };
  }

  /**
   * The switch the relay needs for `state` and the room reading, or `undefined`
   * when it already is (or is being switched) as it should be, or cannot be switched.
   */
  private relaySwitchFor(deviceId: string, state: VirtualThermostatState): boolean | undefined {
    const relay = this.relays.get(deviceId);
    if (!relay || !relay.device.available) return undefined;
    const sensorId = this.sensorFor(deviceId);
    const sensor = sensorId === undefined ? undefined : this.sensors.get(sensorId);
    const temperature = sensor?.available ? sensor.reading?.value : undefined;
    const current = this.relayWrites.get(deviceId)?.on ?? relay.on;
    const desired = resolveRelaySwitch(state, temperature, current);
    return desired === current ? undefined : desired;
  }

  /**
   * Switch the relay to what the thermostat and the room reading ask for. A
   * switch of the loop's own that is not taken is tried again later. While a
   * write to the thermostat waits for its relay switch, that write evaluates afterwards.
   */
  private evaluate(deviceId: string): void {
    if (this.thermostatWrites.has(deviceId)) return;
    const desired = this.relaySwitchFor(deviceId, this.stateFor(deviceId));
    if (desired === undefined) return;
    void this.switchRelay(deviceId, desired).answer.then((answer) => {
      if (answer.kind !== 'taken') this.scheduleRetry(deviceId);
    });
  }

  /** Send one relay switch; its answer never rejects. */
  private switchRelay(deviceId: string, desired: boolean): RelaySwitch {
    const transactionId = `pels-${randomUUID()}`;
    const nowMs = Date.now();
    this.lastSwitchAtMs.set(deviceId, nowMs);
    const unechoed = [
      ...(this.unechoedWrites.get(deviceId) ?? []).filter((write) => nowMs - write.sentAtMs < ECHO_WAIT_MS),
      { transactionId, sentAtMs: nowMs },
    ];
    this.unechoedWrites.set(deviceId, unechoed);
    this.dropLandingWrites(deviceId, new Set(unechoed.map((write) => write.transactionId)));
    const pending: RelaySwitch = { on: desired, transactionId, answer: Promise.resolve({ kind: 'taken' }) };
    this.relayWrites.set(deviceId, pending);
    pending.answer = this.sendRelaySwitch(deviceId, desired, transactionId);
    return pending;
  }

  /** Forget the device's landing writes whose relay switch can no longer echo. */
  private dropLandingWrites(deviceId: string, stillUnechoed: ReadonlySet<string>): void {
    for (const [relayTransactionId, landing] of this.landingWrites) {
      if (landing.deviceId === deviceId && !stillUnechoed.has(relayTransactionId)) {
        this.landingWrites.delete(relayTransactionId);
      }
    }
  }

  private async sendRelaySwitch(deviceId: string, desired: boolean, transactionId: string): Promise<RelaySwitchAnswer> {
    try {
      await this.writeRelay(deviceId, desired, transactionId);
    } catch (error) {
      const kind = resolveHomeyHttpStatusCode(error) === undefined ? 'unanswered' : 'refused';
      if (this.relayWrites.get(deviceId)?.transactionId === transactionId) this.relayWrites.delete(deviceId);
      // An unanswered switch may still land: its echo stays recognised as this owner's own.
      if (kind === 'refused') {
        this.unechoedWrites.set(deviceId, (this.unechoedWrites.get(deviceId) ?? [])
          .filter((write) => write.transactionId !== transactionId));
      }
      this.logger.warn({
        event: 'virtual_thermostat_relay_write_failed', deviceId, on: desired, answer: kind, err: normalizeError(error),
      });
      return { kind, error };
    }
    if (this.relayWrites.get(deviceId)?.transactionId === transactionId) {
      this.relayWrites.delete(deviceId);
      const answered = this.relays.get(deviceId);
      if (answered) this.relays.set(deviceId, { ...answered, on: desired });
    }
    return { kind: 'taken' };
  }

  /** A failed switch is tried again after a while, even if nothing else changes. */
  private scheduleRetry(deviceId: string): void {
    if (this.retries.has(deviceId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(deviceId);
      this.evaluate(deviceId);
    }, RELAY_RETRY_MS);
    timer.unref?.();
    this.retries.set(deviceId, timer);
  }

  private stateFor(deviceId: string): VirtualThermostatState {
    const held = this.states.get(deviceId);
    if (held) return held;
    const state = initialState(this.relays.get(deviceId)?.on);
    this.save(deviceId, state);
    return state;
  }

  private save(deviceId: string, state: VirtualThermostatState): void {
    this.states.set(deviceId, state);
    try {
      this.store.save(deviceId, state);
    } catch (error) {
      this.logger.error({ event: 'virtual_thermostat_save_failed', deviceId, err: normalizeError(error) });
    }
  }
}

/**
 * Whether the relay should be on: off while the thermostat is off or the room
 * reading is missing, on below the target by the band, off at the target, and
 * as it is in between. A relay of unknown state counts as off.
 */
export function resolveRelaySwitch(
  state: Pick<VirtualThermostatState, 'on' | 'targetC'>, temperature: number | undefined, current: boolean | undefined,
): boolean {
  if (!state.on || temperature === undefined) return false;
  if (temperature < state.targetC - VIRTUAL_THERMOSTAT_BAND_C) return true;
  if (temperature >= state.targetC) return false;
  return current === true;
}

/** The thermostat's state after a write to its `onoff` or `target_temperature`. */
function writtenState(
  state: VirtualThermostatState, capabilityId: string, value: unknown, nowMs: number,
): VirtualThermostatState {
  if (capabilityId === 'onoff' && typeof value === 'boolean') return { ...state, on: value, onAtMs: nowMs };
  if (capabilityId === 'target_temperature' && typeof value === 'number' && Number.isFinite(value)) {
    const targetC = Math.min(TARGET_RANGE.max, Math.max(TARGET_RANGE.min, value));
    return { ...state, targetC, targetAtMs: nowMs };
  }
  throw new Error(`The thermostat on an external sensor has no ${capabilityId} to write.`);
}

/** A new thermostat starts in the relay's state, at the default target. */
function initialState(relayOn: boolean | undefined): VirtualThermostatState {
  const nowMs = Date.now();
  return { on: relayOn ?? false, onAtMs: nowMs, targetC: VIRTUAL_THERMOSTAT_DEFAULT_TARGET_C, targetAtMs: nowMs };
}

function readRelayOn(device: HomeyDeviceLike): boolean | undefined {
  const value = device.capabilitiesObj.onoff?.value;
  return device.capabilities.includes('onoff') && typeof value === 'boolean' ? value : undefined;
}

/** A device's dated temperature reading, if it reports a usable one. */
function readTemperature(device: HomeyDeviceLike): SensorRead['reading'] {
  if (!device.capabilities.includes('measure_temperature')) return undefined;
  const capability = device.capabilitiesObj.measure_temperature;
  const value = capability?.value;
  const lastUpdated = capability?.lastUpdated;
  if (typeof value !== 'number' || !Number.isFinite(value) || lastUpdated == null) return undefined;
  return { value, lastUpdated };
}

/** The transport's one owner of thermostats on external sensors, its relay writes sent straight to Homey. */
export function createExternalTemperatureSensors(
  options: Pick<DeviceTransportOptions, 'settings' | 'virtualThermostatStore' | 'externalPower'>, logger: PinoLogger,
): ExternalTemperatureSensors {
  return new ExternalTemperatureSensors(
    options.settings,
    options.virtualThermostatStore,
    (deviceId, on, transactionId) => setRawCapabilityValue(deviceId, 'onoff', on, transactionId),
    options.externalPower?.resolveHome,
    logger,
  );
}

function loadStates(store: VirtualThermostatStore, logger: PinoLogger): Map<string, VirtualThermostatState> {
  try {
    return store.load();
  } catch (error) {
    logger.error({ event: 'virtual_thermostat_load_failed', err: normalizeError(error) });
    return new Map();
  }
}

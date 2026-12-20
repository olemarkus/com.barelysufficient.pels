import { SteppedLoadTransportError } from '../ports/steppedLoadWrite';
import { DeviceAdapterSessions, getDeviceAdapter } from './deviceAdapterRegistry';
import { HubHomeLocation } from './hubHomeLocation';
import type { Coordinates } from './deviceCoordinates';
import type { CarPresence } from './carPresence';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { ChargingCurrentRead, ChargingCurrentSetup } from '../../packages/contracts/src/chargingControl';
import type { ChargingInstallation } from '../../packages/contracts/src/types';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { HomeyDeviceLike, Logger } from '../utils/types';
import { readFlowCapabilityWrites, type FlowReadResult } from '../flowApi/readUserFlows';
import type { FlowCapabilityWrites, UserFlowFacts } from '../flowApi/userFlows';
import type { AcceptedFlowConflictSlice } from '../flowApi/acceptedFlowConflictStore';
import { normalizeError } from '../utils/errorUtils';
import { resolveHomeyHttpStatusCode } from '../utils/homeyHttpStatusError';
import { HomeyRequestInFlightError } from '../utils/homeyRequestInFlightError';
import type { UnusedBuiltInControl } from './builtInControlFlowGate';
import {
  canSetChargingCurrent, hasSharedChargingInstallation, resolveChargingCurrentAdapter, resolveChargingCurrentAction,
  assertCurrentActionCeiling, builtInInstallationLevelW, installationPresetWattsPerAmp, sharedCircuitLadder,
} from './chargingCurrentAdapter';
import type { CapabilityWrite, ChargingCurrentBinding, InstallationCurrentAccess } from './deviceAdapter';
import {
  actionControlHoldReason, changedCurrentRoutes, currentSettingWrites, currentSettingFlows,
  hasBuiltInAccess, installationCurrentFlows,
} from './chargingCurrentFlowRoutes';
import {
  describeCurrentBinding, describeCurrentFlowCheck, describeInstallationCurrent, assertSaveScopeAndFlowInventory,
  projectedInstallationRole, withChargingInstallation, assertBuiltInActivationAllowed, SECONDARY_CURRENT_ERROR,
  lazyChargingCurrentSetup, readChargingCurrentSetup, trustEpochOf, withCurrentActionHold, withCurrentRoute,
} from './chargingCurrentProjection';
import {
  ChargingInstallationControl, withholdsInstallationSteps, type InstallationCurrentRoute,
} from './chargingInstallationControl';
import type { HomeyActionAccess } from './transport/homeyActionAccess';
import type { PowerSourceHome } from './transport/externalDevicePower';
import type { FlowActionCardInventory } from './flowActionCardInventory';
import type { DeviceControlSettings } from './deviceControlSettings';
import { getRawFromHomeyApi } from './transport/managerHomeyApi';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { hasNativeTargetPowerLadder, resolveTargetPowerSteppedControl } from './nativeSteppedLoadWiring';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { WATT_CONTROL_CAPABILITIES } from './targetPowerControlClaims';
import { resolveVehicleControlHold, withVehicleControlHold } from './vehicleChargingAuthority';
import { resolveDeviceCompatibilityTargetPowerConfig } from './compatibility';

const SETTINGS_KEY = 'charging_current_control';
const MIN_CURRENT_A = 6;
const SHARED_CURRENT_UNAVAILABLE = 'PELS cannot set the shared current for this installation.';
const NO_SAVED_SETUP: ChargingCurrentSetup = { method: 'flow', confirmation: 'none' };

/** What a device parse reads from the current-route owner. */
export type ChargingCurrentParseRead = Pick<
  ChargingCurrentControl, 'requiresManualControl' | 'withdrawsCurrentLadder' | 'withholdsInstallationSteps'
  | 'isInstallationMain' | 'routesBuiltIn' | 'sharedCircuitInstallation' | 'sharedCircuitProfile'
>;

/** Owns current-route selection. Binary control remains independent of this choice. */
export class ChargingCurrentControl {
  readonly sessions: DeviceAdapterSessions;
  private readonly homeLocation = new HubHomeLocation();
  private readonly setups = new Map<string, ChargingCurrentSetup>();
  private setupsReadState: 'unavailable' | 'resolved' = 'unavailable';
  // The last Flow list PELS accepted, seeded from the one saved before the
  // restart. Shared installations wait for a successful scan before setting current.
  private flowWrites: FlowCapabilityWrites = new Map();
  private flowInventoryReady = false;
  // The charging devices the reads carried, for a device the committed list
  // does not hold yet: that list is adopted only after projection, so it is
  // empty for the first refresh after a boot and lacks a device new in this read.
  private readonly observedDevices = new Map<string, HomeyDeviceLike>();
  private readonly installations: ChargingInstallationControl;
  private readonly keyConfigured = (): boolean => this.access.status().configured;

  /**
   * @param access The owner's Homey API key and the one runner of every app
   *   action card (`HomeyActionAccess`), built by the device transport and
   *   shared with the home-battery action host.
   */
  // eslint-disable-next-line max-params -- Direct owner collaborators, not an argument bag.
  constructor(
    private readonly settings: SettingsPort,
    readonly access: HomeyActionAccess,
    private readonly cardInventory: FlowActionCardInventory,
    private readonly logger: Pick<Logger, 'structuredLog'>,
    private readonly getDevices: () => readonly HomeyDeviceLike[],
    private readonly readTrust: () => { connected: boolean; revision: number },
    private readonly flowWritesStore: AcceptedFlowConflictSlice<FlowCapabilityWrites>,
    private readonly deviceSettings: Pick<
      DeviceControlSettings, 'resolveDevicePowerControlMode' | 'getDeviceTargetPowerConfig'
      | 'isManaged' | 'isControllable' | 'deviceStartPolicies' | 'getEvCarAssociationCarIds'
    >,
    resolveHome: PowerSourceHome = () => undefined,
    private readonly hasBinaryControl: (deviceId: string) => boolean = () => false,
  ) {
    this.sessions = new DeviceAdapterSessions(this.homeLocation, (device) => this.installations.accessOf(device));
    this.installations = new ChargingInstallationControl(
      this.sessions, (id) => this.findDevice(id), resolveHome, deviceSettings,
      (main, memberIds) => this.installationRoute(main, memberIds), logger,
    );
    // Unreadable, nothing is held back until the next scan; that scan's save
    // rewrites whatever rows the store still holds.
    try {
      this.flowWrites = this.flowWritesStore.read();
    } catch (error) {
      this.logger.structuredLog.error({ event: 'charging_flow_writes_read_failed', err: normalizeError(error) });
    }
  }

  // Saves only what the routes read, the current-setting Flows of the devices
  // with a charging-current binding; the store writes only the rows that
  // changed. Best-effort: a failed save costs only the restart window it
  // covers, and is retried by the next accept.
  private saveFlowWrites(devices: readonly HomeyDeviceLike[]): void {
    try {
      this.flowWritesStore.write(currentSettingWrites(devices, this.flowWrites));
    } catch (error) {
      this.logger.structuredLog.error({ event: 'charging_flow_writes_save_failed', err: normalizeError(error) });
    }
  }

  private knownDevices(): HomeyDeviceLike[] {
    const devices = new Map(this.observedDevices);
    for (const device of this.getDevices()) devices.set(device.id, device);
    return [...devices.values()];
  }

  /** Read before the first snapshot, so a home session can start on the first observation. */
  refreshHomeLocation(): Promise<void> { return this.homeLocation.refreshIfDue(); }
  homeCoordinates(): Coordinates | undefined { return this.homeLocation.coordinates(); }
  companionCarPresence(carDeviceId: string): CarPresence | undefined { return this.sessions.carPresence(carDeviceId); }

  synchronizeTrust(): boolean {
    const trust = this.readTrust();
    this.sessions.setTrustEpoch(trustEpochOf(trust));
    return trust.connected;
  }

  /** The live feed's trust epoch now: a full read records it before it fetches (`retainDevices`). */
  trustEpoch(): string { return trustEpochOf(this.readTrust()); }

  observeDevices(devices: readonly HomeyDeviceLike[], readAtMs: number): void {
    for (const device of devices) {
      if (resolveChargingCurrentAdapter(device) || this.sessions.sharedChargingMemberIds(device)) {
        this.observedDevices.set(device.id, device);
      }
    }
    void this.homeLocation.refreshIfDue();
    if (this.synchronizeTrust()) this.sessions.observeDevices(devices, readAtMs);
  }

  /**
   * `capabilityId`: the capability a write sets; refused on a charging installation's secondary.
   * `stopsCharging`: the write stops the charger, which a held current action never blocks.
   */
  assertControlAllowed(device: HomeyDeviceLike, capabilityId?: string, stopsCharging = false): void {
    if (capabilityId !== undefined) this.assertInstallationWrite(device.id, capabilityId);
    const connected = this.synchronizeTrust();
    const adapter = resolveChargingCurrentAdapter(device);
    const readSetup = lazyChargingCurrentSetup(() => this.setup(device.id));
    const hold = stopsCharging ? undefined
      : actionControlHoldReason(adapter, this.keyConfigured, this.flowInventoryReady, this.flowWrites);
    if (hold !== undefined) throw new Error(hold);
    const conflict = adapter?.scope.kind === 'vehicle'
      ? this.vehicleControlHold(device, adapter, readSetup()) : undefined;
    if (conflict) throw new Error(conflict);
    this.sessions.assertAllowed(device, readSetup, connected);
  }

  /** Accepts a readable Flow list, returning the device IDs whose current route changed. */
  acceptFlowFacts(facts: UserFlowFacts): Set<string> { return this.replaceFlowWrites(facts.writes, true); }

  /** The Flow list last accepted, for a caller that may have to restore it. */
  get acceptedFlowWrites(): FlowCapabilityWrites { return this.flowWrites; }

  /** Puts back an earlier accepted list, reporting any affected current routes. */
  restoreFlowWrites(writes: FlowCapabilityWrites): Set<string> { return this.replaceFlowWrites(writes, false); }

  private replaceFlowWrites(writes: FlowCapabilityWrites, ready: boolean): Set<string> {
    const devices = this.knownDevices();
    const before = this.flowRouteKeys(devices);
    this.flowWrites = writes;
    this.flowInventoryReady = ready;
    this.saveFlowWrites(devices);
    return changedCurrentRoutes(before, this.flowRouteKeys(devices));
  }

  /**
   * Whether PELS sets this device's current itself: the installed app offers a
   * way to set it (`canSetChargingCurrent`, with the Homey API key for an app
   * action), the owner gave any scope consent it needs, and no Flow is known to
   * set the same current. Otherwise the current goes through the owner's Flow.
   */
  routesBuiltIn(deviceId: string): boolean {
    const device = this.findDevice(deviceId);
    return this.routesBuiltInFor(device, device && this.installations.accessOf(device));
  }

  /**
   * A full inventory: sessions keep only its devices, and so does the read-side lookup.
   * It proves a device it lacks is absent only when it was fetched under the trust epoch in
   * force now (`startedUnder`, from `trustEpoch` before the fetch) and dropped no payload at
   * the parse; otherwise a session keeps failing closed on a companion it does not see.
   */
  retainDevices(
    devices: readonly HomeyDeviceLike[], startedUnder: string, rejectedPayloads: number, readAtMs: number,
  ): void {
    // Synchronized first, so the record survives the observation that follows in the same refresh.
    this.synchronizeTrust();
    const inventory = rejectedPayloads === 0 && startedUnder === this.trustEpoch() ? 'complete' : 'partial';
    this.sessions.retainDevices(devices, inventory, readAtMs);
    if (inventory !== 'complete') return;
    const present = new Set(devices.map((device) => device.id));
    for (const id of this.observedDevices.keys()) if (!present.has(id)) this.observedDevices.delete(id);
    this.installations.logChanges(devices);
  }

  // The committed record when there is one (realtime updates keep it current),
  // else the one the read being projected carried.
  private findDevice(deviceId: string): HomeyDeviceLike | undefined {
    return this.getDevices().find((entry) => entry.id === deviceId) ?? this.observedDevices.get(deviceId);
  }

  /**
   * Whether nothing sets this device's current: built-in control is not in
   * effect (setup unfinished, or the installed app offers no way to set the
   * current) and no Flow is known to set it either. Its level changes
   * then reach no one until the owner finishes Charging current setup. A shared
   * installation is left to its coordinating Flow.
   */
  private lacksCurrentRouteFor(device: HomeyDeviceLike, access: InstallationCurrentAccess): boolean {
    const adapter = resolveChargingCurrentAdapter(device);
    if (!adapter || adapter.sharedCircuit !== undefined || this.routesAutomaticWatts(device, access)
      || access === 'secondary') return false;
    if (access !== 'main' && hasSharedChargingInstallation(adapter, this.knownDevices())) return false;
    return !this.routesBuiltInFor(device, access) && currentSettingFlows(adapter, this.flowWrites).size === 0;
  }

  /**
   * Why PELS does not set the device's level itself although it could, for its
   * card. A Flow that holds built-in control back (`flowConflict`, also set for
   * the built-in control of devices without a charging-current binding) is
   * named first, then a selected built-in control the app can no longer carry
   * out, then an unfinished setup.
   */
  unusedBuiltInControl(
    deviceId: string,
    snapshot: Pick<TransportDeviceSnapshot, 'flowConflict'> | undefined,
  ): UnusedBuiltInControl {
    if (snapshot?.flowConflict !== undefined) return 'held_by_flow';
    const device = this.findDevice(deviceId);
    if (!device) return 'none';
    const access = this.installations.accessOf(device);
    if (withholdsInstallationSteps(access)) return 'none';
    if (this.hasLostBuiltInCurrentRoute(device)) return 'needs_app_update';
    return this.lacksCurrentRouteFor(device, access) ? 'not_set_up' : 'none';
  }

  // Automatic watts own the route; an existing manual current choice stays in force.
  private automaticWattsOwnRoute(device: HomeyDeviceLike): boolean {
    return hasNativeTargetPowerLadder(device.capabilities, device.capabilitiesObj)
      && this.deviceSettings.resolveDevicePowerControlMode(
        device.id, this.requiresManualControl(device.id),
      ) === 'automatic';
  }

  private routesBuiltInFor(
    device: HomeyDeviceLike | undefined, access: InstallationCurrentAccess, readSetup?: () => ChargingCurrentSetup,
  ): boolean {
    if (!device || access === 'secondary') return false;
    const adapter = resolveChargingCurrentAdapter(device);
    if (!adapter || !canSetChargingCurrent(adapter)) return false;
    if (this.routesAutomaticWatts(device, access) || currentSettingFlows(adapter, this.flowWrites).size > 0) {
      return false;
    }
    if (!hasBuiltInAccess(adapter, this.keyConfigured())) return false;
    // Taking over a charger nobody enabled built-in control for waits for a Flow scan that found no competing Flow.
    if (!this.flowInventoryReady && this.savedSetup(device.id).method !== 'built_in') return false;
    const setup = readSetup ? readSetup() : this.setup(device.id);
    // A saved Flow choice is the owner's decline, and a car is commanded only with the owner's consent.
    if (setup.method === 'flow' || (adapter.scope.kind === 'vehicle' && setup.confirmation !== 'vehicle')) return false;
    return actionControlHoldReason(adapter, this.keyConfigured, this.flowInventoryReady, this.flowWrites) === undefined
      && this.permitsInstallationCurrent(adapter, setup, access);
  }

  private routesAutomaticWatts(device: HomeyDeviceLike, access: InstallationCurrentAccess): boolean {
    return (access === undefined || access === 'main') && this.automaticWattsOwnRoute(device);
  }

  private flowRouteKeys(devices: readonly HomeyDeviceLike[]): Map<string, string> {
    const keys = new Map<string, string>();
    for (const device of devices) {
      const access = this.installations.accessOf(device);
      const adapter = resolveChargingCurrentAdapter(device);
      if (!adapter && access === undefined) continue;
      const hold = actionControlHoldReason(adapter, this.keyConfigured, this.flowInventoryReady, this.flowWrites);
      keys.set(device.id, JSON.stringify([access, this.routesBuiltInFor(device, access), hold]));
    }
    return keys;
  }

  /**
   * What the device's app answered a write PELS sent: `failure` is null when it
   * accepted it. Only an HTTP error status is a refusal; a write with no answer
   * (a timeout) may still land and says nothing about the device. Returns whether
   * a session now reads the device differently, so the transport projects it again.
   */
  observeWriteOutcome(deviceId: string, write: CapabilityWrite, failure: { error: unknown } | null): boolean {
    if (failure === null) return this.sessions.observeAcceptedWrite(deviceId, write);
    if (resolveHomeyHttpStatusCode(failure.error) === undefined) return false;
    return this.sessions.observeRefusedWrite(deviceId, write, normalizeError(failure.error).message, Date.now());
  }

  private vehicleControlHold(device: HomeyDeviceLike, binding: ChargingCurrentBinding, setup: ChargingCurrentSetup) {
    return resolveVehicleControlHold(device, setup, currentSettingFlows(binding, this.flowWrites),
      this.getDevices(), this.deviceSettings);
  }

  projectControl(source: TransportDeviceSnapshot): TransportDeviceSnapshot {
    const device = this.findDevice(source.id);
    const installation = device && this.installations.project(device);
    // The route and session may both need the same setup within this projection.
    let setup: ChargingCurrentSetup | undefined;
    const readSetup = () => (setup ??= this.setup(source.id));
    const builtIn = this.routesBuiltInFor(device, installation?.access, readSetup);
    const projected = this.sessions.project(withCurrentRoute(source, builtIn), readSetup);
    const adapter = device && resolveChargingCurrentAdapter(device);
    const conflict = device && adapter?.scope.kind === 'vehicle'
      ? this.vehicleControlHold(device, adapter, readSetup()) : undefined;
    if (conflict) return withVehicleControlHold(projected, conflict);
    const reason = actionControlHoldReason(adapter, this.keyConfigured, this.flowInventoryReady, this.flowWrites);
    return withChargingInstallation(withCurrentActionHold(projected, reason), installation?.installation);
  }

  chargingInstallation(deviceId: string): ChargingInstallation | undefined {
    const device = this.findDevice(deviceId);
    return device && this.installations.installationOf(device);
  }

  private installationRoute(main: HomeyDeviceLike | undefined, memberIds: readonly string[]): InstallationCurrentRoute {
    if (!this.flowInventoryReady) return 'unverified';
    if (this.findInstallationFlows(memberIds, this.flowWrites).size > 0) return 'flow';
    const automatic = main !== undefined && this.automaticWattsOwnRoute(main);
    if (automatic && this.sessions.targetPowerClaims.resolve(main, Date.now()) === 'refused') return 'refused';
    return main && (automatic || this.hasManualInstallationLadder(main)) ? 'shared' : 'per_charger';
  }

  private findInstallationFlows(memberIds: readonly string[], writes: FlowCapabilityWrites): Map<string, string> {
    return installationCurrentFlows(memberIds.flatMap((id) => this.findDevice(id) ?? []), writes);
  }

  private hasManualInstallationLadder(main: HomeyDeviceLike): boolean {
    const adapter = resolveChargingCurrentAdapter(main);
    if (adapter?.sharedCircuit !== undefined) return canSetChargingCurrent(adapter);
    const saved = this.resolveTargetPowerConfig(main);
    return adapter !== undefined && canSetChargingCurrent(adapter) && saved !== undefined
      && resolveTargetPowerSteppedControl(saved) !== undefined;
  }

  private resolveTargetPowerConfig(device: HomeyDeviceLike) {
    const saved = this.deviceSettings.getDeviceTargetPowerConfig(device.id)
      ?? resolveDeviceCompatibilityTargetPowerConfig(device);
    return saved && getDeviceAdapter(device).configureTargetPower(device, saved);
  }

  private assertInstallationWrite(deviceId: string, capabilityId: string): void {
    const device = this.findDevice(deviceId);
    if (!device) return;
    const adapter = resolveChargingCurrentAdapter(device);
    const currentCapability = adapter?.current.kind === 'capability' ? adapter.current.capabilityId : undefined;
    if (capabilityId === currentCapability && adapter?.sharedCircuit !== undefined
      && !this.routesBuiltIn(deviceId)) throw new Error(SHARED_CURRENT_UNAVAILABLE);
    if (capabilityId === currentCapability || WATT_CONTROL_CAPABILITIES.includes(capabilityId)) {
      this.assertInstallationStepAllowed(deviceId, true);
    }
  }

  /** Recheck the current authority even when the requested step predates a home or mode change. */
  assertInstallationStepAllowed(deviceId: string, nativeWrite = false): void {
    const device = this.findDevice(deviceId);
    const access = device && this.installations.accessOf(device);
    if (access === 'secondary') throw new Error(SECONDARY_CURRENT_ERROR);
    if (access === 'blocked' || (nativeWrite && access === 'per_charger')) throw new Error(SHARED_CURRENT_UNAVAILABLE);
  }

  /**
   * The installation's level, in watts on the main's own ladder, read from the
   * main as its integration reads it (`DeviceAdapter.installationLevelW`).
   * `undefined` for a device that is not a charging installation's main.
   */
  installationLevelW(deviceId: string): number | undefined {
    const device = this.findDevice(deviceId);
    if (!device || this.installations.accessOf(device) !== 'main') return undefined;
    const adapter = getDeviceAdapter(device);
    return this.routesBuiltInFor(device, 'main')
      ? builtInInstallationLevelW(device, this.resolveTargetPowerConfig(device)) : adapter.installationLevelW(device);
  }

  installationWattsPerAmp(deviceId: string): number | undefined {
    const device = this.findDevice(deviceId);
    if (!device) return undefined;
    const integration = getDeviceAdapter(device);
    if (!this.routesBuiltIn(deviceId)) return integration.installationWattsPerAmp(device);
    const circuit = resolveChargingCurrentAdapter(device)?.sharedCircuit;
    if (circuit?.kind === 'available') return circuit.wattsPerAmp;
    const config = this.resolveTargetPowerConfig(device);
    return config && installationPresetWattsPerAmp(config);
  }

  sharedCircuitProfile(device: HomeyDeviceLike) {
    const binding = resolveChargingCurrentAdapter(device);
    const circuit = binding?.sharedCircuit;
    if (!binding || circuit?.kind !== 'available' || binding.current.kind !== 'capability'
      || !this.routesBuiltInFor(device, this.installations.accessOf(device))) return undefined;
    return sharedCircuitLadder(circuit, device.capabilitiesObj[binding.current.capabilityId]);
  }

  sharedCircuitInstallation(device: HomeyDeviceLike): ChargingInstallation | undefined {
    return resolveChargingCurrentAdapter(device)?.sharedCircuit === undefined
      ? undefined : this.installations.installationOf(device);
  }

  isInstallationMain(deviceId: string): boolean {
    const device = this.findDevice(deviceId);
    return device !== undefined && this.installations.accessOf(device) === 'main';
  }

  /** Ownership and claim changes require reparsing the current route, not just updating the published role. */
  needsInstallationRefresh(snapshot: TransportDeviceSnapshot): boolean {
    const device = this.findDevice(snapshot.id);
    const access = device && this.installations.accessOf(device);
    if (access === 'blocked') {
      return snapshot.controlAdapter?.chargingInstallation !== undefined || snapshot.steppedLoadProfile !== undefined;
    }
    if (access === 'per_charger') {
      return snapshot.controlAdapter?.chargingInstallation !== undefined
        || ((!device || resolveChargingCurrentAdapter(device)?.sharedCircuit === undefined)
          && snapshot.automaticPowerControl?.mode === 'automatic');
    }
    return access !== projectedInstallationRole(snapshot.controlAdapter?.chargingInstallation, snapshot.id);
  }

  /**
   * Built-in control is selected unless the owner saved a Flow choice: a charger with no
   * saved row takes built-in control, held back by a Flow that sets the same current
   * (`routesBuiltInFor`). A saved `flow` row is the owner's own decline and stays one,
   * since the Flow scan recognises only some of the ways a Flow can set the current.
   */
  setup(deviceId: string): ChargingCurrentSetup {
    const saved = this.savedSetup(deviceId);
    return saved !== NO_SAVED_SETUP && saved.method === 'flow' ? saved : { ...saved, method: 'built_in' };
  }

  /** The row as saved; `built_in` there records that the owner chose built-in control themselves. */
  private savedSetup(deviceId: string): ChargingCurrentSetup {
    this.sync();
    return this.setups.get(deviceId) ?? NO_SAVED_SETUP;
  }

  /** An unread legacy route cannot authorize a new automatic takeover. */
  requiresManualControl(deviceId: string): boolean {
    this.sync();
    if (this.setupsReadState === 'unavailable') return true;
    if (!this.setups.has(deviceId)) return false;
    const device = this.findDevice(deviceId);
    return !device || resolveChargingCurrentAdapter(device)?.sharedCircuit === undefined;
  }

  withholdsInstallationSteps(device: HomeyDeviceLike): boolean {
    return withholdsInstallationSteps(this.installations.accessOf(device));
  }

  /**
   * Whether the device's saved built-in current choice has no current write left:
   * the installed app reports current read-only, offers no app action PELS
   * runs, and no Flow is known to set the current instead. Such a charger gets
   * no current ladder, so PELS limits it on its switch until the owner updates
   * the app or chooses a Flow.
   */
  withdrawsCurrentLadder(device: HomeyDeviceLike): boolean {
    return this.withholdsInstallationSteps(device) || this.hasLostBuiltInCurrentRoute(device);
  }

  private hasLostBuiltInCurrentRoute(device: HomeyDeviceLike): boolean {
    const adapter = resolveChargingCurrentAdapter(device);
    // A charger that never had built-in keeps its Flow ladder, which an unrecognized Flow may still carry.
    return adapter !== undefined && !canSetChargingCurrent(adapter)
      && this.savedSetup(device.id).method === 'built_in'
      && currentSettingFlows(adapter, this.flowWrites).size === 0;
  }

  /** The Flows that set a current now, read fresh; nothing is accepted here. */
  readFlows(): Promise<FlowReadResult> { return readFlowCapabilityWrites({ get: getRawFromHomeyApi }); }

  /** The ordinary UI read uses only runtime-accepted Flow evidence. */
  describeAccepted() { return this.describeWrites(this.flowInventoryReady ? this.flowWrites : undefined); }

  /** A fresh Flow read, for validation before saving a control choice. */
  describe(flows: FlowReadResult): ChargingCurrentRead[] {
    return this.describeWrites(flows.status === 'ok' ? flows.facts.writes : undefined);
  }

  private describeWrites(writes: FlowCapabilityWrites | undefined): ChargingCurrentRead[] {
    const devices = this.getDevices();
    return devices.flatMap((device) => {
      const adapter = resolveChargingCurrentAdapter(device);
      const memberIds = this.sessions.sharedChargingMemberIds(device);
      if (adapter?.sharedCircuit !== undefined && memberIds === undefined) return [];
      const names = writes === undefined ? undefined : this.describeFlows(adapter, memberIds, writes);
      const { chargingInstallation, sharedInstallationStartPolicyRequiredBy } = this.describeInstallation(device);
      if (!adapter && !chargingInstallation && !sharedInstallationStartPolicyRequiredBy) return [];
      const builtIn = this.routesBuiltIn(device.id);
      return [{
        deviceId: device.id, name: device.name, setup: this.setup(device.id),
        ...describeCurrentBinding(adapter, builtIn),
        sharedInstallation: chargingInstallation?.role === 'secondary'
          || (!chargingInstallation && (memberIds !== undefined
            || (adapter !== undefined && hasSharedChargingInstallation(adapter, devices)))),
        chargingInstallation, sharedInstallationStartPolicyRequiredBy,
        ...describeCurrentFlowCheck(names),
        currentRoute: builtIn ? 'built_in' : 'flow',
        missingCompanion: this.sessions.missingCompanion(device.id),
      }];
    });
  }

  private describeFlows(
    adapter: ChargingCurrentBinding | undefined, memberIds: readonly string[] | undefined, writes: FlowCapabilityWrites,
  ): Map<string, string> {
    if (memberIds) return this.findInstallationFlows(memberIds, writes);
    return adapter ? currentSettingFlows(adapter, writes) : new Map();
  }

  private describeInstallation(
    device: HomeyDeviceLike,
  ): Pick<ChargingCurrentRead, 'chargingInstallation' | 'sharedInstallationStartPolicyRequiredBy'> {
    const candidate = this.installations.setupCandidate(device);
    if (!candidate) return {};
    const { main, missingGrants } = candidate;
    const automatic = this.automaticWattsOwnRoute(main);
    if (!automatic && !this.hasManualInstallationLadder(main)) return {};
    if (missingGrants.length > 0) return missingGrants.every(({ id }) => this.hasBinaryControl(id))
      ? { sharedInstallationStartPolicyRequiredBy: missingGrants } : {};
    return { chargingInstallation: describeInstallationCurrent(main, device.id, automatic) };
  }

  save(deviceId: string, body: unknown, flows: FlowReadResult): void {
    const setup = readChargingCurrentSetup(body);
    if (!setup) throw new Error('Choose a charging-current control method.');
    const device = this.describe(flows).find((entry) => entry.deviceId === deviceId);
    if (!device) throw new Error('This device has no supported charging-current control.');
    assertSaveScopeAndFlowInventory(device, setup);
    // Granting car consent or the single-charger confirmation finishes setup, so it must be able to take effect.
    // Car consent also covers commands while a Flow sets the current, so it saves while that Flow holds built-in back.
    const consentUnderFlow = setup.confirmation === 'vehicle' && device.flowCheck === 'conflict';
    if (setup.method === 'built_in' && setup.confirmation !== 'none' && !consentUnderFlow) {
      const keyReady = device.capabilityWritable || this.access.status().state === 'ready';
      assertBuiltInActivationAllowed(device, setup, keyReady);
    }
    // A saved `flow` only declines the switch fallback of `hasLostBuiltInCurrentRoute`.
    this.persistSetup(deviceId, setup);
  }

  /** A charger PELS has set the current of keeps the switch fallback if its app later loses that control. */
  private recordBuiltInControl(deviceId: string): void {
    // Only a charger with no saved row: a Flow choice saved while the write was in flight stays the owner's decline.
    if (this.savedSetup(deviceId) !== NO_SAVED_SETUP) return;
    this.persistSetup(deviceId, { method: 'built_in', confirmation: 'none' });
  }

  private persistSetup(deviceId: string, setup: ChargingCurrentSetup): void {
    this.settings.set(SETTINGS_KEY, Object.fromEntries(new Map(this.setups).set(deviceId, setup)));
    this.setups.set(deviceId, setup);
  }

  /** No fallback: an unavailable selected route must not run an owner's Flow. */
  async writeCurrent(
    device: HomeyDeviceLike,
    currentA: number,
    setCapability: (capabilityId: string, value: number) => Promise<unknown>,
  ): Promise<'native_capability' | 'homey_action'> {
    this.assertControlAllowed(device);
    const adapter = resolveChargingCurrentAdapter(device);
    if (adapter) this.assertInstallation(adapter);
    if (!adapter || !this.routesBuiltIn(device.id)) {
      throw new Error('Built-in current control is not enabled.');
    }
    const maxA = adapter.sharedCircuit?.kind === 'available' ? adapter.sharedCircuit.maxA : 32;
    if (!Number.isInteger(currentA) || currentA < MIN_CURRENT_A || currentA > maxA) {
      throw new Error('Charging current is outside the supported range.');
    }
    if (adapter.current.kind === 'capability' && adapter.current.writable) {
      await setCapability(adapter.current.capabilityId, currentA);
      this.recordBuiltInControl(device.id);
      return 'native_capability';
    }
    if (!adapter.supportsAppAction) {
      throw new Error('Update the charger app or use a Flow to set charging current.');
    }
    // Refuse a busy device before reading the action metadata: the next plan
    // rebuild asks again, and each ask must stay local until the earlier action answers.
    if (this.access.isActionInFlight(device.id)) {
      throw new SteppedLoadTransportError('homey_action', new HomeyRequestInFlightError());
    }
    const action = await this.cardInventory.resolve((cards) => resolveChargingCurrentAction(adapter, cards, currentA))
      .catch((cause: unknown) => {
        throw new Error('Unable to read charging-current action metadata', { cause });
      });
    // Selection and the charger ceiling can change while Homey is answering the metadata read.
    const assertAuthorized = () => {
      if (!this.routesBuiltIn(device.id)) throw new Error('Charging-current control changed.');
      if (adapter.actionConfirmation) assertCurrentActionCeiling(this.findDevice(device.id), currentA);
      this.assertControlAllowed(device);
      this.assertInstallation(adapter);
    };
    assertAuthorized();
    if (action === undefined) throw new Error('The charging-current action is unavailable in Homey.');
    await this.access.runAction(device.id, action, 'charging_current', assertAuthorized).catch((error: unknown) => {
      this.cardInventory.retrySoon();
      throw new SteppedLoadTransportError('homey_action', error);
    });
    this.recordBuiltInControl(device.id);
    return 'homey_action';
  }

  private permitsInstallationCurrent(
    adapter: ChargingCurrentBinding, setup: ChargingCurrentSetup, access: InstallationCurrentAccess,
  ): boolean {
    if (adapter.scope.kind !== 'installation' || access === 'main') return true;
    if (adapter.sharedCircuit !== undefined) return false;
    return setup.confirmation === 'single_charger' && !hasSharedChargingInstallation(adapter, this.knownDevices());
  }

  private assertInstallation(adapter: ChargingCurrentBinding): void {
    const device = this.findDevice(adapter.deviceId);
    const access = device && this.installations.accessOf(device);
    if (!this.permitsInstallationCurrent(adapter, this.setup(adapter.deviceId), access)) {
      throw new Error('Built-in current control requires a single-charger installation.');
    }
  }

  private sync(): void {
    try {
      const raw = this.settings.get(SETTINGS_KEY);
      if (raw === null || raw === undefined) {
        const keys = readSettingsKeyList(this.settings);
        if (keys.status === 'resolved' && !keys.keys.includes(SETTINGS_KEY)) {
          this.setups.clear();
          this.setupsReadState = 'resolved';
          return;
        }
      }
      if (!isUnknownRecord(raw)) return;
      const entries = Object.entries(raw).map(([id, value]) => [id, readChargingCurrentSetup(value)] as const);
      if (entries.some(([, value]) => !value)) return;
      this.setups.clear();
      for (const [id, value] of entries) if (value) this.setups.set(id, value);
      this.setupsReadState = 'resolved';
    } catch { /* A transient read preserves accepted configuration. */ }
  }
}

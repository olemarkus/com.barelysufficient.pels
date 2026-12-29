import type { CurrentActionReceipt } from '../ports/steppedLoadWrite';
import type { MeasuredPowerObservedProbe } from '../../packages/contracts/src/types';
import {
  WATT_CONTROL_CAPABILITIES, TargetPowerControlClaims, type TargetPowerControlClaim,
} from './targetPowerControlClaims';
import type { ChargingCurrentSetup, ChargingMissingCompanion } from '../../packages/contracts/src/chargingControl';
import type { HubHomeLocation } from './hubHomeLocation';
import { teslaAdapter } from './tesla';
import { easeeAdapter } from './easee';
import { enuaAdapter } from './enua';
import { alfenAdapter } from './alfen';
import { alfenProlineAdapter } from './alfenProline';
import { peblarAdapter, peblarOfficialAdapter } from './peblar';
import { zappiAdapter } from './myenergi';
import { wallboxAdapter } from './wallbox';
import { wallboxEvAdapter } from './wallboxEv';
import { warpAdapter } from './warp';
import { ocppBridgeAdapter } from './ocppBridge';
import { victronEvChargerAdapter } from './victron';
import { zaptecAdapter } from './zaptec';
import { futurehomeAdapter } from './futurehome';
import { aminaAdapter } from './amina';
import { goeAdapter } from './goe';
import { kebaAdapter } from './keba';
import { montaAdapter } from './monta';
import { garoAdapter } from './garo';
import { chargeAmpsAdapter } from './chargeAmps';
import { smappeeAdapter } from './smappee';
import { ocppServerAdapter } from './ocppServer';
import { smaAdapter } from './sma';
import { osoAdapter } from './oso';
import { adaxAdapter } from './adax';
import { hoiaxAdapter } from './hoiax';
import { knxAdapter } from './knx';
import { philipsAirHeaterAdapter } from './philipsAir';
import { sensiboAdapter } from './sensibo';
import { nibeLiveMainAdapter, nibeMyUplinkAdapter } from './nibe';
import { thermiaHeatPumpAdapter } from './thermia';
import { stiebelHeatPumpAdapter } from './stiebel';
import { sessyAdapter } from './sessy';
import { ankerSolixAdapter } from './anker';
import { zinvoltAdapter } from './zinvolt';
import { marstekConnectorAdapter } from './marstek';
import { sigenergyAdapter } from './sigenergy';
import { zendureLocalAdapter } from './zendure';
import { huaweiLuna2000Adapter, huaweiSun2000Adapter, solarEdgeModbusHuaweiBatteryAdapter } from './huawei';
import { solaxBatteryAdapter, solaxInverterAdapter } from './solax';
import { froniusGen24Adapter, froniusSymoAdapter } from './fronius';
import { homeWizardAdapter } from './homewizard';
import { lixeeZlinkyAdapter } from './lixee';
import { nousEnergyMonitorAdapter } from './nous';
import { deyeLocalGridMeterAdapter } from './deye';
import { evaMeterReaderAdapter } from './eva';
import { tessieCarAdapter } from './tessie';
import { polestarCarAdapter } from './polestar';
import { hyundaiKiaCarAdapter } from './hyundaiKia';
import { skodaCarAdapter } from './skoda';
import { audiCarAdapter } from './audi';
import { volvoCarAdapter } from './volvo';
import { stellantisCarAdapter } from './stellantis';
import { nissanCarAdapter } from './nissan';
import { mercedesCarAdapter } from './mercedes';
import {
  heatitFloorThermostatAdapter, heatitRoomThermostatAdapter, heatitSettingsAdapter, heatitTfThermostatAdapter,
} from './heatit';
import { namronThermostatAdapter } from './namron';
import { homeConnectDishwasherAdapter } from './homeConnect';
import { electroluxAegDishwasherAdapter } from './electroluxAeg';
import { plainDeviceAdapter } from './standardDeviceAdapter';
import type {
  DeviceAdapter, AdapterObservation, AdapterControlTarget, CapabilityWrite, ChargingInstallationMembership,
  DeviceAdapterSession, InstallationCurrentAccess, InventoryCompleteness, CarPresence,
} from './deviceAdapter';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../utils/types';

const adapters: readonly DeviceAdapter[] = [
  // Exclude Nibe Live Main even when a driver override also matches a control adapter.
  nibeLiveMainAdapter,
  teslaAdapter, easeeAdapter, enuaAdapter, alfenAdapter, alfenProlineAdapter, peblarAdapter, peblarOfficialAdapter,
  zappiAdapter,
  // Wallbox EV chargers also declare the capabilities the community Wallbox app is matched on.
  wallboxEvAdapter,
  wallboxAdapter, warpAdapter, victronEvChargerAdapter, zaptecAdapter, futurehomeAdapter, aminaAdapter, goeAdapter,
  kebaAdapter,
  montaAdapter,
  garoAdapter,
  chargeAmpsAdapter,
  smappeeAdapter, ocppServerAdapter, ocppBridgeAdapter, osoAdapter, adaxAdapter, smaAdapter, knxAdapter,
  philipsAirHeaterAdapter,
  sensiboAdapter, heatitTfThermostatAdapter, heatitFloorThermostatAdapter, heatitRoomThermostatAdapter,
  namronThermostatAdapter,
  nibeMyUplinkAdapter,
  thermiaHeatPumpAdapter,
  stiebelHeatPumpAdapter, sessyAdapter, ankerSolixAdapter, zinvoltAdapter, marstekConnectorAdapter, sigenergyAdapter,
  zendureLocalAdapter, huaweiLuna2000Adapter, solaxBatteryAdapter, froniusGen24Adapter,
  huaweiSun2000Adapter, solarEdgeModbusHuaweiBatteryAdapter, solaxInverterAdapter, froniusSymoAdapter,
  homeWizardAdapter, hoiaxAdapter, lixeeZlinkyAdapter, nousEnergyMonitorAdapter, deyeLocalGridMeterAdapter,
  evaMeterReaderAdapter,
  tessieCarAdapter, polestarCarAdapter, hyundaiKiaCarAdapter, skodaCarAdapter,
  audiCarAdapter, volvoCarAdapter, stellantisCarAdapter, nissanCarAdapter, mercedesCarAdapter,
  homeConnectDishwasherAdapter, electroluxAegDishwasherAdapter,
];

export function getDeviceAdapter(device: HomeyDeviceLike): DeviceAdapter {
  for (const adapter of adapters) {
    if (adapter.matches(device)) return adapter;
  }
  return plainDeviceAdapter;
}

export function isDeviceOnlyBatteryView(device: HomeyDeviceLike): boolean {
  if (device.class !== 'battery') return false;
  const binding = getDeviceAdapter(device).homeBatteryBinding(device);
  return binding.kind === 'watch_only' && binding.reason === 'device_only';
}

/** Settings-only integrations have priority here and do not participate in device control. */
export const readDeviceIntegrationReportSettings: DeviceAdapter['reportSettings'] = (device) => (
  (heatitSettingsAdapter.matches(device) ? heatitSettingsAdapter : getDeviceAdapter(device)).reportSettings(device)
);

export function getCapabilityAdapter(capabilities: readonly string[]): DeviceAdapter {
  return adapters.find((adapter) => adapter.matchesCapabilities(capabilities)) ?? plainDeviceAdapter;
}
export function getSnapshotAdapter(snapshot: AdapterObservation): DeviceAdapter {
  return getCapabilityAdapter(snapshot.capabilities);
}

function without(device: HomeyDeviceLike, withheld: readonly string[]): HomeyDeviceLike {
  if (withheld.length === 0) return device;
  return {
    ...device,
    capabilities: device.capabilities.filter((capabilityId) => !withheld.includes(capabilityId)),
    capabilitiesObj: Object.fromEntries(Object.entries(device.capabilitiesObj)
      .filter(([capabilityId]) => !withheld.includes(capabilityId))),
  };
}

/** Runtime-owned instances: no session state is shared between transports. */
export class DeviceAdapterSessions {
  private readonly sessions: readonly DeviceAdapterSession[];
  /** Homey's control of the watt target of the devices PELS steps through it. */
  readonly targetPowerClaims = new TargetPowerControlClaims();
  /**
   * `installationAccess` decides which installation members can set a watt
   * target. Only the main can do this on a fully controlled installation.
   */
  constructor(
    home: HubHomeLocation,
    private readonly installationAccess: (device: HomeyDeviceLike) => InstallationCurrentAccess = () => undefined,
  ) { this.sessions = adapters.map((adapter) => adapter.createSession(home)); }
  /** The shared charging installation `device` is on, as the first integration that reads one says. */
  chargingInstallationOf(device: HomeyDeviceLike): ChargingInstallationMembership | undefined {
    for (const session of this.sessions) {
      const installation = session.chargingInstallationOf(device);
      if (installation) return installation;
    }
    return undefined;
  }
  sharedChargingMemberIds(device: HomeyDeviceLike): readonly string[] | undefined {
    for (const session of this.sessions) {
      const members = session.sharedChargingMemberIds?.(device);
      if (members) return members;
    }
    return undefined;
  }
  private sessionWithheld(device: HomeyDeviceLike): string[] {
    const withheld = this.sessions.flatMap((session) => session.withheldCapabilities(device));
    const access = this.installationAccess(device);
    if (access === 'main') return withheld.filter((id) => !WATT_CONTROL_CAPABILITIES.includes(id));
    if (access !== undefined) return [...withheld, ...WATT_CONTROL_CAPABILITIES];
    return withheld;
  }
  observeDevices(devices: readonly HomeyDeviceLike[], readAtMs: number): void {
    for (const device of devices) this.observeDevice(device, readAtMs);
  }
  observeDevice(device: HomeyDeviceLike, readAtMs: number): void {
    for (const session of this.sessions) session.observeDevice(device, readAtMs);
  }
  observeCapability(id: string, capability: string, value: unknown, pelsEcho = false): void {
    for (const session of this.sessions) session.observeCapability(id, capability, value, pelsEcho);
  }
  retainDevices(devices: readonly HomeyDeviceLike[], inventory: InventoryCompleteness, readAtMs: number): void {
    for (const session of this.sessions) session.retainDevices(devices, inventory, readAtMs);
    if (inventory === 'complete') this.targetPowerClaims.retainDevices(new Set(devices.map((device) => device.id)));
  }
  /**
   * `device` as it is parsed: without the capabilities a session withholds from
   * it, and without the watt control of a device whose app refused Homey's
   * control of it (`TargetPowerControlClaims`).
   */
  withholdCapabilities(device: HomeyDeviceLike, nowMs = Date.now()): HomeyDeviceLike {
    const shared = without(device, this.sessionWithheld(device));
    return without(shared, this.targetPowerClaims.withheldCapabilities(shared, nowMs));
  }
  /** Homey's control of `device`'s watt target, read as the sessions parse the device. */
  targetPowerClaimOf(device: HomeyDeviceLike, nowMs: number): TargetPowerControlClaim | undefined {
    if (this.installationAccess(device) === 'blocked' && this.targetPowerClaims.resolve(device, nowMs) === 'refused') {
      return 'refused';
    }
    const shared = without(device, this.sessionWithheld(device));
    return this.targetPowerClaims.resolve(shared, nowMs);
  }
  setTrustEpoch(epoch: string): void { for (const session of this.sessions) session.setTrustEpoch(epoch); }
  observedIds(): string[] { return this.sessions.flatMap((session) => session.observedIds()); }
  observes(id: string): boolean { return this.sessions.some((session) => session.observes(id)); }
  missingCompanion(id: string): ChargingMissingCompanion {
    const companions = this.sessions.map((session) => session.missingCompanion(id));
    return companions.find((companion) => companion !== 'none') ?? 'none';
  }
  /** Where the car is, as the first integration that retains a companion for it says. */
  carPresence(carDeviceId: string): CarPresence | undefined {
    for (const session of this.sessions) {
      const presence = session.carPresence(carDeviceId);
      if (presence) return presence;
    }
    return undefined;
  }
  controls(snapshot: AdapterControlTarget): boolean {
    return this.sessions.some((session) => session.controls(snapshot));
  }
  assertAllowed(device: HomeyDeviceLike, readSetup: () => ChargingCurrentSetup, connected: boolean): void {
    for (const session of this.sessions) session.assertAllowed(device, readSetup, connected);
  }
  project(snapshot: TransportDeviceSnapshot, readSetup: () => ChargingCurrentSetup): TransportDeviceSnapshot {
    const session = this.sessions.find((candidate) => candidate.controls(snapshot));
    if (session) return session.project(snapshot, readSetup);
    if (!snapshot.controlAdapter?.unavailableStatus) return snapshot;
    const { unavailableStatus: _previousStatus, ...controlAdapter } = snapshot.controlAdapter;
    return { ...snapshot, controlAdapter };
  }
  /** Whether any session now projects the device differently. */
  observeRefusedWrite(deviceId: string, write: CapabilityWrite, message: string, atMs: number): boolean {
    return this.sessions.map((session) => session.observeRefusedWrite(deviceId, write, message, atMs)).includes(true);
  }
  observeAcceptedWrite(deviceId: string, write: CapabilityWrite, startedAtMs: number): boolean {
    return this.sessions.map((session) => session.observeAcceptedWrite(deviceId, write, startedAtMs)).includes(true);
  }
  recordCurrentAction(deviceId: string, receipt: CurrentActionReceipt): boolean {
    return this.sessions.some((session) => session.recordCurrentAction(deviceId, receipt));
  }
  readCurrentAction(
    deviceId: string, receipt: CurrentActionReceipt, power: MeasuredPowerObservedProbe | undefined,
  ): boolean {
    return this.sessions.some((session) => session.readCurrentAction(deviceId, receipt, power));
  }
  reconcileCurrentAction(
    deviceId: string, receipt: CurrentActionReceipt, power: MeasuredPowerObservedProbe | undefined,
  ): boolean {
    return this.sessions.some((session) => session.reconcileCurrentAction(deviceId, receipt, power));
  }
  controlEvents(target: TransportDeviceSnapshot | string, capabilityId: string, value: unknown) {
    const deviceId = typeof target === 'string' ? target : target.id;
    const session = this.sessions.find((candidate) => (
      typeof target === 'string' ? candidate.observes(deviceId) : candidate.controls(target)
    ));
    return session?.controlEvents(deviceId, capabilityId, value) ?? [{ capabilityId, value }];
  }
}

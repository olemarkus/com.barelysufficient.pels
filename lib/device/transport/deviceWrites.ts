import {
  captureBinaryWriteAuthority, isPhysicalChargerStart, normalizeCapabilityValue, readBackFromSnapshot,
  resolveSdkWrite, targetsBinarySwitch,
} from './capabilityWriteResolution';
import { resolveCommandableNow } from '../../../packages/shared-domain/src/commandableNow';
import type { ChargingCurrentControl } from '../chargingCurrentControl';
import type { HomeBatteryAppActions } from '../homeBatteryAppActions';
import type { EvChargingCurrentLimitPolicy } from '../evChargingCurrentLimitPolicy';
import { resolveChargingCurrentAdapter } from '../chargingCurrentAdapter';
/**
 * Device write service for `DeviceTransport`. Applies capability writes without
 * fabricating observed truth, plus target batches, previews, and stepped-load
 * step requests. The actual SDK write lands in
 * `managerHomeyApi.setRawCapabilityValue`, which already takes plain data.
 *
 * NOT in the Homey-SDK-leaf allowlist — must stay homey-free.
 */
import type {
  SteppedLoadWrite, SteppedLoadStepRequestResult, TargetPowerControlClaimResult, TargetPowerControlClaimWrite,
} from '../../ports/steppedLoadWrite';
import type {
  StorageOwnModeCommand, StoragePowerCommand, StoragePowerWrite, StorageReleaseCommand,
} from '../../ports/storageCommand';
import type { InverterControlBinding, InverterControlSurface } from '../../../packages/contracts/src/inverterControl';
import { getDebugEmitter } from '../../logging/logger';
import { incPerfCounter } from '../../utils/perfCounters';
import { normalizeError } from '../../utils/errorUtils';
import { resolveHomeyHttpStatusCode } from '../../utils/homeyHttpStatusError';
import { isSteppedLoadOffStep } from '../../../packages/shared-domain/src/deviceControlProfiles';
import { logEvCapabilityAccepted, logEvCapabilityRequest } from '../managerControl';
import { hasRestClient, setRawCapabilityValue } from './managerHomeyApi';
import type { ExternalTemperatureSensors } from './externalTemperatureSensors';
import { recordLocalWriteObservation } from './managerObservation';
import { isNativeSteppedLoadControlEnabled, type CapabilityWrite } from '../nativeSteppedLoadWiring';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { SteppedLoadFlowTriggerCard } from './transportTypes';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike, Logger } from '../../utils/types';
import type { ObservationProducers } from '../observationProducers';
import { isCanSetControl } from '../deviceActionProjection';
import {
  HOME_BATTERY_SETPOINT_CAPABILITY_ID,
  meterModeFor,
  toBatterySetpointCapabilityValue,
  toTargetPowerCapabilityValue,
} from '../batteryControlWiring';
import {
  requireDrivableSurface, requireHomeBatteryBinding, writeBatteryClaim, writeBatteryTarget,
} from './homeBatteryCapabilityWrites';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import type { NativeWiringRead } from './managerParseDevice';
import type { TransportObservationState } from './transportObservationState';
import type { OwnCapabilityWrite } from './ownCapabilityWrites';
import { resolveInverterControl } from './solarInverterObservation';
import { inverterBindingsMatch, inverterRestorationLimitW } from '../../planContract/inverterDecision';
import { FLOW_TRIGGER_ACCEPTANCE_TIMEOUT_MS, awaitFlowTriggerAcceptance } from './flowTriggerAcceptance';
import { sendWithTemperatureWriteEvidence } from './temperatureCapabilityWrite';
import type { WriteAnswerKind, WriteAnswerTimes } from './writeAnswerTimes';

export { ChargerCurrentHandoffDelivery, ChargerCurrentHandoffState } from './chargerCurrentHandoff';

const emitTransportDebug = getDebugEmitter('devices', 'devices');

function emitCapabilityWriteDebug(
    event: 'device_capability_write_requested' | 'device_capability_write_accepted',
    deviceId: string,
    capabilityId: string,
    value: unknown,
    write: CapabilityWrite,
): void {
    emitTransportDebug({
        event,
        deviceId,
        capabilityId,
        writeCapabilityId: write.capabilityId,
        value,
        valueType: typeof value,
        writeValue: write.value,
    });
}

export class DeviceWriteService {
  // eslint-disable-next-line max-params -- Direct transport owners and dispatch ports, not a parameter bundle.
  constructor(
    private readonly snapshotStore: TransportSnapshotStore,
    private readonly observationState: TransportObservationState,
    private readonly logger: Logger,
    private readonly chargingCurrentControl: ChargingCurrentControl,
    private readonly batteryAppActions: HomeBatteryAppActions,
    private readonly nativeWiring: NativeWiringRead,
    private readonly currentLimitPolicy: EvChargingCurrentLimitPolicy,
    private readonly observationProducers: ObservationProducers,
    private readonly getFlowTriggerCard: (cardId: string) => SteppedLoadFlowTriggerCard | undefined,
    private readonly dispatchObservedStateForDevice: (deviceId: string, capabilityId?: string) => void,
    private readonly answerTimes: Pick<WriteAnswerTimes, 'timeWrite' | 'kindOf'>,
    private readonly externalTemperature: Pick<ExternalTemperatureSensors, 'takesWrite' | 'write'>,
  ) {}

  private requiresAdapterControl(deviceId: string): boolean {
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    return snapshot !== undefined && this.chargingCurrentControl.sessions.controls(snapshot);
  }

  private assertControlAllowed(
    deviceId: string, capabilityId?: string, stopsCharging = false,
  ): HomeyDeviceLike | undefined {
    const raw = this.snapshotStore.getTrackedRawDevice(deviceId);
    this.snapshotStore.externalPower?.assertAllowsWrite(deviceId);
    if (!raw && this.requiresAdapterControl(deviceId)) {
      throw new Error('Device control metadata is unavailable.');
    }
    if (raw) this.chargingCurrentControl.assertControlAllowed(raw, capabilityId, stopsCharging);
    return raw;
  }

  /** Actuator preflight, resolved against the current transport snapshot. */
  canTurnOnDevice(deviceId: string): boolean {
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    return snapshot !== undefined
      && this.snapshotStore.externalPower?.allowsWrite(deviceId) !== false
      && snapshot.available !== false
      && isCanSetControl(snapshot)
      && snapshot.binaryControlObservation !== undefined
      && resolveCommandableNow(snapshot)
      && !this.needsNativeControlReadBeforeStart(snapshot);
  }

  /**
   * Missing native observations cannot turn a stepped start into a binary-only
   * start. The device is judged as it is parsed, without the capabilities an
   * integration session withholds: a Zaptec on a shared installation keeps
   * declaring `target_power`, which PELS then never writes, and its app sets no
   * value there by itself, so waiting for one would leave the charger off.
   */
  private needsNativeControlReadBeforeStart(snapshot: TransportDeviceSnapshot): boolean {
    if (!this.hasCurrentInstallationRoute(snapshot)) return true;
    if (snapshot.controlAdapter?.currentActionEpoch !== undefined && !snapshot.steppedLoadProfile) return true;
    const tracked = this.snapshotStore.getTrackedRawDevice(snapshot.id);
    if (!tracked) return false;
    const raw = this.chargingCurrentControl.sessions.withholdCapabilities(tracked);
    if (this.needsNativeWattReadBeforeStart(raw)) return true;
    const route = this.nativeWiring.resolveGatedStepRoute(snapshot);
    const expectsNativeStep = route === 'native' || route === 'waiting'
      || (route === undefined && this.nativeWiring.resolveNativeWiringEnabled(raw.id));
    if (!expectsNativeStep) return false;
    return getDeviceAdapter(raw).nativeCurrentControls.some(control => {
      const current = raw.capabilitiesObj[control.capabilityId];
      if (!raw.capabilities.includes(control.capabilityId) || current?.setable === false) return false;
      return current?.setable !== true || current.value === undefined;
    });
  }

  private hasCurrentInstallationRoute(snapshot: TransportDeviceSnapshot): boolean {
    const planned = snapshot.controlAdapter?.chargingInstallation;
    if (!planned) return true;
    const current = this.chargingCurrentControl.chargingInstallation(snapshot.id);
    return current?.id === planned.id && current.mainId === planned.mainId;
  }

  private needsNativeWattReadBeforeStart(raw: HomeyDeviceLike): boolean {
    const targetPower = raw.capabilitiesObj.target_power;
    if (!raw.capabilities.includes('target_power') || targetPower?.setable === false) return false;
    return targetPower?.setable !== true || targetPower.value === undefined
      || (raw.capabilities.includes('target_power_mode')
        && raw.capabilitiesObj.target_power_mode?.value === undefined);
  }

  private assertBinaryWriteAllowed(snapshot: TransportDeviceSnapshot | undefined, requested: CapabilityWrite): void {
    if (!targetsBinarySwitch(snapshot, requested.capabilityId)) return;
    if (!snapshot || snapshot.binaryCapabilityId !== requested.capabilityId
        || !this.snapshotStore.binarySwitches.allows(snapshot.id, snapshot.binarySwitchGeneration)) {
      throw new Error('Binary control is unavailable for this device.');
    }
    if (requested.value !== true) return;
    if (!resolveCommandableNow(snapshot) || snapshot.binaryControlObservation === undefined) {
      throw new Error('Device is not ready to start.');
    }
    if (this.needsNativeControlReadBeforeStart(snapshot)) {
      throw new Error('Native power control metadata is unavailable for starting this device.');
    }
    this.currentLimitPolicy.assertStartAllowed(snapshot);
  }

  async setCapability(deviceId: string, capabilityId: string, value: unknown): Promise<unknown> {
    if (!hasRestClient()) throw new Error('REST client not ready');
    const snapshotBefore = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    const binaryAuthority = captureBinaryWriteAuthority(snapshotBefore, capabilityId);
    const normalizedValue = normalizeCapabilityValue(snapshotBefore, capabilityId, value);
    const raw = this.assertControlAllowed(deviceId, capabilityId,
      capabilityId === snapshotBefore?.binaryCapabilityId && normalizedValue === false);
    const requested: CapabilityWrite = { capabilityId, value: normalizedValue };
    this.assertBinaryWriteAllowed(snapshotBefore, requested);
    this.currentLimitPolicy.assertInstallationCapability(deviceId, raw, requested);
    const sdkWrite = resolveSdkWrite(snapshotBefore, raw, requested, this.currentLimitPolicy);
    logEvCapabilityRequest(deviceId, capabilityId, normalizedValue, snapshotBefore);
    if (sdkWrite.kind === 'none') {
        emitTransportDebug({ event: 'device_capability_write_skipped', deviceId, capabilityId,
            value: normalizedValue, reasonCode: 'no_device_command' });
        return normalizedValue;
    }
    const { write, readBackAsWritten } = sdkWrite;

    incPerfCounter('device_action_total');
    incPerfCounter(`device_action.capability.${capabilityId}`);
    // The Homey device behind the view: the write and its echo are the Homey device's.
    const homeyDeviceId = this.snapshotStore.sourceDeviceId(deviceId);
    const ownWrite = this.observationState.ownWrites.begin(
      homeyDeviceId, write.capabilityId, Date.now(), binaryAuthority,
    );
    emitCapabilityWriteDebug(
        'device_capability_write_requested',
        deviceId,
        capabilityId,
        normalizedValue,
        write,
    );
    // Recorded once Homey answered (a failure too: it may have landed), so a
    // read started while the write was on its way does not take it.
    await sendWithTemperatureWriteEvidence(
      this.observationProducers.temperature, this.snapshotStore, deviceId, requested, ownWrite,
      () => this.sendCapabilityWrite(deviceId, write, ownWrite,
        this.answerTimes.kindOf(snapshotBefore, requested, write, readBackAsWritten)),
    ).finally(() => this.observationState.noteWriteAnswered(deviceId, ownWrite, snapshotBefore, capabilityId));
    emitCapabilityWriteDebug('device_capability_write_accepted', deviceId, capabilityId, normalizedValue, write);

    if (binaryAuthority && !this.snapshotStore.binarySwitches.allows(deviceId, binaryAuthority.generation)) {
      return normalizedValue;
    }
    if (readBackAsWritten && readBackFromSnapshot(snapshotBefore)) {
        recordLocalWriteObservation({
            state: this.observationState.getObservationState(),
            latestSnapshot: this.snapshotStore.getSnapshot(),
            deviceId,
            capabilityId,
            value: normalizedValue,
        });
    }
    // The accepted write publishes no observed value of its own. Publish the
    // unchanged observed state so the observer projection remains an exact
    // shadow while confirmation still has to arrive through snapshot/realtime
    // telemetry. A local read-back value can carry forward over an older
    // pull until newer telemetry arrives. Temperature writes keep their
    // diagnostics but await a reported setpoint before changing the snapshot.
    if (binaryAuthority) {
        this.dispatchObservedStateForDevice(deviceId, capabilityId);
    }

    logEvCapabilityAccepted(deviceId, capabilityId, normalizedValue,
      this.snapshotStore.getSnapshotByDeviceId(deviceId));
    return normalizedValue;
  }

  /**
   * A value the device's integration keeps on it (`KeptCapabilityValues`),
   * sent as PELS's own write. It is no binary control of the device: the
   * planner's switch gates and settle evidence do not apply.
   */
  async keepCapabilityValue(deviceId: string, write: CapabilityWrite): Promise<void> {
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    const homeyDeviceId = this.snapshotStore.sourceDeviceId(deviceId);
    const sent = this.observationState.ownWrites.begin(homeyDeviceId, write.capabilityId, Date.now());
    await this.sendCapabilityWrite(deviceId, write, sent, 'other')
      .finally(() => this.observationState.noteWriteAnswered(deviceId, sent, snapshot, write.capabilityId));
  }

  /**
   * A home battery's signed setpoint: the claim capability is written to its
   * Homey value first, unless the battery already reports that value, then
   * `target_power` takes the setpoint mapped onto the battery's declared range,
   * in the app's own value (`toBatterySetpointCapabilityValue`: its sign, and
   * its 0 W value). Returns the watts written in PELS's sign, the setpoint
   * the executor records. A battery that reports Homey's value while it
   * no longer holds it is caught by the storage lane's claim check, as any
   * other claim lost after a setpoint is.
   *
   * The setpoint is never written after a claim write that failed. A claim
   * write Homey answered with an HTTP error status resolves as
   * `claim_rejected`, for the battery owner to judge against the binding. A
   * claim write with no answer (a timeout, a connection reset, an unreadable
   * 2xx: its outcome unknown), a refused setpoint and a missing REST client
   * throw.
   *
   * A battery driven through its app's actions has no claim to write: its
   * integration's command actions run (`HomeBatteryAppActions.command`), and
   * any failure throws.
   */
  async requestStoragePower(command: StoragePowerCommand): Promise<StoragePowerWrite> {
    const { deviceId } = command;
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    const surface = requireDrivableSurface(snapshot, deviceId);
    if (surface.kind === 'app_actions') {
      if (command.control.kind !== 'app_actions') throw new Error('Home battery command lacks app-action authority.');
      return this.confirmAppActionsOnNextRead(this.batteryAppActions
        .command(deviceId, command.setpointW, command.control.target, command.validUntilMs));
    }
    if (command.validUntilMs !== undefined && command.setpointW !== 0) {
      throw new Error('This battery cannot enforce a timed setpoint.');
    }
    if (command.control.kind !== 'capability') {
      throw new Error('Home battery command authority does not match binding.');
    }
    // Checked here as well as in `setCapability`, so a write that never left
    // PELS is not mistaken for one the battery's app rejected.
    if (!hasRestClient()) throw new Error('REST client not ready');
    const { response } = surface;
    const writeCapability = (capabilityId: string, value: unknown) => this.setCapability(deviceId, capabilityId, value);
    if (response.kind === 'follows_meter') {
      // The mode is the command: one claim write, whatever the battery reports now.
      const setpointW = toTargetPowerCapabilityValue(command.setpointW, surface.range);
      const mode = meterModeFor(response.modes, setpointW);
      const rejected = await writeBatteryClaim(surface.claim.capabilityId, mode, writeCapability);
      return rejected ?? { kind: 'written', setpointW };
    }
    const binding = requireHomeBatteryBinding(this.snapshotStore, deviceId);
    const needsClaim = snapshot?.batteryClaim?.value !== response.claimValue;
    if (needsClaim) {
      const rejected = await writeBatteryClaim(surface.claim.capabilityId, response.claimValue, writeCapability);
      if (rejected !== undefined) return rejected;
    }
    const setpointW = toTargetPowerCapabilityValue(command.setpointW, surface.range);
    await writeBatteryTarget(
      toBatterySetpointCapabilityValue(binding, setpointW),
      needsClaim && response.releaseZeroMode !== undefined,
      writeCapability,
    );
    return { kind: 'written', setpointW };
  }

  /** Native solar production caps and their hand-back, without synthetic telemetry. */
  async requestProductionControl(command: import('../../ports/inverterControl').InverterCommand): Promise<void> {
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(command.deviceId);
    if (!snapshot) throw new Error('Inverter no longer exists.');
    const { deviceId } = command;
    if (command.kind === 'production_limit') {
      const surface = snapshot.inverterControl;
      if (!surface || surface.authority !== 'limit_and_release' || snapshot.available === false) {
        throw new Error('Inverter is unavailable for production limits.');
      }
      if (surface.mode === 'switchable' && snapshot.inverterObservation?.mode.kind !== 'controlled') {
        await this.setCapability(deviceId, 'target_power_mode', 'homey');
      }
      await this.setCapability(deviceId, 'target_power', command.limitW);
    } else {
      await this.releaseProduction(deviceId, snapshot.inverterControl, command.target);
    }
  }

  private async releaseProduction(
    deviceId: string,
    current: InverterControlSurface | undefined,
    target: import('../../ports/inverterControl').InverterReleaseTarget,
  ): Promise<void> {
    if (target.kind === 'watts_and_mode') this.requireInverterBinding(deviceId, target.binding);
    if (target.kind === 'watts_and_mode' && target.mode.kind === 'autonomous') {
      // In its own mode the saved target_power may be a dormant zero. Written
      // first, while PELS's mode still applies, it would cap production at
      // that value, and stay so if the mode write then failed. The mode alone
      // returns the inverter to its own control and confirms the hand-back.
      await this.setCapability(deviceId, 'target_power_mode', target.mode.value);
      return;
    }
    if (current?.authority === 'limit_and_release'
      && inverterRestorationLimitW(target.limitW, current) !== target.limitW) {
      throw new Error('The inverter production range changed before hand-back.');
    }
    await this.setCapability(deviceId, 'target_power', target.limitW);
    if (target.kind === 'watts_and_mode') {
      this.requireInverterBinding(deviceId, target.binding);
      await this.setCapability(deviceId, 'target_power_mode', target.mode.value);
    }
  }

  private requireInverterBinding(deviceId: string, expected: InverterControlBinding): void {
    const raw = this.snapshotStore.getTrackedRawDevice(deviceId);
    const current = raw?.capabilitiesObj ? resolveInverterControl(raw, raw.capabilitiesObj) : null;
    if (!current || !inverterBindingsMatch(expected, current)) {
      throw new Error('The inverter control binding changed before hand-back.');
    }
  }

  async requestStorageOwnMode(command: StorageOwnModeCommand): Promise<void> {
    const { deviceId, control } = command;
    const surface = requireDrivableSurface(this.snapshotStore.getSnapshotByDeviceId(deviceId), deviceId);
    if (surface.kind !== 'app_actions') throw new Error('Home battery mode command does not match binding.');
    await this.confirmAppActionsOnNextRead(this.batteryAppActions.ownMode(deviceId, control.target));
  }

  /**
   * A battery app's actions, running. They act on whatever device the app drives,
   * which no capability write names, so the next confirming read covers every
   * device (`noteCommandOnUnnamedDevices`), whichever actions ran and whether
   * they failed: a failed run may still have landed.
   */
  private confirmAppActionsOnNextRead<T>(run: Promise<T>): Promise<T> {
    return run.finally(() => this.observationState.noteCommandOnUnnamedDevices());
  }

  /**
   * Hand a battery back: `target_power` 0 first, so the battery is idle before
   * anyone else holds it (an exact 0 in every app's sign, never the binding's
   * 0 W hold value: an app that reads 0 as its own idle mode is handed back
   * in it), then the claim capability is restored to the value
   * recorded before PELS claimed it. The restore is written even when the 0 W
   * write failed: a battery back under its own mode no longer follows the
   * setpoint, while one left under Homey's claim would hold its last setpoint
   * through every retry back-off. Either failure then throws, the restore's
   * first. Whether the battery is still PELS's to hand back, and whether its
   * claim capability declares that value, is the battery owner's call, made
   * against its claim record; this writes unconditionally.
   *
   * A battery driven through its app's actions is handed back by its
   * integration's hand-back actions (`HomeBatteryAppActions.handBack`). A
   * command for the other kind of binding than the battery has now is refused:
   * the owner's record and the battery no longer describe the same control.
   */
  async releaseStorageControl(command: StorageReleaseCommand): Promise<void> {
    const { deviceId } = command;
    const surface = requireDrivableSurface(this.snapshotStore.getSnapshotByDeviceId(deviceId), deviceId);
    if (command.handBack === 'app_actions' && surface.kind === 'app_actions') {
      await this.confirmAppActionsOnNextRead(this.batteryAppActions.handBack(deviceId, command.target));
      return;
    }
    if (command.handBack !== 'claim_capability' || surface.kind !== 'setpoint') {
      throw new Error(`Home battery ${deviceId} hand-back does not match its control binding`);
    }
    // A meter-following battery has no setpoint to zero: restoring its mode is the whole hand-back.
    if (surface.response.kind === 'follows_meter') {
      await this.setCapability(deviceId, surface.claim.capabilityId, command.restoreClaimValue);
      return;
    }
    const zeroed = await this.setCapability(deviceId, HOME_BATTERY_SETPOINT_CAPABILITY_ID, 0).then(
      () => ({ failed: false as const }),
      (error: unknown) => ({ failed: true as const, error }),
    );
    await this.setCapability(deviceId, surface.claim.capabilityId, command.restoreClaimValue);
    if (zeroed.failed) throw zeroed.error;
  }

  async requestSteppedLoadStep(
    params: SteppedLoadWrite,
  ): Promise<SteppedLoadStepRequestResult> {
    this.currentLimitPolicy.assertStepAllowed(params);
    const { deviceId, profile, desiredStepId } = params;
    this.chargingCurrentControl.assertInstallationStepAllowed(deviceId);
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    const route = this.resolveStepWriteRoute(snapshot);
    if (route === 'waiting') return { requested: false, reason: 'command_unavailable' };
    const isOffStep = isSteppedLoadOffStep(profile, desiredStepId);
    this.observationProducers.noteChargingCommand(deviceId, isOffStep ? 'stop' : 'start', Date.now());
    const rawDevice = this.assertControlAllowed(deviceId, undefined, isOffStep);
    const binding = rawDevice && resolveChargingCurrentAdapter(rawDevice);
    const routesBuiltIn = binding !== undefined && this.chargingCurrentControl.routesBuiltIn(deviceId);
    if (rawDevice && binding && (binding.sharedCircuit === undefined || routesBuiltIn)) {
      if (isOffStep) {
        if (!snapshot?.binaryCapabilityId) return { requested: false, reason: 'command_unavailable' };
        await this.setCapability(deviceId, snapshot.binaryCapabilityId, false);
        return { requested: true, acknowledged: true, transport: 'native_capability' };
      }
      if (routesBuiltIn) {
        return this.requestBuiltInCurrent(params, rawDevice);
      }
    }
    if (route === 'native') {
      return this.requestNativeSteppedLoadStep(params);
    }

    return this.triggerSteppedFlow(params, snapshot);
  }

  private resolveStepWriteRoute(snapshot: TransportDeviceSnapshot | undefined): 'native' | 'flow' | 'waiting' {
    if (!snapshot) return 'flow';
    if (snapshot.pendingSteppedLoad || !this.hasCurrentInstallationRoute(snapshot)) return 'waiting';
    if (snapshot.manualFlowSteppedLoad && this.nativeWiring.steppedLoadFlowSetup(snapshot.id) !== 'ready') {
      return 'waiting';
    }
    const projected = isNativeSteppedLoadControlEnabled(snapshot) ? 'native' : 'flow';
    const accepted = this.nativeWiring.resolveGatedStepRoute(snapshot);
    // A scan can change the route before the device snapshot takes the new control model.
    return accepted === undefined || accepted === projected ? projected : 'waiting';
  }

  private async requestBuiltInCurrent(
    request: SteppedLoadWrite, device: HomeyDeviceLike,
  ): Promise<SteppedLoadStepRequestResult> {
    const { deviceId, planningCurrentA, planningPowerW } = request;
    const epoch = this.snapshotStore.getSnapshotByDeviceId(deviceId)?.controlAdapter?.currentActionEpoch;
    const transport = await this.chargingCurrentControl.writeCurrent(device, planningCurrentA,
      (id, value) => this.setCapability(deviceId, id, value));
    const liveEpoch = this.snapshotStore.getSnapshotByDeviceId(deviceId)?.controlAdapter?.currentActionEpoch;
    if (transport !== 'homey_action' || epoch === undefined || epoch !== liveEpoch) {
      return { requested: true, acknowledged: true, transport };
    }
    const receipt = { epoch, acknowledgedAtMs: Date.now(), planningPowerW };
    return { requested: true, acknowledged: true, transport,
      ...(this.chargingCurrentControl.sessions.recordCurrentAction(deviceId, receipt)
        ? { currentActionReceipt: receipt } : {}) };
  }

  private async requestNativeSteppedLoadStep(request: SteppedLoadWrite): Promise<SteppedLoadStepRequestResult> {
    const { deviceId, profile, desiredStepId } = request;
    const nativeRequested = await this.snapshotStore.nativeSteppedAdapters.setStep(
      deviceId, profile, desiredStepId,
      (capabilityId, value) => {
        // A device without a binary pause can stop through its watt target.
        if (capabilityId === 'target_power' && value === 0) {
          this.observationProducers.noteChargingCommand(deviceId, 'stop', Date.now());
        }
        return this.setCapability(deviceId, capabilityId, value);
      },
    );
    if (!nativeRequested) return { requested: false, reason: 'command_unavailable' };
    return { requested: true, acknowledged: true, transport: 'native_capability' };
  }

  /**
   * Homey's control of a watt-stepped device, which the plan claims while the
   * device is managed and its mode reads anything but `homey`: `needed`. A
   * device whose app refused the claim is `refused` until its retry is due.
   */
  getTargetPowerControlClaim(deviceId: string): 'needed' | 'refused' | undefined {
    const raw = this.snapshotStore.getLastAcceptedRawDevice(deviceId);
    if (!raw) return undefined;
    const claim = this.chargingCurrentControl.sessions.targetPowerClaimOf(raw, Date.now());
    if (claim === 'refused') return claim;
    return claim === 'needed' && this.snapshotStore.nativeSteppedAdapters.controlsTargetPower(deviceId)
      ? claim : undefined;
  }

  /** Whether the device's app refused Homey's control of its watt target, until the claim is retried. */
  isTargetPowerControlRefused(deviceId: string) { return this.getTargetPowerControlClaim(deviceId) === 'refused'; }

  /** Write `target_power_mode = homey`. */
  async requestTargetPowerControlClaim(
    request: TargetPowerControlClaimWrite,
  ): Promise<TargetPowerControlClaimResult> {
    const { deviceId } = request;
    const preparation = this.currentLimitPolicy.prepareInstallationClaim(deviceId);
    if (preparation.kind === 'prepare') await this.setCapability(deviceId, 'target_power', preparation.watts);
    if (preparation.kind !== 'ready') return { kind: 'not_sent' };
    const claims = this.chargingCurrentControl.sessions.targetPowerClaims;
    try {
      const claimed = await this.snapshotStore.nativeSteppedAdapters.claimTargetPower(
        deviceId, (capabilityId, value) => this.setCapability(deviceId, capabilityId, value),
      );
      if (!claimed) return { kind: 'not_sent' };
      claims.noteAccepted(deviceId, Date.now());
      return { kind: 'claimed' };
    } catch (error) {
      // Only an answer from the device's app is a refusal. A claim with no answer
      // may still have landed: it waits out the landing window like an accepted
      // one, so it is not written again on every rebuild.
      if (resolveHomeyHttpStatusCode(error) === undefined) {
        claims.noteAccepted(deviceId, Date.now());
        throw error;
      }
      claims.noteRefused(deviceId, Date.now());
      return { kind: 'refused', errorMessage: normalizeError(error).message };
    }
  }

  /** Send `write`; a session that reads the device differently after the answer has it published again. */
  private async sendCapabilityWrite(deviceId: string, write: CapabilityWrite, sent: OwnCapabilityWrite,
    kind: WriteAnswerKind): Promise<void> {
    const before = this.snapshotStore.getSnapshotByDeviceId(deviceId);
    if (isPhysicalChargerStart(before, write)) this.observationState.noteChargerStart(deviceId, sent.sentAtMs);
    // A thermostat on an external sensor takes its own setpoint and switch.
    const send = this.externalTemperature.takesWrite(sent.deviceId, write.capabilityId)
      ? this.externalTemperature.write.bind(this.externalTemperature) : setRawCapabilityValue;
    const failure = await this.answerTimes.timeWrite(deviceId, kind, () => send(
      sent.deviceId, write.capabilityId, write.value, sent.transactionId,
    )).then(() => null, (error: unknown) => ({ error }));
    try {
      const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
      if (this.chargingCurrentControl.observeWriteOutcome(deviceId, write, failure, sent.sentAtMs) && snapshot) {
        this.snapshotStore.replaceSnapshotEntry(deviceId, this.chargingCurrentControl.projectControl(snapshot));
        this.dispatchObservedStateForDevice(deviceId);
      }
    } catch (error) {
      // The write's own answer stands: an accepted write stays accepted.
      this.logger.structuredLog.error({
        event: 'write_outcome_projection_failed', deviceId, err: normalizeError(error),
      });
    }
    if (failure) throw failure.error;
  }

  private async triggerSteppedFlow(
    params: SteppedLoadWrite,
    snapshot: TransportDeviceSnapshot | undefined,
  ): Promise<SteppedLoadStepRequestResult> {
    const { deviceId, desiredStepId, planningPowerW, planningCurrentA, previousStepId } = params;
    const triggerCard = this.getFlowTriggerCard('desired_stepped_load_changed');
    if (!triggerCard?.trigger) return { requested: false, reason: 'command_unavailable' };

    try {
      const outcome = await awaitFlowTriggerAcceptance(() => triggerCard.trigger({
        step_id: desiredStepId,
        planning_power_w: planningPowerW,
        planning_current_a: planningCurrentA,
        previous_step_id: previousStepId ?? '',
      }, {
        deviceId,
      }));
      // The Flow drives whatever devices it does, which no write names.
      this.observationState.noteCommandOnUnnamedDevices();
      if (outcome === 'timed_out') {
        this.logger.structuredLog.warn({
          event: 'stepped_load_flow_trigger_unacknowledged',
          reasonCode: 'flow_trigger_timeout',
          deviceId,
          deviceName: snapshot?.name,
          desiredStepId,
          planningPowerW,
          commandTransport: 'flow',
          timeoutMs: FLOW_TRIGGER_ACCEPTANCE_TIMEOUT_MS,
        });
        return { requested: true, acknowledged: false, transport: 'flow', reasonCode: 'flow_trigger_timeout' };
      }
      return { requested: true, acknowledged: true, transport: 'flow' };
    } catch (error: unknown) {
      this.logger.structuredLog.error({
        event: 'stepped_load_command_failed',
        reasonCode: 'flow_trigger_failed',
        deviceId,
        deviceName: snapshot?.name,
        desiredStepId,
        planningPowerW,
        commandTransport: 'flow',
        err: normalizeError(error),
      });
      return { requested: false, reason: 'flow_trigger_rejected' };
    }
  }
}

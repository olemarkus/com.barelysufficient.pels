import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { CAR_CHARGE_LIMIT_CAPABILITY_ID, isCarChargeLimitPercent } from '../carChargeLimit';
import { isIgnoredOwnStepEcho } from './nativeSteppedRealtime';
import { isWithheldCapabilityReport, withAcceptedCapabilityReport } from './deviceReadContract';
import { THERMOSTAT_MODE_CAPABILITY_ID } from './thermostatModeRealtime';
import type { OwnCapabilityWrite } from './ownCapabilityWrites';
import { isEvObserved } from '../../../packages/shared-domain/src/evObservedState';
import { isEvPlugStateConnected } from '../../../packages/shared-domain/src/evPlugState';
import type { EvCarLinkEventEmitter, EvCarLinkProducer } from '../evCarLinkProducer';
import type { EvCarLinkEvent } from '../evCarLinkEvents';
import type {
  AdapterUnavailableStatus, AssociatedCarSnapshot, CarConfirmation,
} from '../../../packages/contracts/src/types';
import type { CarLinkCarStatus, CarLinkConnection, CarLinkDiagnostics } from '../../ports/carLinkDiagnostics';
import type { CarIdentificationState } from '../../../packages/contracts/src/evCarLink';
import { EV_CAR_LINK_COINCIDENCE_WINDOW_MS } from '../evCarLink';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import type { DeviceParseSettings, DeviceTransportOptions } from './transportTypes';
import { StandingCarConfirmations } from './standingCarConfirmations';

import type { TemperatureRecoveryService } from './temperatureRecovery';
import type { BinarySettleEvidenceService } from './binarySettleEvidence';
import type { ObservationBridge } from './observationBridge';
import type { ObservationProducers } from '../observationProducers';
import type { DeviceSnapshotReader } from './deviceSnapshotReader';
import type { TransportNotifications } from './transportNotifications';
import type { DeviceConfigurationStore } from '../deviceConfiguration';
import type { HomeyDeviceLike } from '../../utils/types';
import { handleRealtimeDeviceUpdateEvent, handleRealtimeViewUpdate } from './deviceUpdateHandling';
import { handleRealtimeCapabilityUpdateWithProbe } from './realtimeCapabilityHandling';
import { getIsAvailable } from './managerHelpers';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import {
  projectFlowInventoryDevice, type FlowReportedCapabilityId, type FlowReportedCapabilityEntry,
} from './flowReportedCapabilities';
import { reprojectFlowReport } from './flowReportObservation';
import { updateFlowCarChargeLimit } from './stateOfCharge';

/** Why a charger's wait for a car ended, with the car that ended it. */
type WaitEnd = Pick<Extract<EvCarLinkEvent, { event: 'ev_car_link_waiting_ended' }>, 'reason' | 'carId' | 'carName'>;

const adapterStatusChanged = (
  previous: AdapterUnavailableStatus | undefined,
  current: AdapterUnavailableStatus | undefined,
): boolean => previous?.kind !== current?.kind
  || previous?.factText !== current?.factText || previous?.reasonText !== current?.reasonText;

/** Realtime ingestion collaborators. Refresh lifecycle state and SDK lifecycle are absent. */
export class RealtimeIngestService {
  constructor(
    readonly binaryEvidence: BinarySettleEvidenceService,
    readonly observationBridge: ObservationBridge,
    readonly observationProducers: ObservationProducers,
    readonly temperatureRecovery: TemperatureRecoveryService,
    readonly reader: DeviceSnapshotReader,
    readonly notifications: TransportNotifications,
    private readonly deviceConfiguration: DeviceConfigurationStore,
  ) {}

  handleDeviceUpdate(device: HomeyDeviceLike): void {
    if (this.reader.snapshotStore.binarySwitches.selection(device)) {
      this.reader.snapshotStore.noteRealtimeSwitchRead(device.id, Date.now());
    }
    handleRealtimeDeviceUpdateEvent(this, device);
    const target = this.reader.externalPower?.targetForSocket(device.id);
    if (target) {
      this.reader.externalPower?.noteRealtimeSocketUpdate(device.id, Date.now());
      this.rebuildFromAcceptedRead(target);
    }
  }

  /** Validate one reporting Flow target from the accepted raw inventory or a scoped read. */
  async readFlowInventoryDevice(
    deviceId: string, read: () => Promise<{ devices: HomeyDeviceLike[] }>,
  ) {
    const store = this.reader.snapshotStore;
    const accepted = store.getLastAcceptedRawDevice(deviceId);
    if (accepted) return projectFlowInventoryDevice(accepted);
    const startedAt = Date.now();
    const result = await read();
    const concurrent = store.getLastAcceptedRawDevice(deviceId);
    if (concurrent) return projectFlowInventoryDevice(concurrent);
    const device = this.reader.resolveAcceptedReads(result.devices, startedAt)
      .find((entry) => entry.id === deviceId);
    if (!device) return undefined;
    store.rememberNewRawDevice(device);
    handleRealtimeViewUpdate(this, device);
    return projectFlowInventoryDevice(device);
  }

  reprojectFlowReport(
    deviceId: string, capabilityId: FlowReportedCapabilityId, report: FlowReportedCapabilityEntry,
  ): void {
    reprojectFlowReport(this, deviceId, capabilityId, report);
  }

  reportCarChargeLimit(chargerId: string, percent: number): void {
    const charger = this.reader.snapshotStore.getSnapshotByDeviceId(chargerId);
    if (!charger?.isEvCharger) throw new Error('Select an EV charger.');
    if (this.reader.sources.settings.getEvCarAssociationCarIds(chargerId).length > 0) return;
    if (!isEvObserved(charger) || !isEvPlugStateConnected(charger.evChargingState)) {
      throw new Error('Connect a car before reporting its charge limit.');
    }
    if (updateFlowCarChargeLimit(charger, percent)) this.observationBridge.dispatchStateForDevice(chargerId);
  }

  /** Re-admit a device's facets from its accepted read, as a whole-device update would. */
  rebuildFromAcceptedRead(deviceId: string): void {
    const accepted = this.reader.snapshotStore.getLastAcceptedRawDevice(deviceId);
    if (accepted) handleRealtimeViewUpdate(this, accepted);
  }

  /** Only a complete, accepted device read may update integration session evidence. */
  observeChargingDevice(device: HomeyDeviceLike): void {
    const current = this.reader.chargingCurrentControl;
    current.synchronizeTrust();
    current.sessions.observeDevice(device, Date.now());
    this.synchronizeAdapterState(device.id);
  }

  private synchronizeAdapterState(wholeUpdateDeviceId?: string): void {
    const current = this.reader.chargingCurrentControl;
    for (const snapshot of this.reader.snapshotStore.getSnapshot()) {
      if (current.sessions.controls(snapshot)) this.publishAdapterState(snapshot, wholeUpdateDeviceId);
    }
  }

  private publishAdapterState(accepted: TransportDeviceSnapshot, wholeUpdateDeviceId: string | undefined): void {
    const snapshot = accepted;
    // Home authorization can recover from companion capability events. The
    // accepted device read still owns Homey's independent availability.
    const raw = this.reader.snapshotStore.getLastAcceptedRawDevice(snapshot.id);
    const previousAvailability = snapshot.available;
    const previousAdapter = snapshot.controlAdapter;
    snapshot.available = raw !== undefined && getIsAvailable(raw);
    const resolved = this.reader.chargingCurrentControl.projectControl(snapshot);
    snapshot.available = resolved.available;
    snapshot.controlAdapter = resolved.controlAdapter;
    const sessionStateChanged = snapshot.evChargingState !== resolved.evChargingState;
    snapshot.evChargingState = resolved.evChargingState;
    const powerKw = resolved.measuredPowerKw;
    if (powerKw !== undefined && powerKw !== snapshot.measuredPowerKw) {
      handleRealtimeCapabilityUpdateWithProbe(this, snapshot.id, 'measure_power', powerKw * 1000, false);
    }
    this.deviceConfiguration.set(snapshot);
    const offEvidenceChanged = previousAdapter?.activityOffEvidence !== snapshot.controlAdapter?.activityOffEvidence;
    if (previousAvailability !== snapshot.available || sessionStateChanged || offEvidenceChanged
        || adapterStatusChanged(previousAdapter?.unavailableStatus, snapshot.controlAdapter?.unavailableStatus)) {
      this.observationBridge.dispatchStateForDevice(snapshot.id);
    }
    // Pair whole-device evidence only after its binary observation is committed.
    if (offEvidenceChanged && snapshot.id !== wholeUpdateDeviceId) {
      this.observationBridge.emitControlStateChanged({ deviceId: snapshot.id, pelsEcho: false });
    }
  }

  dispatchWriteObservation(deviceId: string, capabilityId: string | undefined): void {
    if (capabilityId === undefined) this.publishDeviceConfiguration(deviceId);
    this.observationBridge.dispatchStateForDevice(deviceId, capabilityId);
  }

  /** Publish the same accepted snapshot before its observation reaches consumers. */
  publishDeviceConfiguration(deviceId: string): void {
    const snapshot = this.reader.snapshotStore.getSnapshotByDeviceId(deviceId);
    if (snapshot) this.deviceConfiguration.set(snapshot);
    else this.deviceConfiguration.remove(deviceId);
  }

  private discardStaleSwitchEcho(
    deviceId: string, capabilityId: string, echoed: OwnCapabilityWrite | undefined,
  ): boolean {
    const store = this.reader.snapshotStore;
    if (!echoed?.binaryAuthority || store.binarySwitches.allows(deviceId, echoed.binaryAuthority.generation)) {
      return false;
    }
    if (store.getSnapshotByDeviceId(deviceId)?.binaryCapabilityId === capabilityId) {
      this.observationBridge.state.requestReadAfterWrite(deviceId);
    }
    return true;
  }

  private consumeSwitchOrRetainCapabilityReport(
    device: HomeyDeviceLike, capabilityId: string, value: unknown, echo: boolean,
  ): boolean {
    if (device.selectedBinarySwitch?.id === capabilityId) {
      return this.handleSelectedSwitchReport(device, capabilityId, value);
    }
    // A value the device's read contract rejects is no reading: the last accepted one stays.
    if (isWithheldCapabilityReport(device, capabilityId, value)) return true;
    if (isIgnoredOwnStepEcho(capabilityId, echo)) return false;
    const accepted = withAcceptedCapabilityReport(device, capabilityId, value, Date.now());
    this.reader.snapshotStore.updateAcceptedRawDevice(accepted);
    if (accepted === device || capabilityId !== THERMOSTAT_MODE_CAPABILITY_ID
      || !device.withheldCapabilityIds?.includes(capabilityId)) return false;
    this.rebuildFromAcceptedRead(device.id);
    return true;
  }

  private handleSelectedSwitchReport(raw: HomeyDeviceLike, capabilityId: string, value: unknown): boolean {
    const store = this.reader.snapshotStore;
    if (store.binarySwitches.selection(raw)?.id !== capabilityId || !raw.selectedBinarySwitch?.declaredReadableSwitch) {
      return true;
    }
    const now = Date.now();
    store.noteRealtimeSwitchRead(raw.id, now);
    if (typeof value !== 'boolean') {
      const capabilitiesObj = Object.fromEntries(
        Object.entries(raw.capabilitiesObj).filter(([id]) => id !== capabilityId),
      );
      store.updateAcceptedRawDevice({
        ...raw, capabilities: raw.capabilities.filter((id) => id !== capabilityId), capabilitiesObj,
      });
      this.binaryEvidence.clearInvalidControlPayload(raw.id, capabilityId);
      this.rebuildFromAcceptedRead(raw.id);
      return true;
    }
    store.updateAcceptedRawDevice(withAcceptedCapabilityReport(raw, capabilityId, value, now));
    if (store.getSnapshotByDeviceId(raw.id)?.binaryCapabilityId === capabilityId) return false;
    this.rebuildFromAcceptedRead(raw.id);
    return true;
  }

  private handleChargerChargeLimitReport(deviceId: string, capabilityId: string, value: unknown): boolean {
    if (capabilityId !== CAR_CHARGE_LIMIT_CAPABILITY_ID
      || this.reader.snapshotStore.getSnapshotByDeviceId(deviceId)?.deviceClass !== 'evcharger') return false;
    if (isCarChargeLimitPercent(value)) this.rebuildFromAcceptedRead(deviceId);
    return true;
  }

  private handleExternalPowerReport(deviceId: string, capabilityId: string): boolean {
    const power = this.reader.externalPower;
    if (!power) return false;
    if (capabilityId === 'meter_power') return power.sourceForDevice(deviceId) !== undefined;
    if (capabilityId !== 'measure_power' && capabilityId !== 'onoff') return false;
    const target = power.targetForSocket(deviceId);
    if (target) this.rebuildFromAcceptedRead(target);
    return target !== undefined || (capabilityId === 'measure_power' && power.sourceForDevice(deviceId) !== undefined);
  }

  handleCapabilityUpdate(
    homeyDeviceId: string, reportedCapabilityId: string, reportedValue: unknown, transactionId: string | undefined,
  ): void {
    // Classified once per Homey event, under the Homey device and capability PELS
    // wrote: whatever the adapter derives from PELS's echo is PELS's echo too.
    const echoed = this.observationBridge.state.ownWrites.takeEcho(homeyDeviceId, reportedCapabilityId, transactionId);
    const pelsEcho = echoed !== undefined;
    this.reader.keptValues.observeReport(homeyDeviceId, reportedCapabilityId, reportedValue);
    // The view the report belongs to, and the capability and value as it reads them (`projectRead`).
    const source = this.reader.snapshotStore.getLastAcceptedRawDevice(homeyDeviceId);
    const { deviceId, capabilityId, value } = source
      ? getDeviceAdapter(source).routeReport(source, reportedCapabilityId, reportedValue)
      : { deviceId: homeyDeviceId, capabilityId: reportedCapabilityId, value: reportedValue };
    if (this.discardStaleSwitchEcho(deviceId, capabilityId, echoed)) return;
    if (echoed !== undefined && this.reader.shouldTrackRealtimeDevice(deviceId)) {
      this.observationProducers.temperature.observeEcho(deviceId, echoed.transactionId, Date.now());
    }
    // Keep accepted source fields current before a later whole-device read can
    // retain them. Follow the step lane's echo policy: native current echoes
    // are accepted observations; other local writes are not.
    const raw = this.reader.snapshotStore.getLastAcceptedRawDevice(deviceId);
    if (raw && this.consumeSwitchOrRetainCapabilityReport(raw, capabilityId, value, pelsEcho)) return;
    if (this.handleChargerChargeLimitReport(deviceId, capabilityId, value)) return;
    if (this.handleExternalPowerReport(deviceId, capabilityId)) return;
    const session = this.reader.chargingCurrentControl.sessions;
    this.reader.chargingCurrentControl.synchronizeTrust();
    session.observeCapability(deviceId, capabilityId, value, pelsEcho);
    this.synchronizeAdapterState();
    const snapshot = this.reader.snapshotStore.getSnapshotByDeviceId(deviceId);
    for (const event of session.controlEvents(snapshot ?? deviceId, capabilityId, value)) {
      handleRealtimeCapabilityUpdateWithProbe(this, deviceId, event.capabilityId, event.value, pelsEcho);
    }
    if (!this.reader.snapshotStore.getSnapshotByDeviceId(deviceId)) this.deviceConfiguration.remove(deviceId);
  }
}

/**
 * Whether every one of these cars reports unplugged. A match needs a car's
 * plug-in, so none comes until one reports it. A car PELS cannot read says
 * nothing about its plug, so it keeps the wait open.
 */
const allUnplugged = (cars: readonly CarLinkCarStatus[]): boolean => cars.every(
    (car) => car.availability === 'observed' && !isEvPlugStateConnected(car.state));

/** The charger's selected cars that are still in Homey. */
const presentSelectedCarIds = (
    settings: DeviceParseSettings, snapshots: TransportSnapshotStore, chargerId: string,
): string[] => settings.getEvCarAssociationCarIds(chargerId)
    .filter((carId) => snapshots.getDeviceMembership(carId) !== 'removed');

type ChargerWait = { waiting: true } | { waiting: false; end: WaitEnd };

/**
 * Whether a charger is plugged in with no car from its selection, linked or
 * confirmed; when it is not, why, with the car that ended a wait.
 */
function readChargerWait(
    chargerId: string,
    probe: EvCarLinkProducer,
    settings: DeviceParseSettings,
    snapshots: TransportSnapshotStore,
): ChargerWait {
    const charger = snapshots.getSnapshotByDeviceId(chargerId);
    if (!charger) return { waiting: false, end: { reason: 'charger_removed' } };
    if (!isEvObserved(charger)) return { waiting: false, end: { reason: 'plug_state_unknown' } };
    if (!isEvPlugStateConnected(charger.evChargingState)) return { waiting: false, end: { reason: 'unplugged' } };
    const selected = settings.getEvCarAssociationCarIds(chargerId);
    if (selected.length === 0) return { waiting: false, end: { reason: 'selection_cleared' } };
    const confirmation = probe.getCarConfirmation(chargerId);
    if (confirmation && selected.includes(confirmation.carId)) {
        return {
            waiting: false, end: { reason: 'confirmed', carId: confirmation.carId, carName: confirmation.carName },
        };
    }
    const car = probe.getAssociatedCarForCharger(chargerId);
    if (car && selected.includes(car.carId)) {
        return { waiting: false, end: { reason: 'linked', carId: car.carId, carName: car.carName } };
    }
    return { waiting: true };
}

/** Explicit identification and continuous unmatched-connection episodes. */
export function createEvCarAssociationControl(
    probe: EvCarLinkProducer,
    settings: DeviceParseSettings,
    snapshots: TransportSnapshotStore,
    getTrigger: DeviceTransportOptions['getFlowTriggerCard'],
    emit: EvCarLinkEventEmitter,
) {
    const waiting = new Map<string, { sinceMs: number; elapsedMinutes: number }>();
    const standing = new StandingCarConfirmations(probe, settings, snapshots, emit);

    const chargerName = (chargerId: string): string => snapshots.getSnapshotByDeviceId(chargerId)?.name ?? chargerId;

    const readWait = (chargerId: string): ChargerWait => readChargerWait(chargerId, probe, settings, snapshots);

    function startWaiting(chargerId: string, nowMs: number): void {
        waiting.set(chargerId, { sinceMs: nowMs, elapsedMinutes: 0 });
        const connection = probe.waitReports.connection(chargerId);
        emit({
            component: 'devices',
            event: 'ev_car_link_waiting_started',
            chargerId,
            chargerName: chargerName(chargerId),
            ...(connection === undefined ? {} : { connection }),
            cars: probe.waitReports.describeCars(chargerId, settings.getEvCarAssociationCarIds(chargerId)),
        });
    }

    /** Ends the charger's wait, if it has one, for the reason `readWait` gave. */
    function endWaiting(chargerId: string, nowMs: number, end: WaitEnd): void {
        const episode = waiting.get(chargerId);
        if (!episode) return;
        waiting.delete(chargerId);
        emit({
            component: 'devices',
            event: 'ev_car_link_waiting_ended',
            chargerId,
            chargerName: chargerName(chargerId),
            waitedMs: Math.max(0, nowMs - episode.sinceMs),
            ...end,
        });
    }

    function isWaiting(chargerId: string): boolean {
        return snapshots.getSnapshotByDeviceId(chargerId)?.available === true && readWait(chargerId).waiting;
    }

    /**
     * The wait as a device card states it. A charger linked to a car outside its
     * selection has a car, and one whose selected cars have all left Homey has
     * nothing to confirm, so neither is said to be identifying one. It times out
     * when the window from the connection the probe saw has closed: whether the
     * plug-in went unmatched, matched two cars or lost its link, past matches are
     * all that is left, and the probe tries those only until then.
     */
    function identificationState(chargerId: string, nowMs: number): CarIdentificationState {
        if (!isWaiting(chargerId) || probe.getAssociatedCarForCharger(chargerId) !== undefined) return 'not_waiting';
        const present = presentSelectedCarIds(settings, snapshots, chargerId);
        if (present.length === 0) return 'not_waiting';
        const sinceMs = probe.waitReports.connection(chargerId)?.atMs ?? waiting.get(chargerId)?.sinceMs;
        if (sinceMs !== undefined && nowMs - sinceMs >= EV_CAR_LINK_COINCIDENCE_WINDOW_MS) return 'timed_out';
        return allUnplugged(probe.waitReports.describeCars(chargerId, present)) ? 'selected_cars_unplugged' : 'waiting';
    }

    function confirm(
        chargerId: string, carId: string, nowMs: number, source: 'confirmed' | 'standing_car' = 'confirmed',
    ): void {
        try {
            if (!settings.getEvCarAssociationCarIds(chargerId).includes(carId)) {
                throw new Error('Select this car for the charger before confirming it.');
            }
            if (!snapshots.getSnapshotByDeviceId(chargerId)?.available) throw new Error('The charger is unavailable.');
            probe.confirmAssociation(chargerId, carId, nowMs, source);
            standing.settle(chargerId);
            const read = readWait(chargerId);
            if (!read.waiting) endWaiting(chargerId, nowMs, read.end);
        } catch (error) {
            emit({
                component: 'devices', event: 'ev_car_link_confirmation_rejected', chargerId, carId,
                reason: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
    }

    /** Observation calls start/end episodes; only the heartbeat emits elapsed crossings. */
    function observe(nowMs: number): void {
        probe.retainConfirmedAssociations((chargerId, carId) =>
            snapshots.getDeviceMembership(chargerId) !== 'removed'
            && snapshots.getDeviceMembership(carId) !== 'removed'
            && !connectionEnded(snapshots, chargerId)
            && settings.getEvCarAssociationCarIds(chargerId).includes(carId));
        const ended = [...waiting.keys()].flatMap((id): Array<[string, WaitEnd]> => {
            const read = readWait(id);
            return read.waiting ? [] : [[id, read.end]];
        });
        for (const [id, end] of ended) endWaiting(id, nowMs, end);
        standing.assume(nowMs, isWaiting, (chargerId, carId, atMs) => confirm(chargerId, carId, atMs, 'standing_car'));
        for (const charger of snapshots.getSnapshot()) {
            if (isWaiting(charger.id) && !waiting.has(charger.id)) startWaiting(charger.id, nowMs);
        }
    }

    function tick(nowMs: number): void {
        observe(nowMs);
        for (const [chargerId, episode] of waiting) {
            if (!isWaiting(chargerId)) continue;
            const elapsedMinutes = Math.max(episode.elapsedMinutes, (nowMs - episode.sinceMs) / 60_000);
            const previousMinutes = episode.elapsedMinutes;
            waiting.set(chargerId, { sinceMs: episode.sinceMs, elapsedMinutes });
            if (Math.floor(previousMinutes) === Math.floor(elapsedMinutes) || previousMinutes >= 60) continue;
            void Promise.resolve().then(() => getTrigger?.('ev_car_association_waiting')?.trigger(
                { charger_name: chargerName(chargerId) }, { chargerId, previousMinutes, elapsedMinutes },
            )).catch((error: unknown) => emit({
                component: 'devices', event: 'ev_car_link_waiting_trigger_failed', chargerId,
                reason: error instanceof Error ? error.message : String(error),
            }));
        }
    }
    function diagnostics(
        deviceId: string, reads: CarLinkAssociationReads, nowMs: number,
    ): CarLinkDiagnostics | undefined {
        return snapshots.getSnapshotByDeviceId(deviceId)?.isEvCharger
            ? resolveChargerCarLink(deviceId, probe, settings, waiting.get(deviceId)?.sinceMs,
                reads, identificationState(deviceId, nowMs))
            : resolveCarLinkCarDiagnostics(deviceId, probe, settings, snapshots, reads);
    }
    /** Forget a charger's confirmed car, and settle its wait at once. */
    function clear(chargerId: string, nowMs: number): void {
        standing.clear(chargerId, nowMs);
        observe(nowMs);
    }

    /** When and how the probe saw this charger's current connection start; absent when it is not plugged in. */
    const connection = (chargerId: string): CarLinkConnection | undefined => probe.waitReports.connection(chargerId);

    return { isWaiting, connection, identificationState, diagnostics, confirm, observe, tick, clear };
}

function connectionEnded(snapshots: TransportSnapshotStore, chargerId: string): boolean {
    const charger = snapshots.getSnapshotByDeviceId(chargerId);
    return charger !== undefined && isEvObserved(charger) && !isEvPlugStateConnected(charger.evChargingState);
}

/** The association and confirmation for a charger, as the transport narrows them to its selected cars. */
type CarLinkAssociationReads = {
    associatedCar: (chargerId: string) => AssociatedCarSnapshot | undefined;
    confirmedCar: (chargerId: string) => CarConfirmation | undefined;
};

/**
 * The car link as it stands for a charger or a car, for a problem report;
 * `undefined` for a device that is neither a charger nor a car the probe tracks
 * or a charger selected.
 */
function resolveCarLinkCarDiagnostics(
    deviceId: string,
    probe: EvCarLinkProducer,
    settings: DeviceParseSettings,
    snapshots: TransportSnapshotStore,
    reads: CarLinkAssociationReads,
): CarLinkDiagnostics | undefined {
    const chargerIds = snapshots.getSnapshot()
        .filter((charger) => charger.isEvCharger && settings.getEvCarAssociationCarIds(charger.id).includes(deviceId))
        .map((charger) => charger.id);
    if (chargerIds.length === 0 && !probe.getObservedCarDeviceIds().includes(deviceId)) return undefined;
    const associatedChargerId = chargerIds.find((chargerId) => reads.associatedCar(chargerId)?.carId === deviceId);
    return { role: 'car', chargerIds, ...(associatedChargerId === undefined ? {} : { associatedChargerId }) };
}

function resolveChargerCarLink(
    chargerId: string,
    probe: EvCarLinkProducer,
    settings: DeviceParseSettings,
    waitingSinceMs: number | undefined,
    reads: CarLinkAssociationReads,
    identificationState: CarIdentificationState,
): CarLinkDiagnostics {
    const connection = probe.waitReports.connection(chargerId);
    const associated = reads.associatedCar(chargerId);
    const confirmed = reads.confirmedCar(chargerId);
    const selected = settings.getEvCarAssociationCarIds(chargerId);
    const linkState = probe.getChargerLinkState(chargerId);
    const identificationSinceMs = connection?.atMs ?? waitingSinceMs;
    const linkOutsideSelection = linkState.carId && selected.length > 0 && !selected.includes(linkState.carId);
    return {
        linkState,
        identificationState,
        ...(identificationState !== 'not_waiting' && identificationSinceMs !== undefined
            ? { identificationSinceMs } : {}),
        ...(linkOutsideSelection ? { linkOutsideSelection: true } : {}),
        role: 'charger',
        selection: selected.length > 0 ? 'selected' : 'any_car',
        cars: probe.waitReports.describeCars(chargerId, probe.waitReports.carIdsFor(selected)),
        ...(connection === undefined ? {} : { connection }),
        ...(associated ? { associatedCar: { carId: associated.carId, carName: associated.carName } } : {}),
        ...(confirmed ? { confirmedCar: { carId: confirmed.carId, carName: confirmed.carName } } : {}),
        ...(waitingSinceMs === undefined ? {} : { waitingSinceMs }),
    };
}

import type { MainFusePhaseCapabilities } from '../../packages/shared-domain/src/settings/mainFusePhaseSource';
import type { ChargingCurrentControl } from './chargingCurrentControl';
import type { ChargingPhaseTransport } from './chargingPhaseTransport';
import type { ChargingPhaseCommand, ChargingPhaseDevice } from '../ports/chargingPhases';
import type { ChargingPhaseCount } from '../../packages/contracts/src/chargingPhases';
import type { ChargingPhaseEnvelope, ChargingPhasePoint } from '../../packages/planner-types/src/chargingPhases';
import type { HomeBatteryAppActions } from './homeBatteryAppActions';
import type { InverterAppActions } from './inverterAppActions';
import type { InverterControlOption } from '../../packages/contracts/src/inverterControl';
import type { HomeyActionAccess } from './transport/homeyActionAccess';
import { createHomeyActionOwners, type HomeyActionOwners } from './homeyActionOwners';
import type { TaskDeviceConstraint } from '../../packages/contracts/src/taskDelivery';
import type { CarIdentificationState } from '../../packages/contracts/src/evCarLink';
/**
 * Device-layer hub: owns observed current device state and the device-specific
 * actuation transport behind one boundary. Reconcile/merge changes are
 * governed by the invariants digest in `lib/device/AGENTS.md` (planned /
 * commanded / observed / effective-planning / pending stay strictly separate;
 * source trust order; an older full fetch must never roll back a fresher
 * realtime or local-write observation) — read it before touching this file.
 *
 * The planner never imports this module directly: plan code reaches
 * `lib/device` only through the producer seams allowlisted by
 * `no-plan-to-device` (`deviceActionProjection.ts`, `deviceResidualKw.ts`), so
 * changes here must surface planner-facing data
 * through those seams, never as new exports for `lib/plan` to import.
 *
 * The transport owns snapshot orchestration, device writes, and the
 * dispatcher/projection bridge. SDK setup and the realtime socket are owned by
 * `DeviceHomeySdk`; observation dispatch, snapshot commit, and writes have
 * separate owners. Snapshot refresh and realtime ingestion have separate
 * services, each composed from only the collaborators its workflow uses. See
 * `notes/state-management/observer-transport-split.md`.
 */
import { RetainedPowerPersistence } from './retainedPowerPersistence';
import type Homey from 'homey';
import type { SteppedLoadWrite, TargetPowerControlClaimResult as ClaimResult,
  TargetPowerControlClaimWrite } from '../ports/steppedLoadWrite';
import type { EvChargingCurrentDiagnostics } from '../ports/evChargingCurrentDiagnostics';
import type { HomeBatteryDevicesRead } from '../ports/homeBatteryDevices';
import type { BatteryControlRead } from '../ports/batteryControlOwner';
import type {
    StorageOwnModeCommand, StoragePowerCommand, StorageReleaseCommand,
} from '../ports/storageCommand';
import type { FlowSteppedLoadAdmission } from '../ports/flowSteppedLoadAdmission';
import { admitFlowSteppedLoadReport } from './transport/observationFlowStepped';
import type {
  AssociatedCarSnapshot, CarConfirmation, TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import {
  applyAssociatedCarStateOfCharge, clearAssociatedCarStateOfCharge, resolveAssociatedCar,
} from './transport/carAssociation';
import type { CarWakeHost } from './carWakeHost';
import type { HomeyDeviceLike, Logger } from '../utils/types';
import { createObservationProducers, type ObservationProducers } from './observationProducers';
import { DeviceHomeySdk, type DeviceCollector } from './transport/deviceHomeySdk';
import type { CapabilityUpdateCallback } from './liveFeed';
import { ObservationBridge } from './transport/observationBridge';
import { SnapshotCommit } from './transport/snapshotCommit';
import {
  getDebugObservedSources,
  TemperatureRecoveryService,
  type DeviceDebugObservedSources,
} from './transport/managerObservation';
import type { DeviceParseSources } from './transport/managerParseTypes';
import type { LiveMeterReadings, MeterMonthlyPeakRead, MeterPhasesRead } from '../ports/homeMeterReadings';
import {
  createEstimateDecisionLogState,
  createPeakLearningState,
  type DeviceTransportOptions,
  type DeviceTransportPowerState,
  type ResolvedTransportPowerState,
  type SnapshotRefreshMetrics,
  type SnapshotRefreshOptions,
} from './transport/transportTypes';
import type { NativeRelayBinding, NativeRelayOffResult } from '../ports/nativeRelay';
import { BinarySettleEvidenceService } from './transport/binarySettleEvidence';
import {
    buildBinaryCommandConfirmationSnapshot, readNativeRelayBinding, requestBinaryControl, resolveTemperatureTarget,
} from './transport/semanticControlResolution';
import {
    ChargerCurrentHandoffDelivery, ChargerCurrentHandoffState, DeviceWriteService,
} from './transport/deviceWrites';
import type { ZoneTree } from './transport/managerZones';
import { type RetainedRawDevices, TransportSnapshotStore } from './transport/transportSnapshotStore';
import { RuntimeDeviceConfiguration } from './runtimeDeviceConfiguration';
import type { DeviceConfigurationStore } from './deviceConfiguration';
import {
  computePeriodicStatusMetrics,
  fetchLiveGenerationW as runFetchLiveGenerationW,
  type LiveGenerationRead,
  SnapshotRefreshService,
  SnapshotRefreshState,
  readLiveMeters,
  readMeterMonthlyPeak,
  readMeterPhases,
} from './transport/snapshotRefresh';
import { DeviceSnapshotReader, createDeviceParseSources } from './transport/deviceSnapshotReader';
import { createEvCarAssociationControl, RealtimeIngestService } from './transport/transportServices';
import { TransportNotifications } from './transport/transportNotifications';
import {
    resolveCarAssociationCandidatesRead,
    resolveChargerPhasePresetsRead,
} from './settingsUiDeviceReads';

export type { DeviceDebugObservedSource, DeviceDebugObservedSources } from './transport/managerObservation';
export type {
  DeviceTransportOptions,
  SnapshotRefreshMetrics,
} from './transport/transportTypes';

/**
 * `DeviceTransport` as everything outside `lib/device` may hold it: writes, the
 * by-id read, the zone tree, the producer predicates — but not `getSnapshot`.
 * The cached array has one owner (`deviceReads.ts`), and a type that cannot hand
 * it out is what keeps it that way. Declared here rather than beside `AppContext`
 * because it is this class's own narrowing: `lib/device` may not import
 * `lib/app` (`no-domain-to-app-layer`), so a port declared there could never be
 * named by the module that owns it — and routing consumers' device-type import
 * through `lib/app` would launder a peer edge past `setup:boundaries` without
 * decoupling anything.
 */
export type DeviceTransportPort = Omit<DeviceTransport, 'getSnapshot'>;

export class DeviceTransport {
    /** The owner's Homey API key and the one runner of every app action card: charger current and battery actions. */
    readonly chargingAccess: HomeyActionAccess;
    readonly chargingCurrentControl: ChargingCurrentControl;
    private readonly chargingPhases: ChargingPhaseTransport;
    /** The host of every home battery driven through its app's Flow actions, on the shared API key. */
    readonly batteryAppActions: HomeBatteryAppActions;
    /** The host of every inverter whose own app holds export at zero, on the same key. */
    readonly inverterAppActions: InverterAppActions;
    readonly applianceAppActions: HomeyActionOwners['applianceAppActions'];
    private readonly deviceSdk: DeviceHomeySdk;
    /** How fast Homey answers PELS's writes to each device, and the on/off confirmation window from it. */
    readonly writeAnswerTimes: HomeyActionOwners['answerTimes'];
    private readonly logger: Logger;
    // Owner-side widened shape: these stored objects are mutated in place across
    // kinds (incl. the EV plug-state the consumer-facing snapshot type omits).
    private readonly snapshotStore: TransportSnapshotStore;
    private readonly refreshState = new SnapshotRefreshState();
    private readonly runtimeConfiguration: RuntimeDeviceConfiguration;
    get deviceConfigurationStore(): DeviceConfigurationStore { return this.runtimeConfiguration; }
    // Per-device transient-miss state for targeted (by-id) refreshes. A device
    // present in the targeted request set but absent from the read result this
    // cycle advances its {misses,firstMissMs}; a successful read (or any full
    // refresh) resets it. Owned here, mutated by `mergeTargetedRefreshSnapshot`,
    // which drives the read-count + wall-clock retain-vs-drop grace.
    private powerState: ResolvedTransportPowerState;
    private readonly retainedPower: RetainedPowerPersistence;
    private readonly observationBridge: ObservationBridge;
    private readonly binaryEvidence: BinarySettleEvidenceService;
    private readonly sources: DeviceParseSources;
    private readonly getFlowTriggerCard: DeviceTransportOptions['getFlowTriggerCard'];
    // Read-only home-battery awareness producer. Holds the detected battery-id set
    // (the authoritative role-membership set the app's managed/controllable
    // resolution consults) and emits `battery_state_observed`; never feeds the
    // hard-cap import path. A battery is commanded only through the actuator's
    // storage intents (`requestStoragePower` / `releaseStorageControl` below),
    // never by this producer. See `batteryStateProducer.ts`. Constructed in the
    // constructor body (its emit needs the already-assigned logger).
    private readonly observationProducers: ObservationProducers;
    readonly carWake: CarWakeHost;
    private readonly carAssociationControl: ReturnType<typeof createEvCarAssociationControl>;
    private readonly writeService: DeviceWriteService;
    readonly chargerHandoffs: ChargerCurrentHandoffDelivery;
    // Read-only PV / solar production awareness producer. Holds the detected solar-id
    // set (the authoritative role-membership set the app's managed/controllable
    // resolution consults) and emits `solar_production_observed`; never feeds the
    // hard-cap import path nor the whole-home generation aggregate. See
    // `solarProductionProducer.ts`.
    // Read-only EV car-to-charger link probe. Correlates class `car` devices
    // (invisible to the rest of PELS) against charger plug edges and emits
    // structured events only — no planning, admission, or actuation consumer.
    // See `evCarLinkProducer.ts`.
    private readonly notifications: TransportNotifications;
    private readonly reader: DeviceSnapshotReader;
    private readonly refreshService: SnapshotRefreshService;
    private readonly realtimeIngest: RealtimeIngestService;

    private readonly handleRealtimeCapabilityUpdate: CapabilityUpdateCallback = (
        deviceId, capabilityId, value, transactionId,
    ): void => {
        this.realtimeIngest.handleCapabilityUpdate(deviceId, capabilityId, value, transactionId);
        this.refreshChargingPhaseProfile(deviceId);
        this.carAssociationControl.observe(Date.now());
        this.chargerHandoffs.observeVehicleReport(deviceId, capabilityId);
    };

    /** Heartbeat for the EV car-link probe's elapsed-time decisions. */
    tickEvCarLink(nowMs: number): void {
        this.carAssociationControl.observe(nowMs);
        this.observationProducers.tickEv(nowMs);
        this.carAssociationControl.tick(nowMs);
    }

    confirmCarAssociation(chargerId: string, carId: string): void {
        this.carAssociationControl.confirm(chargerId, carId, Date.now());
    }

    getCarConfirmation(chargerId: string): CarConfirmation | undefined {
        const confirmation = this.observationProducers.evCarLink.getCarConfirmation(chargerId);
        return confirmation && this.getCarAssociationCarIds(chargerId).includes(confirmation.carId)
            ? confirmation : undefined;
    }

    clearCarConfirmation(chargerId: string): void { this.carAssociationControl.clear(chargerId, Date.now()); }

    isWaitingForCarAssociation(chargerId: string): boolean { return this.carAssociationControl.isWaiting(chargerId); }
    readChargerConnection(id: string) { return this.carAssociationControl.connection(id); }
    readStateOfChargeSessionHigh(id: string): number | undefined { return this.snapshotStore.readSessionHigh(id); }

    getCarIdentificationState(chargerId: string, nowMs: number): CarIdentificationState {
        return this.carAssociationControl.identificationState(chargerId, nowMs);
    }

    getCarLinkChargerIdentities = () => this.getSnapshot()
        .filter((device) => device.isEvCharger).map(({ id, name }) => ({ id, name }));

    /**
     * The car link as it stands for a charger or a car, for a problem report;
     * `undefined` for a device that is neither a charger PELS reads nor a car
     * the probe tracks or a charger selected.
     */
    getCarLinkDiagnostics(deviceId: string, capturedAtMs: number) {
        return this.carAssociationControl.diagnostics(deviceId, {
            associatedCar: (chargerId) => this.getAssociatedCar(chargerId),
            confirmedCar: (chargerId) => this.getCarConfirmation(chargerId),
        }, capturedAtMs);
    }

    getCarAssociationCarIds(id: string) { return this.sources.settings.getEvCarAssociationCarIds(id); }

    reportCarChargeLimit(id: string, pct: number): void { this.realtimeIngest.reportCarChargeLimit(id, pct); }

    private readonly handleRealtimeDeviceUpdate = (device: HomeyDeviceLike): void => {
        this.realtimeIngest.handleDeviceUpdate(device);
        this.carAssociationControl.observe(Date.now());
    };

    constructor(
        homey: Homey.App,
        logger: Logger,
        powerState: DeviceTransportPowerState,
        options: DeviceTransportOptions,
    ) {
        this.logger = logger;
        this.snapshotStore = new TransportSnapshotStore(options.externalPower, options.settings);
        this.getFlowTriggerCard = options.getFlowTriggerCard;
        // Late-bound: the refresh service is built below, and a zone change can
        // only arrive once the transport is running.
        this.notifications = new TransportNotifications(
            options.onSnapshotMutated,
            (zoneId) => this.refreshService.refreshZoneTreeIfUnknown(zoneId),
            options.onDeviceInventoryRefreshed,
            () => this.refreshService.requestInventoryRefresh('view_removed'),
        );
        this.deviceSdk = new DeviceHomeySdk(
            homey,
            this.logger,
            this.handleRealtimeDeviceUpdate,
            this.handleRealtimeCapabilityUpdate,
            () => this.refreshService.refreshInventory('live_feed'), options,
        );
        // One key owner, and the two owners that run actions on it, shared by the reads and writes below.
        const actionOwners = createHomeyActionOwners(this.deviceSdk, this.snapshotStore, logger, options);
        this.chargingAccess = actionOwners.access;
        this.writeAnswerTimes = actionOwners.answerTimes;
        this.batteryAppActions = actionOwners.batteryAppActions;
        this.inverterAppActions = actionOwners.inverterAppActions;
        this.applianceAppActions = actionOwners.applianceAppActions;
        this.chargingCurrentControl = actionOwners.chargingCurrentControl;
        this.chargingPhases = this.createChargingPhaseTransport(actionOwners);
        // Roles and saved current choices are resolved by their owning services.
        this.sources = createDeviceParseSources(options, this, this.chargingCurrentControl, this.chargingPhases);
        this.observationProducers = createObservationProducers(
            (p) => this.logger.structuredLog.info(p),
            options,
            this.snapshotStore,
            // The probe reports; this decides whether anything is written.
            (reading) => {
                if (!applyAssociatedCarStateOfCharge(
                    this.sources.settings.getEvCarAssociationCarIds(reading.chargerId),
                    this.observationProducers.evCarLink.getAssociatedCarForCharger(reading.chargerId),
                    this.snapshotStore,
                    reading,
                )) return;
                this.dispatchObservedStateForDevice(reading.chargerId, 'measure_battery');
            },
            (chargerId) => {
                this.chargerHandoffs.endAssociation(chargerId);
                if (!clearAssociatedCarStateOfCharge(this.snapshotStore, chargerId)) return;
                this.dispatchObservedStateForDevice(chargerId, 'measure_battery');
            },
            this, this.chargingCurrentControl,
        );
        this.runtimeConfiguration = new RuntimeDeviceConfiguration(options.settings, this, this.snapshotStore,
            this.chargingCurrentControl, this.observationProducers.evCarOfferLimits);
        this.carWake = actionOwners.createCarWake(this.observationProducers.evNoDraw);
        this.carAssociationControl = createEvCarAssociationControl(
            this.observationProducers.evCarLink, this.sources.settings, this.snapshotStore,
            this.getFlowTriggerCard, this.observationProducers.carLinkEvents,
        );
        this.observationBridge = new ObservationBridge(
            this.snapshotStore, options.observedStateDispatcher, this.observationProducers.temperature,
        );
        this.writeService = this.createWriteService();
        this.chargerHandoffs = new ChargerCurrentHandoffDelivery(this.snapshotStore, this.chargingCurrentControl,
            this.observationProducers.evCarLink, this.runtimeConfiguration.currentLimits, this.sources,
            this.observationBridge.state,
            new ChargerCurrentHandoffState(this.deviceSdk.runtime.settings, options.controlContests));
        this.powerState = {
            ...powerState,
            lastEstimateDecisionLogByDevice: createEstimateDecisionLogState(),
            ...createPeakLearningState(),
            onLearnedPeakChanged: () => options.flowBacked.persistLearnedPeaks(),
        };
        // The measured-power resolver, built with what it retains restored from the
        // store before the first read (`retainedPowerPersistence.ts`).
        this.retainedPower = new RetainedPowerPersistence(options.retainedPowerStore);
        this.binaryEvidence = new BinarySettleEvidenceService(
            this.snapshotStore,
            this.observationBridge.state,
            this.logger,
            (deviceId) => this.shouldTrackRealtimeDevice(deviceId),
        );
        const snapshotCommit = new SnapshotCommit(
            this.snapshotStore, this.deviceConfigurationStore, this.binaryEvidence, this.retainedPower,
        );
        const temperatureRecovery = new TemperatureRecoveryService(
            this.observationBridge.state,
            this.snapshotStore,
            (deviceId) => this.realtimeIngest.rebuildFromAcceptedRead(deviceId),
            (deviceId) => this.observationBridge.nextCursor(deviceId),
            (event) => this.observationBridge.dispatchControlStateChanged(event),
        );
        this.reader = new DeviceSnapshotReader(
            this.snapshotStore,
            this.sources,
            this.powerState,
            this.retainedPower,
            this.logger, this.chargingCurrentControl,
            this.batteryAppActions, this.inverterAppActions, this.writeService, this.applianceAppActions,
        );
        this.refreshService = new SnapshotRefreshService(
            this.refreshState,
            snapshotCommit,
            this.observationBridge,
            this.observationProducers,
            temperatureRecovery,
            this.reader,
            this.deviceSdk,
            this.notifications,
        );
        this.realtimeIngest = new RealtimeIngestService(
            this.binaryEvidence,
            this.observationBridge,
            this.observationProducers,
            temperatureRecovery,
            this.reader,
            this.notifications,
            this.deviceConfigurationStore,
        );
    }

    private createWriteService(): DeviceWriteService {
        return new DeviceWriteService(
            this.snapshotStore,
            this.observationBridge.state,
            this.logger,
            this.chargingCurrentControl,
            this.batteryAppActions, this.inverterAppActions,
            this.sources.nativeWiring,
            this.runtimeConfiguration.currentLimits,
            this.observationProducers,
            (cardId) => this.getFlowTriggerCard?.(cardId),
            (id, cap) => this.realtimeIngest.dispatchWriteObservation(id, cap),
            this.writeAnswerTimes, this.deviceSdk.externalTemperature,
        );
    }

    private createChargingPhaseTransport(actionOwners: HomeyActionOwners): ChargingPhaseTransport {
        return actionOwners.createChargingPhaseTransport(
            async (deviceId) => {
                await this.requestBinaryControl(deviceId, false, async () => {
                    throw new Error('Charging phase hand-back requires native pause control.');
                });
            },
            (deviceId) => this.runtimeConfiguration.currentLimits.resolve(deviceId),
            async (deviceId, write) => {
                await this.writeService.setCapability(deviceId, write.capabilityId, write.value);
            },
        );
    }

    readChargingPhaseDevices(): readonly ChargingPhaseDevice[] { return this.chargingPhases.readDevices(); }
    readChargingPhaseEnvelopes(device: ChargingPhaseDevice): readonly ChargingPhaseEnvelope[] {
        return this.chargingPhases.envelopes(device);
    }
    readChargingPhasePoint(device: ChargingPhaseDevice, phases: ChargingPhaseCount): ChargingPhasePoint {
        return this.chargingPhases.observedPoint(device, phases);
    }
    resetChargingPhaseEnvelope(deviceId: string, forceSinglePhase: boolean): void {
        this.chargingPhases.resetEnvelope(deviceId, forceSinglePhase);
        this.refreshChargingPhaseProfile(deviceId);
    }
    requestChargingPhaseControl(command: ChargingPhaseCommand): Promise<boolean> {
        return this.chargingPhases.request(command);
    }

    /** Realtime observations update descriptors; only a later meter sample decides another command. */
    private refreshChargingPhaseProfile(deviceId: string): void {
        const raw = this.snapshotStore.getLastAcceptedRawDevice(deviceId);
        const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
        if (!raw || !snapshot) return;
        const updated = this.chargingPhases.projectProfile(snapshot, raw);
        if (updated === snapshot) return;
        this.snapshotStore.replaceSnapshotEntry(deviceId, updated);
        this.runtimeConfiguration.set(updated);
        this.dispatchObservedStateForDevice(deviceId);
    }

    // Read-only producer seams, single-line like the fetch seams above.
    /** Whether `deviceId` is a currently-detected home battery (incl. offline). */
    isBatteryDevice(id: string): boolean { return this.observationProducers.battery.isBatteryDevice(id); }
    /** The detected home batteries, `unavailable` until a full refresh has settled them. */
    readHomeBatteryDevices(): HomeBatteryDevicesRead { return this.observationProducers.battery.readBatteryDevices(); }
    /**
     * Told once, when `readHomeBatteryDevices` first turns `resolved`; same
     * single-consumer lifecycle as `setOnZoneTreeCommitted`.
     */
    setOnHomeBatteryDevicesResolved(callback: (() => void) | undefined): void {
        this.observationProducers.battery.setOnBatteryDevicesResolved(callback);
    }
    /** The device as the battery control owner reads it (`DeviceSnapshotReader.readBatteryControl`). */
    readBatteryControl(id: string): BatteryControlRead { return this.reader.readBatteryControl(id); }
    /** Whether ANY home battery is currently detected (incl. offline). */
    hasBatteryDevices(): boolean { return this.observationProducers.battery.hasBatteryDevices(); }
    readInverterControlOptions(): InverterControlOption[] {
        return this.inverterAppActions.controlOptions(this.snapshotStore.getSnapshot());
    }

    requestProductionControl(command: import('../ports/inverterControl').InverterCommand): Promise<void> {
        return this.writeService.requestProductionControl(command);
    }

    /** Whether `deviceId` is a currently-detected solar device (incl. offline). */
    isSolarDevice(id: string): boolean { return this.observationProducers.solar.isSolarDevice(id); }
    /**
     * The car associated with this charger right now — the probe's live session,
     * narrowed to the cars the user allowed for it. Resolved per call rather than
     * held on the snapshot; see `transport/carAssociation.ts`.
     */
    getTaskDeliveryConstraint(deviceId: string): TaskDeviceConstraint {
        return this.observationProducers.evCarLink.getTaskDeliveryConstraint(deviceId);
    }

    /** Whether the charger's car has taken no power since charging was started (`evNoDrawWatch.ts`). */
    isCarNotTakingPower(id: string): boolean { return this.observationProducers.evNoDraw.isUnanswered(id); }
    /** How the charger's car answers the current it is offered (`evOfferResponseWatch.ts`). */
    get evOfferResponse() { return this.observationProducers.evOfferResponse; }
    /** The limit the car on each charger keeps to its offer, and its next try above it (`evCarOfferLimits.ts`). */
    get evCarOfferLimits() { return this.observationProducers.evCarOfferLimits; }


    getAssociatedCar(id: string): AssociatedCarSnapshot | undefined {
        return resolveAssociatedCar(this.sources.settings.getEvCarAssociationCarIds(id),
            this.observationProducers.evCarLink.getAssociatedCarForCharger(id));
    }

    /** Raw Flow feedback is resolved once against the owner-selected control configuration. */
    reportSteppedLoadActualStep(deviceId: string, stepId: string, planningPowerW?: number): FlowSteppedLoadAdmission {
        // Route selection commits before its snapshot refresh. Old Flow
        // feedback cannot gain authority while that projection is pending.
        if (this.chargingCurrentControl.routesBuiltIn(deviceId)) return { kind: 'native_control' };
        return admitFlowSteppedLoadReport(
            this.snapshotStore,
            this.deviceConfigurationStore,
            (snapshot, nowMs) => this.notifications.snapshotChanged(snapshot, nowMs),
            (observedDeviceId, capabilityId) => this.dispatchObservedStateForDevice(observedDeviceId, capabilityId),
            deviceId,
            stepId,
            planningPowerW,
        );
    }

    getSnapshot(): TargetDeviceSnapshot[] { return this.snapshotStore.getSnapshot(); }

    describeRetainedRawDevices(): RetainedRawDevices { return this.snapshotStore.describeLatestRawDevices(); }

    getNativeRelayBinding(deviceId: string): NativeRelayBinding | undefined {
        return readNativeRelayBinding(this.snapshotStore, deviceId);
    }

    /** Actuator preflight: writeability is resolved beside the transport binding. */
    canTurnOnDevice(deviceId: string): boolean { return this.writeService.canTurnOnDevice(deviceId); }

    /**
     * Whether the LAST committed FULL device read listed at least one raw
     * device. The snapshot starts as `[]`, so an empty list cannot say whether
     * the SDK answered or the boot fetch failed or came back empty
     * (`feedback_homey_sdk_unreliable`; the warmup gate releases on `timeout`
     * with whatever it has, and an empty raw read with no previous snapshot
     * commits at once); this can. It follows every full commit, so an
     * empty-read streak that outlasts the abandon grace and commits `[]`
     * turns it cold again — the device list is no longer known. Targeted
     * by-id reads and the car-link producer's snapshot writes do not move it.
     * The silent-meter escalation refuses to spend its one fail-closed shed
     * pass while this is false (`lib/power/meterSilenceEscalation.ts`).
     */
    hasWarmSnapshot(): boolean { return this.refreshState.isWarm(); }

    /**
     * Whether Homey has answered a full device read, also with no devices, so the
     * settings UI can show an empty home. Only `hasWarmSnapshot` proves removal.
     */
    hasInventoryAnswer(): boolean { return this.refreshState.hasInventoryAnswer(); }

    /** Homey answered and lists no device of the home's own: a new Homey, not one PELS cannot use. */
    homeyHasNoDevices(): boolean { return this.hasInventoryAnswer() && this.snapshotStore.listsNoDevices(); }

    getBinaryCommandConfirmationSnapshot = () =>
        buildBinaryCommandConfirmationSnapshot(this.snapshotStore.getSnapshot());
    /**
     * `TransportDeviceSnapshot`, not the narrower `TargetDeviceSnapshot`: the map
     * holds the transport's own shape, and owner-seam consumers intersect the
     * observed/descriptor PROBES onto what they receive. Declared as the base it
     * would compile anyway — every probe member is optional — and work only
     * because the object happens to be physically wider, which is the failure
     * `deviceDescriptorProjection.ts` was written to stop repeating.
     */
    getSnapshotByDeviceId(id: string) { return this.snapshotStore.getSnapshotByDeviceId(id); }
    getEvChargingCurrentDiagnostics(deviceId: string, nowMs: number): EvChargingCurrentDiagnostics | undefined {
        const configuration = this.runtimeConfiguration.get(deviceId);
        return configuration && this.runtimeConfiguration.currentLimits.describe(configuration, nowMs);
    }
    readDevicePowerSetup() { return this.deviceSdk.externalTemperature.withSetup(this.snapshotStore); }
    isLastResortAvailable(id: string) { return this.snapshotStore.externalPower?.isLastResortAvailable(id) ?? false; }

    refreshExternalDevicePowers(): void { this.refreshService.requestDependentInventoryRefresh('ownership'); }

    getUiPickerDevices(): TransportDeviceSnapshot[] { return this.reader.getUiPickerDevices(); }
    getHomeyDeviceIds(): ReadonlySet<string> { return this.snapshotStore.getHomeyDeviceIds(); }
    /** Only a warm accepted full inventory proves removal; a missing snapshot does not. */
    isDeviceConfirmedRemoved(deviceId: string): boolean {
        return this.hasWarmSnapshot() && this.snapshotStore.getDeviceMembership(deviceId) === 'removed';
    }
    /**
     * Reported charger wiring after the first answered full device read, over the
     * same raw list the picker parses, so unmanaged chargers count.
     */
    readChargerPhasePresets() {
        return resolveChargerPhasePresetsRead(this.hasInventoryAnswer(), this.snapshotStore.getLatestRawDevices());
    }
    /** Association-capable cars from the last answered full read; never starts another SDK fetch. */
    readCarAssociationCandidates() {
        return resolveCarAssociationCandidatesRead(
            this.hasInventoryAnswer(), this.snapshotStore.getLatestRawDevices(), this.observationProducers.evCarLink,
        );
    }
    /**
     * The poll's read of the given meters out of one live energy report, and
     * the report's generation, which this also publishes. Which home each meter
     * belongs to is the caller's (`lib/home/homeMeters.ts`); null when the read
     * failed.
     */
    async readMeters(meterDeviceIds: readonly string[]): Promise<LiveMeterReadings | null> {
        return readLiveMeters(
            this.logger,
            (watts, observedAtMs) => this.observationBridge.setGenerationW(watts, observedAtMs),
            meterDeviceIds,
            this.snapshotStore.polledMeters,
        );
    }
    /** The whole-home meter's per-phase capabilities; a failed read is `unavailable`, never no phases. */
    async readMeterPhases(
        meterDeviceId: string,
        ownerChoice: MainFusePhaseCapabilities | null,
    ): Promise<MeterPhasesRead> {
        const polledRead = this.snapshotStore.polledMeters.take('phases', meterDeviceId, Date.now());
        const identify = (device: HomeyDeviceLike) => this.reader.applyDeviceDriverOverride(device);
        return readMeterPhases(meterDeviceId, ownerChoice, identify, polledRead);
    }
    /** The month peak a home's meter reports itself (`readMeterMonthlyPeak`). */
    readMeterMonthlyPeak = (id: string): Promise<MeterMonthlyPeakRead> =>
        readMeterMonthlyPeak(id, (d) => this.reader.applyDeviceDriverOverride(d), this.snapshotStore.polledMeters);
    /**
     * Gross PV production for the flow source's companion poll
     * (`GenerationPollSource`) — a PURE READ that discriminates a missing
     * generation signal from a failed one, so the caller never publishes an SDK
     * failure as a measurement.
     *
     * Deliberately NOT `readMeters`: that path also reads the homes' meters. On
     * a flow home Homey's net is not authoritative — for a split import/export
     * meter it floors at 0 while the home genuinely exports (`test-devices` Run
     * D) — so recording it would overwrite a correct negative net with a wrong
     * zero, and sub-home samples would reach no flow-home consumer that expects
     * them.
     */
    async readGenerationW(): Promise<LiveGenerationRead> { return runFetchLiveGenerationW(this.logger); }
    get meterInventory() { return this.deviceSdk.meterInventory; }
    readDeviceInventory<T>(read: DeviceCollector<T>) { return this.deviceSdk.readDeviceInventory(read); }

    readFlowInventoryDevice(id: string) {
        return this.realtimeIngest.readFlowInventoryDevice(id, () => this.deviceSdk.fetchDevicesByIds([id], false));
    }
    reprojectFlowReport = (...args: Parameters<RealtimeIngestService['reprojectFlowReport']>): void =>
        this.realtimeIngest.reprojectFlowReport(...args);

    getDebugObservedSources(deviceId: string): DeviceDebugObservedSources | null {
        return getDebugObservedSources(this.observationBridge.state.getObservationState(), deviceId);
    }
    hasCommandAwaitingRead(): boolean { return this.observationBridge.state.hasCommandAwaitingRead(); }

    async init(): Promise<void> {
        await this.deviceSdk.initialize();
        await this.chargingCurrentControl.refreshHomeLocation();
        await this.chargingAccess.check();
    }

    async refreshSnapshot(options: SnapshotRefreshOptions): Promise<LiveMeterReadings | null> {
        const result = await this.refreshService.refresh(options);
        this.carAssociationControl.observe(Date.now());
        return result;
    }

    refreshRouteViews(ids: ReadonlySet<string>): Promise<void> { return this.refreshService.refreshRouteViews(ids); }

    requestInventoryRefresh(): void { this.refreshService.requestInventoryRefresh('flow_recovery'); }

    getPeriodicStatusMetrics(): ({ devicesTotal: number } & SnapshotRefreshMetrics) | null {
        return computePeriodicStatusMetrics(this.snapshotStore);
    }

    /**
     * Latest successfully fetched zone tree (`manager/zones/zone`), refreshed
     * co-temporally with the snapshot; `null` until the first successful fetch.
     * A failed fetch retains the previous tree (abandon-grace). Additive/
     * dormant: no runtime consumer yet — multi-home membership will join
     * device `zoneId`s against it.
     */
    getZoneTree(): ZoneTree | null { return this.refreshState.getZoneTree(); }

    /**
     * Subscribe/detach the zone-tree commit notification (see the field doc on
     * `onZoneTreeCommitted`). Single-consumer seam: the multi-home membership
     * wiring subscribes after construction and detaches with `undefined` at
     * uninit so a late detached commit cannot recompute a torn-down consumer.
     */
    setOnZoneTreeCommitted(callback: (() => void) | undefined): void {
        this.notifications.setZoneTreeCommitted(callback);
    }

    /** Realtime zone-move subscription; same single-consumer lifecycle as `setOnZoneTreeCommitted`. */
    setOnDeviceZoneChanged(callback: (() => void) | undefined): void {
        this.notifications.setDeviceZoneChanged(callback);
    }

    async setCapability(deviceId: string, capabilityId: string, value: unknown): Promise<unknown> {
        return this.writeService.setCapability(deviceId, capabilityId, value);
    }

    /**
     * Semantic binary write. Raw capability and native-vs-Flow routing stay
     * inside the transport owner seam and never enter planner/executor intent.
     */
    async requestBinaryControl(
        deviceId: string,
        desired: boolean,
        triggerFlow: (deviceId: string, capabilityId: string, desired: boolean) => Promise<void>,
        binarySwitchGeneration?: number,
        lastResortMaximumW?: number,
    ): Promise<NativeRelayOffResult | void | false> {
        return requestBinaryControl(this.snapshotStore, this.writeService, this.observationProducers,
            deviceId, desired, triggerFlow, binarySwitchGeneration, lastResortMaximumW);
    }

    /** Resolve the exact semantic setpoint before executor pending/retry preflight. */
    resolveTemperatureTarget(deviceId: string, desired: number): number {
        return resolveTemperatureTarget(this.snapshotStore.getSnapshot(), deviceId, desired);
    }

    /** Semantic primary-temperature write; transport resolves the SDK target. */
    async requestTemperatureTarget(deviceId: string, desired: number): Promise<number> {
        const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
        const target = snapshot?.targets.find((entry) => entry.id.startsWith('target_temperature'));
        if (!target) throw new Error(`No temperature target binding for device ${deviceId}`);
        const requested = await this.writeService.setCapability(deviceId, target.id, desired);
        if (typeof requested !== 'number') throw new Error(`Invalid temperature request for device ${deviceId}`);
        return requested;
    }

    isFlowBackedCapability(deviceId: string, capabilityId: string): boolean {
        const snapshot = this.snapshotStore.getSnapshotByDeviceId(deviceId);
        return snapshot?.flowBackedCapabilityIds?.includes(capabilityId) === true;
    }

    requestSteppedLoadStep(request: SteppedLoadWrite) { return this.writeService.requestSteppedLoadStep(request); }

    /** Homey's control of a watt-stepped device PELS manages (`TargetPowerControlClaims`). */
    getTargetPowerControlClaim(id: string) { return this.writeService.getTargetPowerControlClaim(id); }

    isTargetPowerControlRefused(id: string): boolean { return this.writeService.isTargetPowerControlRefused(id); }

    async requestTargetPowerControlClaim(request: TargetPowerControlClaimWrite): Promise<ClaimResult> {
        const result = await this.writeService.requestTargetPowerControlClaim(request);
        if (result.kind === 'refused') this.refreshService.requestDependentInventoryRefresh('claim');
        return result;
    }

    /** A home battery's signed setpoint; the claim and the range stay this owner's binding. */
    requestStoragePower(command: StoragePowerCommand) { return this.writeService.requestStoragePower(command); }

    requestStorageOwnMode(command: StorageOwnModeCommand) { return this.writeService.requestStorageOwnMode(command); }

    /** Hand a home battery back to the claim value recorded before PELS claimed it. */
    releaseStorageControl(command: StorageReleaseCommand) { return this.writeService.releaseStorageControl(command); }

    private shouldTrackRealtimeDevice(id: string): boolean { return this.reader.shouldTrackRealtimeDevice(id); }

    public destroy(): void {
        this.refreshService.stop();
        this.deviceSdk.stop();
        this.observationBridge.state.clear();
        this.snapshotStore.clearTrackedRawDevices();
    }

    /**
     * Dispatch the current observed state of a single device through the same
     * funnel + per-device cursor the realtime handlers use. For wiring-layer
     * paths that mutate a snapshot device's observed surface in place outside
     * transport's own handlers (e.g. app-side flow-backed freshness sync) — the
     * caller mutates the snapshot object (shared by reference with
     * `latestSnapshotById`), then calls this so the observer projection records
     * the change instead of lagging until the next full refresh. No-op when the
     * device isn't in the current snapshot.
     */
    dispatchObservedStateForDevice(deviceId: string, capabilityId?: string): void {
        this.observationBridge.dispatchStateForDevice(deviceId, capabilityId);
    }

}

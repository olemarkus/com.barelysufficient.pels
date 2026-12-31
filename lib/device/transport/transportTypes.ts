import type { ControlContestRecording } from '../../ports/controlContest';
import type { DeviceControlSettings } from '../deviceControlSettings';
import type { BatteryManagedRead } from '../../ports/batteryControlOwner';
import type { AcceptedFlowConflictSlice } from '../../flowApi/acceptedFlowConflictStore';
import type { FlowCapabilityWrites } from '../../flowApi/userFlows';
import type { RetainedPowerStore } from '../retainedPowerStore';
import type { VirtualThermostatStore } from '../virtualThermostatStore';
import type { EvCarOfferLimitStore } from '../evCarOfferLimitStore';
/**
 * Public type contracts + pure helpers for the `DeviceTransport` leaf and its
 * homey-free collaborator modules. Extracted from `deviceTransport.ts` so the
 * leaf stays focused on SDK wiring + orchestration.
 *
 * NOT in the Homey-SDK-leaf allowlist — must stay homey-free.
 */
import type {
    BinaryControlObservation, PendingSteppedLoad, TargetDeviceSnapshot,
} from '../../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { EvCarLinkSnapshotAccess } from '../evCarLinkWiring';
import type { DeviceJournal } from '../../ports/deviceJournal';
import type { HomeyDeviceList } from '../../ports/homeyDeviceList';
import type { PowerEstimateState } from '../devicePowerEstimate';
import type { PeakReadingWindow } from '../devicePowerPeak';
import type {
    ObservedCapabilityChange,
    ObservedControlStateChangedEvent,
    ObservedStateChangedEvent,
    ObservedStateEmitterDispatcher,
} from '../../ports/observedStateEvents';
import type { FlowReportedCapabilitiesForDevice } from './flowReportedCapabilities';

/**
 * Hysteresis threshold for the binary-settle EDGE detector
 * (`didMeasurePowerBecomeSignificantlyPositive`): did this device just cross
 * from ~0 into meaningfully drawing? That is settlement evidence for an on/off
 * command, and a threshold is the right tool for it.
 *
 * It is NOT a measurement filter. `DeviceMeasuredPowerResolver` used to drop
 * any reading at or below this floor, which turned "drawing 3 W" into the same
 * answer as "has no `measure_power`" — and absence is what licenses a consumer
 * to substitute rated power, so a few watts of standby could be booked as
 * kilowatts. The resolver now reports every non-negative finite reading.
 * Do not reintroduce this constant there.
 */
export const MIN_SIGNIFICANT_POWER_W = 5;
export const REALTIME_CAPABILITY_EVENT_WINDOW_MS = 2 * 1000;

/**
 * Announced when a reading MOVES a device's learned peak — a new entry, a higher
 * one, or a re-anchored window. Deliberately NOT on `PowerEstimateState`: the
 * estimator only reads that bag, and this is a wiring seam.
 *
 * The learned-peak write-back hangs off this rather than the snapshot-mutation
 * seam, which fires on a CHANGED calibration input: a reading equal to the
 * standing peak changes none of them while still re-anchoring `observedAtMs`, so
 * the window of the steadiest devices would expire in the store while memory said
 * it was fresh.
 */
type LearnedPeakChangedListener = { onLearnedPeakChanged: () => void };

/**
 * What the app hands the transport: the two power maps it shares with
 * persistence. The estimator's log-dedupe state is the transport's own, created
 * there, and a moved learned peak is persisted through `flowBacked`.
 */
export type DeviceTransportPowerState = Pick<PowerEstimateState, 'expectedPowerKwOverrides' | 'lastKnownPowerKw'>;

/**
 * The transport's own power bag: every estimator field resolved, plus the
 * learned-peak notification the parse path forwards to `updateLastKnownPower`.
 */
export type ResolvedTransportPowerState = PowerEstimateState & LearnedPeakChangedListener & {
  /**
   * Per device, the latest readings its peak level is read from
   * (`rankedPeakLevelKw`). Held for the run only: a restart collects them again.
   */
  peakReadings: Map<string, PeakReadingWindow>;
};

export type SnapshotRefreshMetrics = {
    availableDevices: number;
    temperatureKnownDevices: number;
    temperatureUnknownDevices: number;
    unavailableDevices: number;
};

export type SnapshotRefreshOptions = {
    includeLivePower?: boolean;
    targetedRefresh?: boolean;
    reportedDeviceIds?: readonly string[];
    /**
     * A targeted read of only the devices PELS wrote since the last such read,
     * to confirm the writes landed. With no write recorded it reads every
     * targeted device, as a plain targeted refresh does.
     */
    writtenDevicesOnly?: boolean;
    /** The meters to read from the live report; the refresh returns their readings. */
    meterDeviceIds: readonly string[];
};

export type SteppedLoadFlowTriggerCard = {
    trigger: (tokens?: object, state?: object) => Promise<unknown> | unknown;
};


/**
 * The owner's per-device configuration a parse reads. `DeviceControlSettings`
 * is the one producer; specs stub the members they are about.
 */
export type DeviceParseSettings = Pick<
    DeviceControlSettings,
    | 'isManaged'
    | 'isControllable'
    | 'deviceStartPolicies'
    | 'isManagedFilterActive'
    | 'isBudgetExempt'
    | 'getDeviceDriverIdOverride'
    | 'getDeviceControlProfile'
    | 'getDeviceTargetPowerConfig'
    | 'getDevicePowerControlMode'
    | 'resolveDevicePowerControlMode'
    | 'getEvCarAssociationCarIds'
    | 'getEvCarAssumedCarId'
    | 'getDeviceChargingPhaseSettings'
    | 'getDevicePhaseConnection'
>;

/**
 * Whether native wiring is on for a device, and any Flow conflict found for it.
 * Answered by `BuiltInControlFlowConflicts` (`lib/device/builtInControlFlowConflicts.ts`).
 */
export type NativeWiringRead = {
    /** The user's explicit choice, else the conflict-gated automatic decision. */
    resolveNativeWiringEnabled(deviceId: string): boolean;
    resolveGatedStepRoute(device: Pick<TargetDeviceSnapshot, 'id' | 'controlAdapter'>):
      'native' | 'flow' | 'waiting' | undefined;
    getFlowConflict(deviceId: string): TargetDeviceSnapshot['flowConflict'];
    steppedLoadFlowSetup(deviceId: string): PendingSteppedLoad['reason'] | 'ready';
};

/**
 * The Flow-backed device state the transport reads and writes: the capability
 * values Flow cards reported, and the learned peaks it persists when a reading
 * moves one. Answered by `FlowBackedDeviceState` (`lib/device/flowBackedDeviceState.ts`).
 */
export type FlowBackedRead = {
    getFlowReportedCapabilitiesForDevice(deviceId: string): FlowReportedCapabilitiesForDevice;
    persistLearnedPeaks(): void;
};

export type DeviceTransportOptions = {
    externalPower?: {
      settings: Pick<
        DeviceControlSettings,
        'devicePowerSources' | 'managedDevices' | 'isMeteringSocketReserved' | 'isMainFusePhaseMeter'
      >;
      resolveHome: import('./externalDevicePower').PowerSourceHome;
    };
    /**
     * Persistence port for the EV car-link probe, supplied by the wiring layer.
     * Omitted in tests and any construction path that does not persist: the probe
     * still runs, it just forgets across restarts.
     */
    evCarLinkSnapshotAccess?: EvCarLinkSnapshotAccess;
    /**
     * Where the transport keeps device events for problem reports
     * (`lib/diagnostics/deviceEventStore.ts`). REQUIRED: a report about a missed
     * car link hours ago has nothing else to go on, since Homey attaches only the
     * last 100 log lines. Wiring builds it on the userdata database; specs build
     * it on an in-memory one through the harness.
     */
    deviceJournal: DeviceJournal;
    getFlowTriggerCard?: (cardId: string) => SteppedLoadFlowTriggerCard | undefined;
    /** Notify device-list consumers after an inventory event has refreshed the full roster. */
    onDeviceInventoryRefreshed: () => void;
    /** A full list that proves which devices Homey has. */
    onDeviceListAccepted: (list: HomeyDeviceList) => void;
    /**
     * Fired after a snapshot mutation that may yield a new calibration sample
     * for a stepped-load device (measure_power value changed, or reportedStepId
     * changed). Consumers are responsible for their own eligibility checks.
     */
    onSnapshotMutated: (snapshot: TargetDeviceSnapshot, nowMs: number) => void;
    /**
     * Observer-owned dispatcher consulted by transport after translation of each
     * realtime event. REQUIRED: observer is the single source of truth for the
     * post-translation fan-out, and transport has no second surface to fall back
     * to. Wiring (`setup/`) builds it against `ObservedStateEmitter`; specs build
     * it through `test/helpers/deviceTransportHarness.ts`.
     */
    observedStateDispatcher: ObservedStateEmitterDispatcher;
    controlContests: ControlContestRecording;
    /**
     * Where the transport keeps its last trusted power readings and meter
     * anchors across a restart (`retainedPowerStore.ts`). REQUIRED: without it a
     * restart erases what the transport retains, and a device PELS had switched
     * off can lose its power reading for good. Wiring builds it on the userdata
     * database; specs build it on an in-memory one through the harness.
     */
    retainedPowerStore: RetainedPowerStore;
    /**
     * What PELS holds for each on/off load it runs as a thermostat on an external
     * sensor (`virtualThermostatStore.ts`), kept across a restart.
     */
    virtualThermostatStore: VirtualThermostatStore;
    /**
     * The Flow writes the charging-current routes last accepted, kept across a
     * restart (`lib/flowApi/acceptedFlowConflictStore.ts`), so a selected route
     * a Flow conflicts with stays held back from boot.
     */
    acceptedFlowWrites: AcceptedFlowConflictSlice<FlowCapabilityWrites>;
    /** The limits cars keep to their charger's offer (`evCarOfferLimitStore.ts`), kept across a restart. */
    evCarOfferLimitStore: EvCarOfferLimitStore;
    /** The owner's per-device configuration (`DeviceControlSettings`). */
    settings: DeviceParseSettings & Pick<
      DeviceControlSettings, 'resolveEvCarCurrentLimits' | 'resolveEvChargerCurrentLimits' | 'deviceStartPolicies'
      | 'deviceTemperatureSources' | 'isRoomSensorInUse'
    > & Partial<Pick<DeviceControlSettings,
      'getBinarySwitchSelection' | 'getBinarySwitchRevision' | 'isBinarySwitchWriteCurrent'
      | 'lastResortDevices' | 'isManaged'>>;
    /** Native wiring and Flow conflicts (`BuiltInControlFlowConflicts`). */
    nativeWiring: NativeWiringRead;
    /** The Flow-reported capability values and learned peaks (`FlowBackedDeviceState`). */
    flowBacked: FlowBackedRead;
    /** A home battery's Managed choice (`lib/battery`). */
    batteryManaged: BatteryManagedRead;
};

/**
 * What one whole-device realtime update observed, built by
 * `toRealtimeDeviceUpdateResult` (`managerRealtimeHandlers.ts`).
 */
export type RealtimeDeviceUpdateResult = {
  /**
   * At least one control-relevant capability moved in this event.
   *
   * Read the name as scoped to this result rather than as a universal claim
   * about the observation: the producer reports which capabilities moved, so a
   * `measure_temperature` move does not qualify.
   *
   * What it is NOT is a plan verb. The producer knows which capabilities are
   * control-relevant and whether it already dispatched; it does not know what
   * the plan wants, whether the device disagrees with it, or what should happen
   * next. Deciding that is the executor's
   * (`lib/executor/executorConvergence.ts`) and the planner's, in that order.
   *
   * Formerly `shouldReconcilePlan` — a producer naming a plan operation, which
   * is inversion #1 of the drift/reconcile layering problem. Do not reintroduce
   * an imperative name here. The flag still carries two things — the
   * observation fact and the dispatch-suppression bit — and they want
   * splitting into separate fields.
   */
  observedControlStateChanged: boolean;
  changes: ObservedCapabilityChange[];
  observedCapabilityIds: string[];
  /** Undefined for an untracked device; null when the update leaves no snapshot entry. */
  currentSnapshot: TransportDeviceSnapshot | null | undefined;
  /**
   * The events this update observed, on one cursor taken before the snapshot
   * commit; the caller dispatches them after it, so each projects the
   * committed state.
   */
  observedState: ObservedStateChangedEvent | null;
  controlStateChanged: ObservedControlStateChangedEvent | null;
};

export const createEstimateDecisionLogState = (): Map<string, { signature: string; emittedAt: number }> => new Map();
/** The transport's own run state for peak learning: its log dedupe and each device's latest readings. */
export const createPeakLearningState = (): Pick<
  ResolvedTransportPowerState, 'lastPeakPowerLogByDevice' | 'peakReadings'
> => ({ lastPeakPowerLogByDevice: new Map(), peakReadings: new Map() });
export function summarizeSnapshotRefreshMetrics(snapshot: TransportDeviceSnapshot[]): SnapshotRefreshMetrics {
    let availableDevices = 0;
    let temperatureKnownDevices = 0;
    let unavailableDevices = 0;
    for (const device of snapshot) {
        if (device.available === false) {
            unavailableDevices++;
            continue;
        }
        availableDevices++;
        if (device.temperature !== undefined) temperatureKnownDevices++;
    }
    return {
        availableDevices,
        temperatureKnownDevices,
        temperatureUnknownDevices: availableDevices - temperatureKnownDevices,
        unavailableDevices,
    };
}

export function cloneBinaryControlObservation(
    evidence: BinaryControlObservation,
): BinaryControlObservation {
    return {
        ...evidence,
        observedCapabilityIds: [...evidence.observedCapabilityIds],
    };
}

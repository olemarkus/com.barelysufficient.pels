import { normalizeError } from '../../utils/errorUtils';
import type { HomeyDeviceLike } from '../../utils/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import {
  diffTemperatureTarget, readTemperatureTargetReport, TARGET_TEMPERATURE_CAPABILITY_ID,
  type TemperatureTargetReport,
} from './temperatureObservation';
import { buildCapabilityObservationKey, type CapabilityObservation } from './observationState';
import { recordCapabilityObservation } from './observationRecord';
import { projectObservedState } from '../observedStateProjection';
import { TransportObservationState } from './transportObservationState';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import type { TemperatureAdjustmentObserver } from '../temperatureAdjustmentObserver';
import type { ControlReported } from '../../ports/controlContest';
import type {
  ObservedControlStateChangedEvent,
  ObservedStateChangedEvent,
  ObservedStateEmitterDispatcher,
  ObservedStateRefreshEvent,
} from '../../ports/observedStateEvents';

/** Publishes transport decisions to Observer and assigns their observation order. */
export class ObservationBridge {
  readonly state = new TransportObservationState();

  constructor(
    private readonly snapshotStore: TransportSnapshotStore,
    private readonly dispatcher: ObservedStateEmitterDispatcher,
    private readonly temperatureAdjustments: TemperatureAdjustmentObserver,
  ) {}

  nextCursor(deviceId: string, observedAtMs?: number) {
    return this.state.nextCursor(deviceId, observedAtMs);
  }

  dispatchStateChanged(event: ObservedStateChangedEvent): void {
    if (event.removed === true) {
      this.dispatcher.observedStateChanged(event);
      return;
    }
    const snapshot = this.snapshotStore.getSnapshotByDeviceId(event.deviceId);
    this.dispatcher.observedStateChanged(
      snapshot ? { ...event, observed: projectObservedState(snapshot) } : event,
    );
  }

  /** Admission withdrew the device; no fabricated observation replaces it. */
  dispatchStateRemoved(deviceId: string): void {
    this.temperatureAdjustments.forgetDevice(deviceId);
    this.dispatchStateChanged({
      source: 'device_update', deviceId, removed: true, ...this.nextCursor(deviceId),
    });
  }

  dispatchStateForDevice(deviceId: string, capabilityId?: string): void {
    if (!this.snapshotStore.getSnapshotByDeviceId(deviceId)) return;
    this.dispatchStateChanged({
      source: 'realtime_capability',
      deviceId,
      ...this.nextCursor(deviceId),
      ...(capabilityId === undefined ? {} : { capabilityId }),
    });
  }

  dispatchStateRefresh(
    snapshot: readonly TransportDeviceSnapshot[],
    previous: ReadonlyMap<string, TransportDeviceSnapshot>,
    acceptedReads: readonly HomeyDeviceLike[],
  ): void {
    this.temperatureAdjustments.retainDevices(new Set(snapshot.map((device) => device.id)));
    const observedAtMs = Date.now();
    const event: ObservedStateRefreshEvent = {
      entries: snapshot.map((device) => {
        const cursor = this.nextCursor(device.id, observedAtMs);
        return {
          observationSeq: cursor.observationSeq,
          observedAtMs: cursor.observedAtMs,
          observed: projectObservedState(device),
        };
      }),
    };
    this.dispatcher.observedStateRefresh(event);
    this.dispatchReadTemperatureReports(snapshot, previous, acceptedReads);
  }

  private dispatchReadTemperatureReports(
    read: readonly TransportDeviceSnapshot[],
    previous: ReadonlyMap<string, TransportDeviceSnapshot>,
    acceptedReads: readonly HomeyDeviceLike[],
  ): void {
    const readsById = new Map(acceptedReads.map((entry) => [entry.id, entry]));
    for (const device of read) {
      const before = previous.get(device.id);
      if (before === device || !device.temperature) continue;
      const report = this.dispatchReadTemperatureReport(
        before, device, readsById.get(device.id), this.retainedTemperatureTarget(device.id), 'snapshot_refresh',
      );
      if (!before?.temperature || !report?.changed) continue;
      this.emitControlStateChanged({
        deviceId: device.id,
        name: device.name,
        pelsEcho: false,
        changes: [diffTemperatureTarget(before.temperature.target.value, report.target)],
      });
    }
  }

  /** Publish only the views this route read actually acquired. */
  dispatchViewsRead(
    read: readonly TransportDeviceSnapshot[],
    removed: readonly TransportDeviceSnapshot[],
    previous: ReadonlyMap<string, TransportDeviceSnapshot>,
    acceptedReads: readonly HomeyDeviceLike[],
  ): void {
    const observedAtMs = Date.now();
    let failure: Error | undefined;
    // The projection has already committed. Do not strand another observer
    // removal because a subscriber threw while handling an earlier view.
    for (const device of removed) {
      try { this.dispatchStateRemoved(device.id); }
      catch (error) { failure ??= normalizeError(error); }
    }
    for (const device of read) {
      const cursor = this.nextCursor(device.id, observedAtMs);
      try {
        this.dispatchStateChanged({
          source: 'device_update', deviceId: device.id,
          observationSeq: cursor.observationSeq, observedAtMs: cursor.observedAtMs,
        });
      } catch (error) { failure ??= normalizeError(error); }
    }
    this.dispatchReadTemperatureReports(read, previous, acceptedReads);
    if (failure) throw failure;
  }

  retainedTemperatureTarget(deviceId: string): CapabilityObservation | undefined {
    return this.state.getObservationState().capabilityObservations.get(
      buildCapabilityObservationKey(deviceId, TARGET_TEMPERATURE_CAPABILITY_ID),
    );
  }

  dispatchReadTemperatureReport(
    previous: TransportDeviceSnapshot | undefined,
    current: TransportDeviceSnapshot,
    read: HomeyDeviceLike | undefined,
    retained: CapabilityObservation | undefined,
    source: 'snapshot_refresh' | 'device_update',
  ): TemperatureTargetReport | undefined {
    const report = readTemperatureTargetReport(previous, current, read?.capabilitiesObj.target_temperature, retained);
    if (!report) return undefined;
    // Preserve the accepted source date so an older whole-device frame cannot
    // overwrite this setpoint or be adopted on its next delivery.
    recordCapabilityObservation({
      state: this.state.getObservationState(), latestSnapshot: [],
      deviceId: current.id, capabilityId: TARGET_TEMPERATURE_CAPABILITY_ID, value: report.target.value,
      source, observedAt: report.reportedAtMs, countsTowardDeviceFreshness: false,
    });
    this.dispatchTemperatureReport(current.id, report);
    return report;
  }

  dispatchLiveTemperatureReport(snapshot: TransportDeviceSnapshot, reportedAtMs: number, changed: boolean): void {
    const target = snapshot.temperature?.target;
    if (!target) return;
    this.dispatchTemperatureReport(snapshot.id, {
      target, reportedAtMs, changed, grid: snapshot.temperatureReportGrid,
    });
  }

  private dispatchTemperatureReport(deviceId: string, report: TemperatureTargetReport): void {
    const adjustment = this.temperatureAdjustments.observe(deviceId, report, Date.now());
    if (adjustment) this.dispatcher.externalTemperatureAdjusted(adjustment);
  }

  dispatchControlStateChanged(event: ObservedControlStateChangedEvent): void {
    this.dispatcher.observedControlStateChanged(event);
  }

  dispatchControlReported(report: ControlReported): void {
    this.temperatureAdjustments.observeTimedOutCommand(report);
    this.dispatcher.controlReported(report);
  }

  setGenerationW(watts: number | null, observedAtMs: number): void {
    this.dispatcher.setGenerationW(watts, observedAtMs);
  }

  emitControlStateChanged(event: ObservedControlStateChangedEvent): void {
    const cursor = event.observationSeq === undefined || event.observedAtMs === undefined
      ? this.nextCursor(event.deviceId)
      : {};
    this.dispatchControlStateChanged({ ...event, ...cursor });
  }
}

import type { ChargerCurrentHandoffEvidence } from '../../../packages/planner-types/src/planInputDevice';
import type { ChargerCurrentHandoff } from '../../../packages/planner-types/src/chargerCurrentHandoff';
import type { ChargingCurrentControl } from '../chargingCurrentControl';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { EvCarLinkProducer } from '../evCarLinkProducer';
import type { EvChargingCurrentLimitPolicy } from '../evChargingCurrentLimitPolicy';
import type { HomeyDeviceLike, Logger } from '../../utils/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { toCapabilityTimestampMs } from '../managerControl';
import { isNativeSteppedLoadControlEnabled } from '../nativeSteppedLoadWiring';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import { getSteppedLoadStep } from '../../../packages/shared-domain/src/deviceControlProfiles';
import { isEvPlugStateConnected } from '../../../packages/shared-domain/src/evPlugState';

import type { DeviceParseSources } from './managerParseDevice';
import type { TransportObservationState } from './transportObservationState';
import { hasVehicleChargingGrant } from '../vehicleChargingAuthority';
import { setRawCapabilityValue } from './managerHomeyApi';

const HANDOFF_SETTLE_MS = 120_000;

function isChargerOfferingCurrent(view: TransportDeviceSnapshot): boolean {
  return view.available && view.isEvCharger && view.binaryControl?.on === true
    && view.evChargingState !== undefined && isEvPlugStateConnected(view.evChargingState)
    && isNativeSteppedLoadControlEnabled(view);
}

export class ChargerCurrentHandoffDelivery {
  private readonly pending = new Map<string, { carId: string; step: ChargerCurrentHandoff['step']; untilMs: number }>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly snapshots: TransportSnapshotStore,
    private readonly currents: ChargingCurrentControl,
    private readonly carLinks: Pick<EvCarLinkProducer, 'getFinalLinkedCar'>,
    private readonly limits: EvChargingCurrentLimitPolicy,
    private readonly sources: DeviceParseSources,
    private readonly state: TransportObservationState,
    private readonly logger: Pick<Logger, 'structuredLog'>,
  ) {}

  read(deviceId: string): ChargerCurrentHandoffEvidence | undefined {
    const view = this.snapshots.getSnapshotByDeviceId(deviceId);
    const step = view?.steppedLoadProfile ? getSteppedLoadStep(view.steppedLoadProfile, view.reportedStepId) : null;
    const pending = this.pending.get(deviceId);
    if (pending && this.isPending(pending) && view?.evChargingState !== 'plugged_out') {
      const reservedStep = step && step.planningPowerW > pending.step.planningPowerW ? step : pending.step;
      return { state: 'pending', step: reservedStep };
    }
    if (!step || !step.planningCurrentA) return undefined;
    return this.resolve({ kind: 'charger_current_handoff', deviceId, step, accountedDrawKw: 0 })
      ? { state: 'available', step } : undefined;
  }

  hasWork(request: ChargerCurrentHandoff): boolean { return this.resolve(request) !== undefined; }

  private isPending(attempt: { carId: string; untilMs: number }): boolean {
    return this.inFlight.has(attempt.carId) || Date.now() < attempt.untilMs;
  }

  private resolve(request: ChargerCurrentHandoff) {
    const { deviceId, step } = request;
    const link = this.carLinks.getFinalLinkedCar(deviceId);
    const pending = this.pending.get(deviceId);
    if (!link || this.inFlight.has(link.carId) || (pending && this.isPending(pending))) return undefined;
    const charger = this.snapshots.getTrackedRawDevice(deviceId);
    const car = this.snapshots.getLastAcceptedRawDevice(link.carId);
    const view = this.snapshots.getSnapshotByDeviceId(deviceId);
    if (!charger || !car || !view?.steppedLoadProfile || !step.planningCurrentA) return undefined;
    if (!this.hasAccountedDraw(view, request)) return undefined;
    // An actual switch start can reset the charger's current. Match confirmation cannot.
    const after = this.state.lastChargerStart(deviceId) ?? 0;
    if (!this.chargerHoldsCurrent(charger, view, step, after)) return undefined;
    const write = this.resolveVehicleWrite(car, charger);
    if (!write) return undefined;
    try {
      this.limits.assertStartAllowed(view);
      this.limits.assertStepAllowed({
        deviceId, profile: view.steppedLoadProfile, desiredStepId: step.id,
        planningPowerW: step.planningPowerW, planningCurrentA: step.planningCurrentA,
      });
      return { car, write };
    } catch { return undefined; }
  }

  private resolveVehicleWrite(car: HomeyDeviceLike, charger: HomeyDeviceLike) {
    const { settings } = this.sources;
    if (!hasVehicleChargingGrant(settings, car) || !hasVehicleChargingGrant(settings, charger)
      || !this.currents.routesBuiltIn(car.id) || !this.currents.synchronizeTrust()) return undefined;
    const selected = settings.getEvCarAssociationCarIds(charger.id);
    if (selected.length > 0 && !selected.includes(car.id)) return undefined;
    const write = getDeviceAdapter(car).vehicleCurrentHandoff(car);
    if (!write) return undefined;
    try {
      this.currents.sessions.assertAllowed(car, () => this.currents.setup(car.id), true);
      return write;
    } catch { return undefined; }
  }

  private hasAccountedDraw(view: TransportDeviceSnapshot, request: ChargerCurrentHandoff): boolean {
    return view.measuredPowerKw !== undefined && view.measuredPowerKw >= request.accountedDrawKw;
  }

  private chargerHoldsCurrent(
    charger: HomeyDeviceLike, view: TransportDeviceSnapshot, step: ChargerCurrentHandoff['step'], sinceMs: number,
  ): boolean {
    const wiring = this.sources.nativeWiring;
    const route = wiring.resolveGatedStepRoute(view);
    if (!wiring.resolveNativeWiringEnabled(charger.id) || (route !== undefined && route !== 'native')) return false;
    if (!charger.available || !isChargerOfferingCurrent(view)) return false;
    if (this.currents.chargingInstallation(charger.id) || view.controlAdapter?.chargingInstallation
      || view.reportedStepId !== step.id
      || (view.reportedStepPowerW !== undefined && view.reportedStepPowerW !== step.planningPowerW)) return false;
    return getDeviceAdapter(charger).nativeCurrentControls.some(({ capabilityId }) => {
      const current = charger.capabilitiesObj[capabilityId];
      const at = toCapabilityTimestampMs(current?.lastUpdated);
      return view.nativeWriteCapabilities?.includes(capabilityId) === true
        && current?.value === step.planningCurrentA && at !== undefined && sinceMs <= at && at <= Date.now();
    });
  }

  async deliver(request: ChargerCurrentHandoff): Promise<boolean> {
    const delivery = this.resolve(request);
    if (!delivery) return false;
    const id = delivery.car.id;
    for (const [chargerId, pending] of this.pending) {
      if (!this.isPending(pending)) this.pending.delete(chargerId);
    }
    this.inFlight.add(id);
    const pending = { carId: id, step: request.step, untilMs: Date.now() + HANDOFF_SETTLE_MS };
    this.pending.set(request.deviceId, pending);
    try {
      const { write } = delivery;
      const ownWrite = this.state.ownWrites.begin(id, write.capabilityId, Date.now());
      await setRawCapabilityValue(id, write.capabilityId, write.value, ownWrite.transactionId);
      this.logger.structuredLog.info({
        event: 'charger_current_handoff', chargerId: request.deviceId, carId: id, currentA: write.value,
      });
      return true;
    } finally {
      this.pending.set(request.deviceId, { ...pending, untilMs: Date.now() + HANDOFF_SETTLE_MS });
      this.inFlight.delete(id);
      this.state.requestReadAfterWrite(id);
    }
  }
}

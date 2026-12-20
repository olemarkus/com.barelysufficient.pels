import type { ChargerCurrentHandoffEvidence } from '../../../packages/planner-types/src/planInputDevice';
import type { ChargerCurrentHandoff } from '../../../packages/planner-types/src/chargerCurrentHandoff';
import type { ChargingCurrentControl } from '../chargingCurrentControl';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { EvCarLinkProducer } from '../evCarLinkProducer';
import type { EvChargingCurrentLimitPolicy } from '../evChargingCurrentLimitPolicy';
import type { HomeyDeviceLike } from '../../utils/types';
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
import type { ChargerCurrentHandoffState, HandoffCurrent, StandingHandoff } from './chargerCurrentHandoffState';
import { getLogger } from '../../logging/logger';
import { isHomeyRequestTimeout } from '../../utils/errorUtils';
import { isEvCarDeviceClass } from '../evCarDeviceClass';

const logger = getLogger('device/charger-handoff');

function isChargerOfferingCurrent(view: TransportDeviceSnapshot): boolean {
  return view.available && view.isEvCharger && view.binaryControl?.on === true
    && view.evChargingState !== undefined && isEvPlugStateConnected(view.evChargingState)
    && isNativeSteppedLoadControlEnabled(view);
}

export { ChargerCurrentHandoffState } from './chargerCurrentHandoffState';

function largestStep(
  profile: TransportDeviceSnapshot['steppedLoadProfile'],
): ChargerCurrentHandoff['step'] | undefined {
  let largest: ChargerCurrentHandoff['step'] | undefined;
  for (const step of profile?.steps ?? []) {
    if (!largest || step.planningPowerW > largest.planningPowerW) largest = step;
  }
  return largest;
}

function pendingEvidence(
  view: TransportDeviceSnapshot, liveStep: ChargerCurrentHandoff['step'] | null | undefined,
  reservedStep: ChargerCurrentHandoff['step'] | undefined,
): ChargerCurrentHandoffEvidence | undefined {
  if (!reservedStep || view.evChargingState === 'plugged_out') return undefined;
  return { state: 'pending', step: liveStep && liveStep.planningPowerW > reservedStep.planningPowerW
    ? liveStep : reservedStep };
}

export class ChargerCurrentHandoffDelivery {
  constructor(
    private readonly snapshots: TransportSnapshotStore,
    private readonly currents: ChargingCurrentControl,
    private readonly carLinks: Pick<EvCarLinkProducer, 'getFinalLinkedCar'>,
    private readonly limits: EvChargingCurrentLimitPolicy,
    private readonly sources: DeviceParseSources,
    private readonly observations: TransportObservationState,
    private readonly state: ChargerCurrentHandoffState,
  ) {}

  read(deviceId: string): ChargerCurrentHandoffEvidence | undefined {
    const view = this.snapshots.getSnapshotByDeviceId(deviceId);
    if (!view?.isEvCharger) return undefined;
    const charger = this.snapshots.getTrackedRawDevice(deviceId);
    if (charger && isEvCarDeviceClass(charger)) return undefined;
    const step = view.steppedLoadProfile && getSteppedLoadStep(view.steppedLoadProfile, view.reportedStepId);
    const now = Date.now();
    const reservation = this.state.reservations.read(deviceId, now);
    if (reservation.kind === 'pending') return pendingEvidence(view, step, reservation.reservation.step);
    if (reservation.kind === 'unavailable') return pendingEvidence(view, step, largestStep(view.steppedLoadProfile));
    if (!step?.planningCurrentA) return undefined;
    return this.resolve({ kind: 'charger_current_handoff', deviceId, step, accountedDrawKw: 0 })
      ? { state: 'available', step } : undefined;
  }

  hasWork(request: ChargerCurrentHandoff): boolean { return this.resolve(request) !== undefined; }

  observeVehicleReport(carId: string, capabilityId: string): void {
    const now = Date.now();
    for (const [chargerId, standing] of this.state.standingCommands()) {
      if (standing.carId === carId && standing.capabilityId === capabilityId) {
        this.observeContest(chargerId, standing, now);
      }
    }
  }

  endAssociation(chargerId: string): void { this.state.endAssociation(chargerId); }

  private observeContest(chargerId: string, standing: StandingHandoff, nowMs: number): void {
    const { carId, capabilityId } = standing;
    const car = this.snapshots.getLastAcceptedRawDevice(carId);
    const charger = this.snapshots.getTrackedRawDevice(chargerId);
    const { settings } = this.sources;
    if (this.carLinks.getFinalLinkedCar(chargerId)?.carId !== carId
      || !car || !charger || !hasVehicleChargingGrant(settings, car) || !hasVehicleChargingGrant(settings, charger)
      || !this.currents.routesBuiltIn(carId)) {
      this.state.endAssociation(chargerId);
      return;
    }
    const current = car.capabilitiesObj[capabilityId];
    const reportedAtMs = toCapabilityTimestampMs(current?.lastUpdated);
    if (typeof current?.value !== 'number' || reportedAtMs === undefined || reportedAtMs > nowMs) return;
    this.state.report(carId, current.value, reportedAtMs);
  }

  private resolve(request: ChargerCurrentHandoff) {
    const { deviceId, step } = request;
    const now = Date.now();
    const standing = this.state.getStanding(deviceId);
    if (standing) this.observeContest(deviceId, standing, now);
    const link = this.carLinks.getFinalLinkedCar(deviceId);
    if (!link || !this.state.canBegin(deviceId, link.carId, now)) return undefined;
    const charger = this.snapshots.getTrackedRawDevice(deviceId);
    const car = this.snapshots.getLastAcceptedRawDevice(link.carId);
    const view = this.snapshots.getSnapshotByDeviceId(deviceId);
    if (!charger || !car || !view?.steppedLoadProfile || !step.planningCurrentA) return undefined;
    if (!this.hasAccountedDraw(view, request)) return undefined;
    // An actual switch start can reset the charger's current. Match confirmation cannot.
    const after = this.observations.lastChargerStart(deviceId) ?? 0;
    if (!this.chargerHoldsCurrent(charger, view, step, after)) return undefined;
    const write = this.resolveVehicleWrite(car, charger);
    if (!write || this.state.isReassertHeld(car.id, write.value, now)) return undefined;
    try {
      this.limits.assertStartAllowed(view);
      this.limits.assertStepAllowed({
        deviceId, profile: view.steppedLoadProfile, desiredStepId: step.id,
        planningPowerW: step.planningPowerW, planningCurrentA: step.planningCurrentA,
      });
      return { car, write };
    } catch { return undefined; }
  }

  private resolveVehicleWrite(car: HomeyDeviceLike, charger: HomeyDeviceLike): HandoffCurrent | undefined {
    const { settings } = this.sources;
    if (!hasVehicleChargingGrant(settings, car) || !hasVehicleChargingGrant(settings, charger)
      || !this.currents.routesBuiltIn(car.id) || !this.currents.synchronizeTrust()) return undefined;
    const selected = settings.getEvCarAssociationCarIds(charger.id);
    if (selected.length > 0 && !selected.includes(car.id)) return undefined;
    const write = getDeviceAdapter(car).vehicleCurrentHandoff(car);
    if (typeof write?.value !== 'number') return undefined;
    try {
      this.currents.sessions.assertAllowed(car, () => this.currents.setup(car.id), true);
      return { capabilityId: write.capabilityId, value: write.value };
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
    const { car, write } = delivery;
    const chargerId = request.deviceId;
    const atMs = Date.now();
    if (!this.state.begin(chargerId, { carId: car.id, step: request.step }, atMs)) return false;
    try {
      const ownWrite = this.observations.ownWrites.begin(car.id, write.capabilityId, atMs);
      await setRawCapabilityValue(car.id, write.capabilityId, write.value, ownWrite.transactionId);
      this.state.recordSent(chargerId, car, write, atMs);
      logger.info({
        event: 'charger_current_handoff', chargerId, carId: car.id, currentA: write.value,
      });
      return true;
    } catch (error) {
      if (isHomeyRequestTimeout(error)) this.state.recordSent(chargerId, car, write, atMs);
      throw error;
    } finally {
      this.state.settle(chargerId, Date.now());
      this.observations.requestReadAfterWrite(car.id);
    }
  }
}

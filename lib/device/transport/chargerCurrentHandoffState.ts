import type { ControlContestRecording } from '../../ports/controlContest';
import type { SettingsPort } from '../../ports/homeyRuntime';
import type { HomeyDeviceLike } from '../../utils/types';
import {
  ChargerCurrentHandoffStore, type ChargerCurrentHandoffReservation,
} from './chargerCurrentHandoffStore';

export type HandoffCurrent = { capabilityId: string; value: number };
export type StandingHandoff = { carId: string; capabilityId: string };

/** Command lifetime for a car whose matched charger controls the offered current. */
export class ChargerCurrentHandoffState {
  private readonly standing = new Map<string, StandingHandoff>();
  private readonly inFlight = new Map<string, { carId: string; associationEnded: boolean }>();
  readonly reservations: ChargerCurrentHandoffStore;

  constructor(settings: SettingsPort, private readonly contests: ControlContestRecording) {
    this.reservations = new ChargerCurrentHandoffStore(settings);
  }

  getStanding(chargerId: string): StandingHandoff | undefined { return this.standing.get(chargerId); }

  standingCommands(): ReadonlyMap<string, StandingHandoff> { return this.standing; }

  canBegin(chargerId: string, carId: string, nowMs: number): boolean {
    return !this.hasInFlight(carId) && this.reservations.read(chargerId, nowMs).kind === 'clear';
  }

  begin(chargerId: string, reservation: ChargerCurrentHandoffReservation, nowMs: number): boolean {
    if (this.hasInFlight(reservation.carId) || !this.reservations.begin(chargerId, reservation, nowMs)) return false;
    this.inFlight.set(chargerId, { carId: reservation.carId, associationEnded: false });
    return true;
  }

  private hasInFlight(carId: string): boolean {
    for (const command of this.inFlight.values()) {
      if (command.carId === carId) return true;
    }
    return false;
  }

  settle(chargerId: string, nowMs: number): void {
    this.reservations.settle(chargerId, nowMs);
    this.inFlight.delete(chargerId);
  }

  recordSent(chargerId: string, car: HomeyDeviceLike, write: HandoffCurrent, atMs: number): void {
    if (this.inFlight.get(chargerId)?.associationEnded !== false) return;
    this.standing.set(chargerId, { carId: car.id, capabilityId: write.capabilityId });
    this.contests.commandSent({
      setting: 'charging_current', deviceId: car.id, deviceName: car.name, value: write.value, atMs,
    });
  }

  endAssociation(chargerId: string): void {
    const inFlight = this.inFlight.get(chargerId);
    if (inFlight) this.inFlight.set(chargerId, { ...inFlight, associationEnded: true });
    const standing = this.standing.get(chargerId);
    if (!standing) return;
    this.standing.delete(chargerId);
    this.contests.commandReleased(standing.carId, 'charging_current');
  }

  report(carId: string, value: number, reportedAtMs: number): void {
    this.contests.controlReported({ deviceId: carId, setting: 'charging_current', value, reportedAtMs });
  }

  isReassertHeld(carId: string, value: number, nowMs: number): boolean {
    const untilMs = this.contests.reassertHoldUntilMs(carId, 'charging_current', value);
    return untilMs !== undefined && untilMs > nowMs;
  }
}

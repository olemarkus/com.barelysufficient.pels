/**
 * The car link's location lane: the one car at home a charger left without one
 * may take. Location only adds a link: a car reported away is still weighed
 * everywhere, since its app's home need not be this Homey's (a cabin).
 * Pure rules are in `evCarLinkLocation.ts`; this applies them to the producer's
 * state, split from `evCarLinkProducer.ts` to keep that file within its size
 * ceiling. Design of record: `notes/ev-car-link/README.md` § "Location evidence".
 */
import type { EvChargingState } from '../../packages/contracts/src/types';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { CarPresence } from './deviceAdapter';
import { EV_CAR_LINK_COINCIDENCE_WINDOW_MS, type EvLinkResolution } from './evCarLink';
import { admitsCar, type EvCarLinkChargerView } from './evCarLinkChargerView';
import { isWaitingForCar, pickCarAtHome, resolveCarPresence, type CarLocationSource } from './evCarLinkLocation';
import { isCarHeldAtAnotherCharger, isCarSettledElsewhere } from './evCarLinkProvisional';
import type { ActiveLinkView } from './evCarLinkReadModel';
import type { EvCarLinkRoster } from './evCarLinkRoster';
import { getEvCarLinkVotes } from './evCarLinkSnapshot';

type Link = ActiveLinkView & { source: string; provisional: boolean };

export type EvCarLinkLocationLinksDeps = {
    location: CarLocationSource;
    cars: EvCarLinkRoster;
    activeLinks: ReadonlyMap<string, Link>;
    chargerStates: ReadonlyMap<string, EvChargingState>;
    getChargers: () => readonly EvCarLinkChargerView[];
    getSnapshot: () => EvCarLinkSnapshot;
    /** The producer's commit of a final link (`EvCarLinkProducer.commitLink`). */
    commit: (chargerId: string, charger: EvCarLinkChargerView, resolution: EvLinkResolution, sinceMs: number) => void;
    /** Whether a session may open on the charger's connection that began at `sinceMs`. */
    canOpenSession: (charger: EvCarLinkChargerView, sinceMs: number) => boolean;
};

export class EvCarLinkLocationLinks {
    constructor(private readonly deps: EvCarLinkLocationLinksDeps) {}

    /** Where the car is now, from its own reports, the hub's position and its integration's companions. */
    presenceOf(carId: string): CarPresence | undefined {
        const { location, cars } = this.deps;
        return resolveCarPresence(
            cars.observed.get(carId)?.location, location.homeCoordinates(), location.companionCarPresence(carId));
    }

    /**
     * Link the one plugged-in car at home (`pickCarAtHome`) to a charger the
     * other rules left without one; whether it did. Earns no vote: where the car
     * is says nothing about which charger it uses.
     */
    linkCarAtHome(chargerId: string, charger: EvCarLinkChargerView, sinceMs: number): boolean {
        const { activeLinks, chargerStates, getSnapshot } = this.deps;
        const carId = pickCarAtHome(
            this.deps.cars.connectedCarIds().filter((car) => (
                !isCarSettledElsewhere(activeLinks, chargerStates, chargerId, car))),
            (car) => this.presenceOf(car),
            (car) => admitsCar(charger, car),
            (car) => isCarHeldAtAnotherCharger(getSnapshot().sessions, activeLinks, chargerId, car),
            (car) => this.deps.getChargers().some((other) => (
                other.id !== chargerId && isWaitingForCar(other, car, activeLinks, getSnapshot()))),
        );
        if (carId === undefined) return false;
        const votes = getEvCarLinkVotes(getSnapshot(), carId, chargerId);
        this.deps.commit(chargerId, charger, { carId, source: 'location', votes }, sinceMs);
        return true;
    }

    /**
     * Every charger still without a car once its connection's window has closed
     * takes the one car at home, whatever became of its plug-in edge: ambiguous,
     * set aside for another charger, expired, or found plugged in at start. Asked
     * on every pass, so a car that reports home late still links. `connectedAtMs`:
     * when each charger's current connection began.
     */
    linkWaitingChargers(
        chargers: readonly EvCarLinkChargerView[], connectedAtMs: ReadonlyMap<string, number>, nowMs: number,
    ): void {
        for (const charger of chargers) {
            const sinceMs = connectedAtMs.get(charger.id);
            if (sinceMs === undefined || nowMs - sinceMs < EV_CAR_LINK_COINCIDENCE_WINDOW_MS
                || this.deps.activeLinks.has(charger.id) || !this.deps.canOpenSession(charger, sinceMs)) continue;
            this.linkCarAtHome(charger.id, charger, sinceMs);
        }
    }
}

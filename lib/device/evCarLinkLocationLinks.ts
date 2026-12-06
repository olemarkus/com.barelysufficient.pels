/**
 * The car link's location lane: which cars are away, the one car at home a
 * charger left without one may take, and the links a car leaving home ends.
 * Pure rules are in `evCarLinkLocation.ts`; this applies them to the producer's
 * state, split from `evCarLinkProducer.ts` to keep that file within its size
 * ceiling. Design of record: `notes/ev-car-link/README.md` § "Location evidence".
 */
import type { EvChargingState } from '../../packages/contracts/src/types';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { CarPresence } from './carPresence';
import type { EvLinkAmbiguity, EvLinkResolution } from './evCarLink';
import { admitsCar, type EvCarLinkChargerView } from './evCarLinkChargerView';
import type { EvCarLinkEvent } from './evCarLinkEvents';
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
    emit: (event: EvCarLinkEvent) => void;
    /** The producer's commit of a final link (`EvCarLinkProducer.commitLink`). */
    commit: (chargerId: string, charger: EvCarLinkChargerView, resolution: EvLinkResolution, sinceMs: number) => void;
    /** Whether a session may open on the charger's connection that began at `sinceMs`. */
    canOpenSession: (charger: EvCarLinkChargerView, sinceMs: number) => boolean;
    /** Ends a link and its persisted session; returns the link it ended. */
    clearSession: (chargerId: string) => Link | undefined;
};

export class EvCarLinkLocationLinks {
    constructor(private readonly deps: EvCarLinkLocationLinksDeps) {}

    /** Where the car is now, from its own reports, the hub's position and its integration's companions. */
    presenceOf(carId: string): CarPresence | undefined {
        const { location, cars } = this.deps;
        return resolveCarPresence(
            cars.observed.get(carId)?.location, location.homeCoordinates(), location.companionCarPresence(carId));
    }

    readonly isAway = (carId: string): boolean => this.presenceOf(carId) === 'away';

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

    /** A settled plug-in several cars could explain still links the one car at home. */
    resolveAmbiguities(ambiguities: readonly EvLinkAmbiguity[], chargers: readonly EvCarLinkChargerView[]): void {
        for (const { chargerId, kind, atMs } of ambiguities) {
            const charger = chargers.find((entry) => entry.id === chargerId);
            if (kind !== 'connect' || !charger || this.deps.activeLinks.has(chargerId)
                || !this.deps.canOpenSession(charger, atMs)) continue;
            this.linkCarAtHome(chargerId, charger, atMs);
        }
    }

    /** A link PELS found to a car now away from home ends; one the owner confirmed stands. */
    withdrawAwayLinks(): void {
        const away = [...this.deps.activeLinks].flatMap(([chargerId, link]) => (
            link.confirmed !== true && this.isAway(link.carId) ? [chargerId] : []));
        for (const chargerId of away) {
            const link = this.deps.clearSession(chargerId);
            if (!link) continue;
            this.deps.emit({
                component: 'devices', event: 'ev_car_link_away_withdrawn', carId: link.carId, chargerId,
                source: link.source,
            });
        }
    }
}
